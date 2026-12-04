import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { initializeApp, deleteApp, type FirebaseApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, PhoneAuthCredential, signInWithCredential } from 'firebase/auth';
import { connectFirestoreEmulator, initializeFirestore, doc, setDoc, getDoc, getDocFromServer, getDocsFromServer, collection, query, where, updateDoc, deleteDoc, serverTimestamp, Timestamp, type Firestore } from 'firebase/firestore';
import { connectStorageEmulator, getStorage, ref, uploadBytes, getBytes, deleteObject, type FirebaseStorage } from 'firebase/storage';

// Use the actual application services against emulators. Only the singleton
// selection changes, so each invocation represents a different real client.
const client = vi.hoisted(() => ({ db: null as unknown as Firestore, storage: null as unknown as FirebaseStorage }));
vi.mock('../src/lib/firebase', () => ({ get db() { return client.db; } }));
vi.mock('../src/lib/firebaseStorage', () => ({ get storage() { return client.storage; } }));
import { syncUserProfile } from '../src/lib/coupleData';
import { createCoupleInvite, connectWithInviteCode, finalizeInviteAsOwner, completeJoinerConnection, getRealCoupleConnection, subscribeRealCoupleConnection } from '../src/lib/coupleConnection';
import { disconnectCouple } from '../src/lib/coupleDisconnect';
import { sendCoupleMessage, sendScheduledCoupleMessage, toggleCoupleMessageReaction, setCoupleMessageReactions, hideCoupleMessageForMe, deleteCoupleMessageForEveryone, clearCoupleChatForMe } from '../src/lib/chatRealtime';
import { uploadChatAttachment, uploadChatMedia } from '../src/lib/chatMedia';
import { subscribeCoupleActivities } from '../src/lib/coupleActivity';
import { saveCoupleLocationSample, saveCoupleLocationVisit, subscribeMemberLocationSamples } from '../src/lib/locationRealtime';
import { enableLocationConsent, markLocationRevocation, flushLocationRevocation, verifyJointConsent } from '../src/lib/locationConsent';
import { loadLocationSharing } from '../src/utils/location';

const projectId = 'demo-danduli-security';
let env: RulesTestEnvironment;
const apps: FirebaseApp[] = [];
const localValues = new Map<string, string>();
const storageShim = { getItem: (k: string) => localValues.get(k) ?? null, setItem: (k: string, v: string) => { localValues.set(k, v); }, removeItem: (k: string) => { localValues.delete(k); } };
vi.stubGlobal('localStorage', storageShim);
vi.stubGlobal('window', { setTimeout, clearTimeout, dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} });

beforeAll(async () => {
  // Refuse to run against a production project even if CLI options are changed.
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('Emulators required');
  env = await initializeTestEnvironment({
    projectId,
    firestore: { rules: readFileSync(process.env.DANDULI_BASELINE_RULES || 'firestore.rules', 'utf8') },
    storage: { rules: readFileSync('storage.rules', 'utf8') },
  });
});
beforeEach(async () => { await env.clearFirestore(); localValues.clear(); });
afterAll(async () => { await Promise.all(apps.map(deleteApp)); await env?.cleanup(); });

function as(uid: string) {
  const context = env.authenticatedContext(uid);
  client.db = context.firestore({ ignoreUndefinedProperties: true }) as unknown as Firestore;
  client.storage = context.storage() as unknown as FirebaseStorage;
  return { db: client.db, storage: client.storage };
}
const profile = (name: string) => ({ name, birthDate: '2000-01-01', gender: 'other' as const, completedAt: new Date().toISOString() });
async function signup(uid: string) { as(uid); await syncUserProfile(uid, profile(uid)); }
async function pair(owner = 'alice', joiner = 'bob') {
  await signup(owner); await signup(joiner);
  as(owner); const invite = await createCoupleInvite(owner, owner);
  as(joiner); await connectWithInviteCode(joiner, joiner, invite.code);
  as(owner); const result = await finalizeInviteAsOwner(owner, owner, invite.code);
  expect(result?.coupleId).toBeTruthy();
  as(joiner); expect((await completeJoinerConnection(joiner, invite.code))?.coupleId).toBe(result!.coupleId);
  return { coupleId: result!.coupleId, code: invite.code };
}
function message(id: number) { return { id, sender: 'me' as const, type: 'text' as const, text: '우리의 대화', timestamp: new Date().toISOString(), read: false }; }

test('scheduled chat retries use one message and never send into another couple', async () => {
  const { coupleId } = await pair();
  const draft = { id: 874223, text: '저녁에 만나자', sendAt: '2026-09-26T20:00', coupleId };
  as('alice');
  await sendScheduledCoupleMessage(coupleId, 'alice', draft);
  const ref = doc(client.db, 'couples', coupleId, 'messages', String(draft.id));
  const first = (await getDocFromServer(ref)).data()!;
  await sendScheduledCoupleMessage(coupleId, 'alice', draft);
  const second = (await getDocFromServer(ref)).data()!;
  expect(second.createdAt).toEqual(first.createdAt);
  expect(second.text).toBe(draft.text);
  await expect(sendScheduledCoupleMessage(coupleId, 'alice', { ...draft, text: '다른 내용' })).rejects.toThrow('scheduled-chat-id-conflict');
  await expect(sendScheduledCoupleMessage(coupleId, 'alice', { ...draft, coupleId: 'old' })).rejects.toThrow('scheduled-chat-couple-changed');
  as('bob');
  expect((await getDocFromServer(doc(client.db, 'couples', coupleId, 'messages', String(draft.id)))).data()?.text).toBe(draft.text);
  expect((await getDocFromServer(doc(client.db, 'couples', coupleId, 'activity', 'chat-' + draft.id))).exists()).toBe(true);
});
async function seed(path: string, data: object) { await env.withSecurityRulesDisabled(async c => { await setDoc(doc(c.firestore() as unknown as Firestore, path), data); }); }

async function phoneSignup(phone: string) {
  const app = initializeApp({ apiKey: 'demo-key', projectId, storageBucket: `${projectId}.appspot.com` }, phone);
  apps.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const response = await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:sendVerificationCode?key=demo-key', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phoneNumber: phone, recaptchaToken: 'emulator-only' }),
  });
  expect(response.ok).toBe(true);
  const { sessionInfo } = await response.json();
  const codes = await (await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${projectId}/verificationCodes`)).json();
  const code = codes.verificationCodes.find((entry: { sessionInfo: string }) => entry.sessionInfo === sessionInfo).code;
  const result = await signInWithCredential(auth, PhoneAuthCredential.fromJSON({ verificationId: sessionInfo, verificationCode: code })!);
  const db = initializeFirestore(app, { ignoreUndefinedProperties: true }); connectFirestoreEmulator(db, '127.0.0.1', 8080);
  const storage = getStorage(app); connectStorageEmulator(storage, '127.0.0.1', 9199);
  return { uid: result.user.uid, db, storage };
}

test('phone signup → profiles → mutual invitation → bidirectional chat → photo → disconnect', async () => {
  const alice = await phoneSignup('+821011110001');
  const bob = await phoneSignup('+821011110002');
  Object.assign(client, alice); await syncUserProfile(alice.uid, profile('앨리스'));
  Object.assign(client, bob); await syncUserProfile(bob.uid, profile('밥'));
  Object.assign(client, alice); const invite = await createCoupleInvite(alice.uid, '앨리스');
  Object.assign(client, bob); await connectWithInviteCode(bob.uid, '밥', invite.code);
  Object.assign(client, alice); const connection = await finalizeInviteAsOwner(alice.uid, '앨리스', invite.code);
  const id = connection!.coupleId;
  Object.assign(client, bob); expect((await completeJoinerConnection(bob.uid, invite.code))?.partnerUid).toBe(alice.uid);
  Object.assign(client, alice); expect((await getRealCoupleConnection(alice.uid))?.partnerProfile?.name).toBe('밥');
  await sendCoupleMessage(id, alice.uid, message(1));
  expect((await getDocFromServer(doc(bob.db, 'couples', id, 'messages', '1'))).data()?.text).toBe('우리의 대화');
  Object.assign(client, bob); await sendCoupleMessage(id, bob.uid, message(2));
  expect((await getDocFromServer(doc(alice.db, 'couples', id, 'messages', '2'))).data()?.authorUid).toBe(bob.uid);
  // Tiny valid PNG, sent through the production attachment uploader and message service.
  const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
  Object.assign(client, alice);
  const photo = await uploadChatAttachment(id, alice.uid, 3, new File([png], 'photo.png', { type: 'image/png' }), 'file');
  await sendCoupleMessage(id, alice.uid, { ...message(3), type: 'image', imageUrl: photo.url });
  expect(new Uint8Array(await getBytes(ref(bob.storage, photo.path)))).toEqual(png);
  expect((await getDocFromServer(doc(bob.db, 'couples', id, 'messages', '3'))).data()?.imageUrl).toBe(photo.url);
  const gifBytes = new Uint8Array(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
  const gif = await uploadChatMedia(id, alice.uid, 4, [new File([gifBytes], 'image.gif', { type: 'image/gif' })]);
  await sendCoupleMessage(id, alice.uid, { ...message(4), type: 'gif', imageUrl: gif.urls[0] });
  expect(new Uint8Array(await getBytes(ref(bob.storage, gif.paths[0])))).toEqual(gifBytes);
  // Keep the other device subscribed while membership is revoked.
  Object.assign(client, bob);
  const observed: Array<string | null> = [];
  const stop = subscribeRealCoupleConnection(bob.uid, value => observed.push(value?.coupleId ?? null));
  await vi.waitFor(() => expect(observed).toContain(id));
  Object.assign(client, alice); await disconnectCouple(alice.uid, id, bob.uid);
  await vi.waitFor(() => expect(observed.at(-1)).toBeNull()); stop();
  for (const user of [alice, bob]) {
    await assertFails(getDocFromServer(doc(user.db, 'couples', id, 'messages', '1')));
    await assertFails(getBytes(ref(user.storage, photo.path)));
    Object.assign(client, user); expect(await getRealCoupleConnection(user.uid)).toBeNull();
  }
  // A stale partner pointer must not trap the other person in the old couple.
  Object.assign(client, bob); expect((await createCoupleInvite(bob.uid, '밥')).code).toMatch(/^ROUTE-/);
});

test('unrelated and signed-out clients cannot read or write private couple data', async () => {
  const { coupleId } = await pair();
  as('alice'); await sendCoupleMessage(coupleId, 'alice', message(1));
  await signup('eve');
  const outsider = as('eve');
  for (const db of [outsider.db, env.unauthenticatedContext().firestore() as unknown as Firestore]) {
    await assertFails(getDocFromServer(doc(db, 'couples', coupleId)));
    await assertFails(getDocFromServer(doc(db, 'couples', coupleId, 'messages', '1')));
    await assertFails(getDocFromServer(doc(db, 'users', 'alice')));
    await assertFails(setDoc(doc(db, 'couples', coupleId, 'messages', '9'), { authorUid: 'eve', createdAt: serverTimestamp() }));
  }
  await assertFails(updateDoc(doc(outsider.db, 'users', 'eve'), { coupleId, partnerUid: 'alice' }));
});

test('forged couple creation and expired invitation request/finalization are denied', async () => {
  await signup('alice'); await signup('bob');
  as('alice');
  await assertFails(setDoc(doc(client.db, 'couples', 'forged'), { id: 'forged', memberUids: ['alice', 'bob'], createdBy: 'alice', testMode: false }));
  await seed('coupleInvites/ROUTE-AAAAAA', { code: 'ROUTE-AAAAAA', status: 'open', ownerUid: 'alice', ownerName: 'alice', expiresAt: Date.now() - 1000 });
  as('bob');
  await assertFails(updateDoc(doc(client.db, 'coupleInvites', 'ROUTE-AAAAAA'), { status: 'requested', joinerUid: 'bob', joinerName: 'bob' }));
  await seed('coupleInvites/ROUTE-BBBBBB', { code: 'ROUTE-BBBBBB', status: 'requested', ownerUid: 'alice', ownerName: 'alice', joinerUid: 'bob', joinerName: 'bob', expiresAt: Date.now() - 1000 });
  as('alice');
  await expect(finalizeInviteAsOwner('alice', 'alice', 'ROUTE-BBBBBB')).rejects.toThrow('invite-expired');
  await assertFails(updateDoc(doc(client.db, 'coupleInvites', 'ROUTE-BBBBBB'), { status: 'accepted', coupleId: 'forged' }));
});

test('messages enforce author identity, immutable body/time, and server-time deletion window', async () => {
  const { coupleId } = await pair();
  as('alice'); await sendCoupleMessage(coupleId, 'alice', message(1));
  const alice = client.db;
  as('bob'); const target = doc(client.db, 'couples', coupleId, 'messages', '1');
  await assertFails(updateDoc(target, { text: '변조' }));
  await assertFails(updateDoc(target, { authorUid: 'bob' }));
  await assertFails(deleteDoc(target));
  await assertFails(setDoc(doc(client.db, 'couples', coupleId, 'messages', '9'), { ...message(9), authorUid: 'alice', createdAt: serverTimestamp() }));
  await assertSucceeds(updateDoc(target, { read: true }));
  await assertFails(updateDoc(doc(alice, target.path), { createdAt: serverTimestamp() }));
  await seed(`couples/${coupleId}/messages/2`, { ...message(2), authorUid: 'alice', createdAt: Timestamp.fromMillis(Date.now() - 601000) });
  as('alice');
  await assertFails(deleteDoc(doc(client.db, 'couples', coupleId, 'messages', '2')));
  await expect(deleteCoupleMessageForEveryone(coupleId, 2, 'alice')).rejects.toThrow('delete-window-expired');
  await assertSucceeds(hideCoupleMessageForMe(coupleId, 2, 'alice'));
  await assertSucceeds(deleteCoupleMessageForEveryone(coupleId, 1, 'alice'));
});

test('reactions and hide-for-me preserve the partner state, clear-all is private', async () => {
  const { coupleId } = await pair();
  as('alice'); await sendCoupleMessage(coupleId, 'alice', message(1));
  await toggleCoupleMessageReaction(coupleId, 1, 'alice', '❤️');
  as('bob'); await toggleCoupleMessageReaction(coupleId, 1, 'bob', '👍');
  await setCoupleMessageReactions(coupleId, 1, 'bob', [{ emoji: '😊', by: 'me' }]);
  const path = `couples/${coupleId}/messages/1`;
  expect((await getDoc(doc(client.db, path))).data()?.reactions).toContainEqual({ emoji: '❤️', uid: 'alice' });
  await assertFails(updateDoc(doc(client.db, path), { reactions: [{ emoji: '❌', uid: 'alice' }] }));
  await hideCoupleMessageForMe(coupleId, 1, 'bob');
  await assertFails(updateDoc(doc(client.db, path), { hiddenFor: ['alice'] }));
  await clearCoupleChatForMe(coupleId, 'bob');
  await assertFails(updateDoc(doc(client.db, 'users', 'bob'), {'chatClearBefore.forged': new Date().toISOString()}));
  await assertFails(updateDoc(doc(client.db, 'users', 'bob'), {['chatClearBefore.'+coupleId]:42}));
  as('alice'); expect((await getDoc(doc(client.db, 'users', 'alice'))).data()?.chatClearBefore).toBeUndefined();
  expect((await getDocFromServer(doc(client.db, path))).exists()).toBe(true);
});

test('disconnect allows only revocation, not member replacement, resurrection or third-party access', async () => {
  const { coupleId } = await pair();
  await signup('eve');
  as('alice'); const couple = doc(client.db, 'couples', coupleId);
  await assertFails(updateDoc(couple, { memberUids: ['alice', 'eve'] }));
  await assertFails(updateDoc(couple, { memberUids: [], status: 'disconnected', disconnectedBy: 'alice', disconnectedAt: serverTimestamp() }));
  await disconnectCouple('alice', coupleId, 'bob');
  await assertFails(updateDoc(couple, { memberUids: ['alice', 'bob'] }));
  await assertFails(updateDoc(doc(client.db, 'users', 'alice'), { coupleId, partnerUid: 'bob' }));
  as('bob'); expect(await getRealCoupleConnection('bob')).toBeNull();
  const next = await pair('bob', 'eve');
  expect(next.coupleId).not.toBe(coupleId);
  as('eve'); await assertFails(getDocFromServer(doc(client.db, 'couples', coupleId)));
});

test('storage prevents cross-couple reads, forged ownership, replacement and unsupported uploads', async () => {
  const { coupleId } = await pair();
  as('alice'); const path = `couples/${coupleId}/chatMedia/alice/1/photo.png`;
  const bytes = new Uint8Array([1, 2, 3]);
  await uploadBytes(ref(client.storage, path), bytes, { contentType: 'image/png' });
  as('bob'); await assertSucceeds(getBytes(ref(client.storage, path)));
  await assertFails(uploadBytes(ref(client.storage, path), bytes, { contentType: 'image/png' }));
  await assertFails(deleteObject(ref(client.storage, path)));
  await assertFails(uploadBytes(ref(client.storage, `couples/${coupleId}/chatMedia/bob/2/bad.bin`), bytes, { contentType: 'invalid/type' }));
  as('eve'); await assertFails(getBytes(ref(client.storage, path)));
  await assertFails(uploadBytes(ref(client.storage, `couples/${coupleId}/chatMedia/eve/3/photo.png`), bytes, { contentType: 'image/png' }));
});

test('backup replacement removes deleted keys without erasing unrelated document metadata', async () => {
  const { saveBackupValue } = await import('../src/lib/persistentBackup');
  await signup('alice');
  const backup = doc(client.db, 'users', 'alice', 'backups', 'local-state-latest');
  await setDoc(backup, { sourceDeviceId: 'existing-device', value: { 'route-date-plans:alice': '[1]', 'route-local-schedules:alice': '[2]' } });
  await saveBackupValue('alice', 'local-state-latest', { 'route-local-schedules:alice': '[]' });
  const saved = (await getDocFromServer(backup)).data();
  expect(saved?.value).toEqual({ 'route-local-schedules:alice': '[]' });
  expect(saved?.sourceDeviceId).toBe('existing-device');
  await saveBackupValue('alice', 'local-state-latest', {});
  expect((await getDocFromServer(backup)).data()?.value).toEqual({});
  as('bob');
  await assertFails(saveBackupValue('alice', 'local-state-latest', { forged: 'true' }));
});

test('cancelled call transactions cannot publish stale offers/answers or end a replacement call', async () => {
  const { startCoupleCall, answerCoupleCall, finishCoupleCall } = await import('../src/lib/coupleCall');
  const { coupleId } = await pair();
  as('alice');
  await expect(startCoupleCall(coupleId, 'cancelled', 'alice', 'bob', 'voice', { type: 'offer', sdp: 'offer' }, () => false)).rejects.toThrow('call-cancelled');
  expect((await getDoc(doc(client.db, 'couples', coupleId))).data()?.activeCall).toBeUndefined();
  await startCoupleCall(coupleId, 'first', 'alice', 'bob', 'voice', { type: 'offer', sdp: 'offer' });
  as('bob');
  await expect(answerCoupleCall(coupleId, 'first', 'bob', { type: 'answer', sdp: 'answer' }, () => false)).rejects.toThrow('call-cancelled');
  expect((await getDoc(doc(client.db, 'couples', coupleId))).data()?.activeCall.status).toBe('ringing');
  await finishCoupleCall(coupleId, 'first', 'ended', 'hangup');
  as('alice');
  await startCoupleCall(coupleId, 'replacement', 'alice', 'bob', 'voice', { type: 'offer', sdp: 'new-offer' });
  await finishCoupleCall(coupleId, 'first', 'failed', 'late-completion');
  const active = (await getDoc(doc(client.db, 'couples', coupleId))).data()?.activeCall;
  expect(active.callId).toBe('replacement');
  expect(active.status).toBe('ringing');
});

test('callee can write a legitimate call record without permitting forged text attribution', async () => {
  const { startCoupleCall, answerCoupleCall, finishCoupleCall } = await import('../src/lib/coupleCall');
  const { coupleId } = await pair();
  as('alice'); await startCoupleCall(coupleId, 'call-test', 'alice', 'bob', 'voice', { type: 'offer', sdp: 'test-offer' });
  as('bob'); await answerCoupleCall(coupleId, 'call-test', 'bob', { type: 'answer', sdp: 'test-answer' });
  await finishCoupleCall(coupleId, 'call-test', 'ended', 'hangup');
  const call = (await getDoc(doc(client.db, 'couples', coupleId))).data()?.activeCall;
  const log = (await getDoc(doc(client.db, 'couples', coupleId, 'messages', String(call.callLogMessageId)))).data();
  expect(log?.type).toBe('call'); expect(log?.authorUid).toBe('alice');
  await assertFails(setDoc(doc(client.db, 'couples', coupleId, 'messages', 'fake-call'), {
    ...message(10), type: 'call', authorUid: 'alice', callId: 'another-call', createdAt: serverTimestamp(),
  }));
});

test('legacy forged membership cannot expose a nonconsenting user profile', async () => {
  await signup('victim'); await signup('eve');
  await seed('couples/legacy-forged', { memberUids: ['eve', 'victim'], createdBy: 'eve', testMode: false });
  await seed('users/eve', { coupleId: 'legacy-forged', partnerUid: 'victim' });
  as('eve'); await assertFails(getDocFromServer(doc(client.db, 'users', 'victim')));
});

test('disconnect clears disposable chat and memory views without writing deletion tombstones', async () => {
  const { transitionCoupleCache } = await import('../src/utils/coupleCacheIsolation');
  transitionCoupleCache('scope-test', 'old-couple');
  localStorage.setItem('route.messages.v2', '[{"id":1}]');
  localStorage.setItem('route.memories.v2', '[{"id":2}]');
  expect(transitionCoupleCache('scope-test', null)).toBe(true);
  expect(localStorage.getItem('route.messages.v2')).toBeNull();
  expect(localStorage.getItem('route.memories.v2')).toBeNull();
  expect(localStorage.getItem('route.memories.deleted.v1')).toBeNull();
  transitionCoupleCache('scope-test', 'new-couple');
  expect(localStorage.getItem('route.memories.v2')).toBeNull();
});

test('simultaneous pending invitations cannot create a second active couple', async () => {
  await signup('alice'); await signup('bob'); await signup('eve');
  as('alice'); const first = await createCoupleInvite('alice', 'alice');
  as('eve'); const second = await createCoupleInvite('eve', 'eve');
  as('bob'); await connectWithInviteCode('bob', 'bob', first.code);
  await connectWithInviteCode('bob', 'bob', second.code);
  as('alice'); await assertFails(finalizeInviteAsOwner('alice', 'alice', first.code));
  as('eve'); await finalizeInviteAsOwner('eve', 'eve', second.code);
  as('bob'); await completeJoinerConnection('bob', second.code);
});


test('an accepted invitation reserves the joiner before their device completes the handshake', async () => {
  await signup('alice'); await signup('bob'); await signup('eve');
  as('alice'); const first = await createCoupleInvite('alice', 'alice');
  as('eve'); const second = await createCoupleInvite('eve', 'eve');
  as('bob'); await connectWithInviteCode('bob', 'bob', first.code);
  as('alice'); await finalizeInviteAsOwner('alice', 'alice', first.code);
  await assertFails(deleteDoc(doc(client.db, 'coupleInvites', first.code)));
  as('bob');
  await assertFails(connectWithInviteCode('bob', 'bob', second.code));
  await assertFails(updateDoc(doc(client.db, 'users', 'bob'), { pendingInviteCode: second.code }));
  await completeJoinerConnection('bob', first.code);
});

test('actionable activity: partners see genuine messages, source spoofing and outsider reads are blocked', async () => {
  const { coupleId } = await pair();
  as('alice');
  const msg = { id: 983217, sender: 'me' as const, type: 'text' as const, text: '안녕!', timestamp: new Date().toISOString(), read: false };
  await sendCoupleMessage(coupleId, 'alice', msg);
  const record = 'couples/' + coupleId + '/activity/chat-983217';
  expect((await getDocFromServer(doc(client.db, record))).data()?.target)
    .toEqual({screen:'chat',itemId:'983217'});
  as('bob');
  const partnerFeed = await new Promise<string[]>((resolve, reject) => {
    let stop: () => void = () => {};
    stop = subscribeCoupleActivities(coupleId,'bob',(items) => {
      if (!items.some((item) => item.id === 'chat-983217')) return;
      resolve(items.map((item) => item.id));
      queueMicrotask(() => stop());
    },reject);
  });
  expect(partnerFeed).toContain('chat-983217');
  await assertFails(setDoc(doc(client.db, 'couples', coupleId, 'activity', 'chat-spoof'), {
    id:'chat-spoof',kind:'chat',sourceId:'spoof',revision:0,authorUid:'bob',recipientUid:'alice',
    title:'가짜 알림',detail:'',target:{screen:'chat',itemId:'spoof'},createdAt:serverTimestamp(),
  }));
  await assertFails(deleteDoc(doc(client.db, record)));
  await signup('eve');
  const outsider = as('eve');
  await assertFails(getDocFromServer(doc(outsider.db, record)));
});



test('GPS owner consent is required for partner reads and writes; withdrawal preserves private history', async () => {
  const { coupleId } = await pair();
  const consentId = 'a'.repeat(36);
  const consentPath = ['couples', coupleId, 'locationConsent', 'alice'] as const;
  const path = ['couples', coupleId, 'locationSamples', 'alice-1780000000000'] as const;
  const visitPath = ['couples', coupleId, 'locations', 'alice-v1'] as const;
  const sample = { id: '1780000000000', latitude: 37.5665, longitude: 126.978,
    accuracy: 18, recordedAt: '2026-09-27T08:00:00.000Z', background: false };
  // Legacy history has no consentId. Keep it readable by its owner only.
  await seed(path.join('/'), {...sample, ownerUid:'alice', dayKey:'2026-09-27'});
  await seed(visitPath.join('/'), {id:'v1',ownerUid:'alice',dayKey:'2026-09-27',latitude:37,longitude:126});
  as('bob');
  await assertFails(getDocFromServer(doc(client.db, ...path)));
  await assertFails(getDocFromServer(doc(client.db, ...visitPath)));
  await assertFails(setDoc(doc(client.db, ...consentPath), {enabled:true,consentId,updatedAt:serverTimestamp()}));
  as('alice');
  await assertSucceeds(getDocFromServer(doc(client.db, ...path)));
  await assertFails(saveCoupleLocationSample(coupleId, 'alice', sample, consentId));
  await assertSucceeds(setDoc(doc(client.db, ...consentPath), {enabled:true,consentId,updatedAt:serverTimestamp()}));
  await assertSucceeds(saveCoupleLocationSample(coupleId, 'alice', sample, consentId));
  await assertSucceeds(saveCoupleLocationVisit(coupleId, 'alice', {id:'v2',latitude:37,longitude:126,accuracy:12,arrivedAt:'2026-09-27T08:00:00.000Z'}, consentId));
  as('bob');
  await assertSucceeds(getDocFromServer(doc(client.db, ...path)));
  await assertSucceeds(getDocFromServer(doc(client.db, ...visitPath)));
  await assertSucceeds(getDocsFromServer(query(collection(client.db, 'couples', coupleId, 'locationSamples'), where('ownerUid','==','alice'), where('dayKey','==','2026-09-27'))));
  await assertFails(setDoc(doc(client.db,...path),{latitude:37.57,updatedAt:serverTimestamp()},{merge:true}));
  as('alice');
  await assertSucceeds(setDoc(doc(client.db, ...consentPath), {enabled:false,consentId,updatedAt:serverTimestamp()}));
  await assertFails(saveCoupleLocationSample(coupleId, 'alice', sample, consentId));
  await assertSucceeds(getDocFromServer(doc(client.db,...path)));
  as('bob');
  await assertFails(getDocFromServer(doc(client.db,...path)));
  await assertFails(getDocFromServer(doc(client.db,...visitPath)));
  await assertFails(getDocsFromServer(query(collection(client.db, 'couples', coupleId, 'locations'), where('ownerUid','==','alice'), where('dayKey','==','2026-09-27'))));
  await assertFails(getDocsFromServer(query(collection(client.db, 'couples', coupleId, 'locationSamples'), where('ownerUid','==','alice'), where('dayKey','==','2026-09-27'))));
  as('alice');
  const newId = 'b'.repeat(36);
  await assertSucceeds(setDoc(doc(client.db,...consentPath),{enabled:true,consentId:newId,updatedAt:serverTimestamp()}));
  await assertFails(saveCoupleLocationSample(coupleId,'alice',sample,consentId));
  await assertSucceeds(saveCoupleLocationSample(coupleId,'alice',sample,newId));
  await assertFails(setDoc(doc(client.db,'couples',coupleId,'locationUploadTokens','alice'),{secretHash:'forged'}));
  await assertFails(getDocFromServer(doc(client.db,'couples',coupleId,'locationUploadTokens','alice')));
  await signup('eve');
  as('eve');
  await assertFails(getDocFromServer(doc(client.db,...path)));
  await assertFails(getDocFromServer(doc(client.db,...consentPath)));
});


test('retired map planning is inaccessible while archived records remain intact', async () => {
  const { coupleId } = await pair();
  as('alice');
  for (const collection of ['datePlaces', 'dateCourses', 'datePlans']) {
    const path = `couples/${coupleId}/${collection}/archived`;
    await seed(path, { title: '이전 기록' });
    await assertFails(getDocFromServer(doc(client.db, path)));
    await assertFails(setDoc(doc(client.db, path), { title: '새 기록' }));
    await assertFails(deleteDoc(doc(client.db, path)));
  }
});

test('user field validation rejects forged identity, arbitrary fields and malformed profiles without deleting legacy metadata', async () => {
  await signup('alice');
  const user = doc(client.db,'users','alice');
  await assertFails(updateDoc(user,{uid:'bob'}));
  await assertFails(updateDoc(user,{arbitrary:'bad'}));
  await assertFails(updateDoc(user,{'profile.name':42}));
  await assertFails(updateDoc(user,{'profile.statusMessage':'x'.repeat(61)}));
  await assertSucceeds(updateDoc(user,{'profile.statusMessage':'안녕',updatedAt:serverTimestamp()}));
  await env.withSecurityRulesDisabled(async c => { await updateDoc(doc(c.firestore() as unknown as Firestore,'users','alice'),{legacyMetadata:'keep'}); });
  await assertSucceeds(updateDoc(user,{'profile.nickname':'나너',updatedAt:serverTimestamp()}));
  expect((await getDocFromServer(user)).data()?.legacyMetadata).toBe('keep');
  await assertFails(updateDoc(user,{legacyMetadata:'modified'}));
});
test('GPS visit writes validate fields, coordinates and types; valid history is retained', async()=>{
  const {coupleId}=await pair();
  as('alice'); const consentId='a'.repeat(36);
  await setDoc(doc(client.db,'couples',coupleId,'locationConsent','alice'),{enabled:true,consentId,updatedAt:serverTimestamp()});
  const visit={id:'test-v1',latitude:37,longitude:126,accuracy:20,arrivedAt:'2026-09-27T08:00:00.000Z'};
  await assertSucceeds(saveCoupleLocationVisit(coupleId,'alice',visit,consentId));
  const target=doc(client.db,'couples',coupleId,'locations','alice-test-v1');
  await assertFails(updateDoc(target,{latitude:91,updatedAt:serverTimestamp()}));
  await assertFails(updateDoc(target,{accuracy:-1,updatedAt:serverTimestamp()}));
  await assertFails(updateDoc(target,{placeName:123,updatedAt:serverTimestamp()}));
  await assertFails(updateDoc(target,{privatePayload:'unexpected',updatedAt:serverTimestamp()}));
  await assertSucceeds(updateDoc(target,{placeName:'테스트',updatedAt:serverTimestamp()}));
  expect((await getDocFromServer(target)).data()?.latitude).toBe(37);
});

test('memory deletion requires owner or distinct approval, preserves records and media, and permits restoration',async()=>{
  const {coupleId}=await pair();
  const {changeMemoryDeletion}=await import('../src/lib/coupleMemories');
  const target=()=>doc(client.db,'couples',coupleId,'memories','101');
  const base={id:101,title:'추억',date:'2026-01-01',description:'기록',images:['https://example.invalid/photo'],ownerUid:'alice'};
  as('alice'); await assertSucceeds(setDoc(target(),base));
  const media=()=>ref(client.storage,'users/alice/backupMedia/memories/uploads/test.png');
  await assertSucceeds(uploadBytes(media(),new Uint8Array([1,2,3]),{contentType:'image/png'}));
  await assertFails(deleteObject(media()));
  await assertFails(uploadBytes(media(),new Uint8Array([4]),{contentType:'image/png'}));
  expect(Array.from(new Uint8Array(await getBytes(media())))).toEqual([1,2,3]);
  as('bob'); await assertFails(deleteDoc(target()));
  await assertFails(updateDoc(target(),{ownerUid:'bob'}));
  await assertFails(updateDoc(target(),{deletion:{status:'trashed',actorUid:'bob'}}));
  await changeMemoryDeletion(coupleId,'bob',101,'delete');
  let d=(await getDocFromServer(target())).data()!.deletion;
  expect(d.status).toBe('pending');
  expect((await getDocFromServer(doc(client.db,'couples',coupleId,'activity',d.eventId))).data()?.recipientUid).toBe('alice');
  await expect(changeMemoryDeletion(coupleId,'bob',101,'approve',d.eventId)).rejects.toThrow();
  await assertFails(updateDoc(target(),{title:'changed during approval'}));
  as('alice'); await changeMemoryDeletion(coupleId,'alice',101,'approve',d.eventId);
  d=(await getDocFromServer(target())).data()!.deletion;
  expect(d.status).toBe('trashed');
  expect((await getDocFromServer(target())).data()?.images).toEqual(base.images);
  await assertFails(deleteDoc(target())); await assertFails(updateDoc(target(),{title:'changed while trashed'}));
  expect(await getBytes(media())).toBeTruthy();
  await changeMemoryDeletion(coupleId,'alice',101,'restore',d.eventId);
  d=(await getDocFromServer(target())).data()!.deletion;
  expect(d.status).toBe('active');
  await expect(changeMemoryDeletion(coupleId,'alice',101,'delete','stale')).rejects.toThrow();
  await changeMemoryDeletion(coupleId,'alice',101,'delete',d.eventId);
  expect((await getDocFromServer(target())).data()?.deletion.status).toBe('trashed');
  await signup('eve'); as('eve'); await assertFails(getDocFromServer(target())); await assertFails(deleteDoc(target()));
});
test('legacy ownerless memories cannot be claimed; two different members approve deletion',async()=>{
  const {coupleId}=await pair();
  const {changeMemoryDeletion}=await import('../src/lib/coupleMemories');
  await seed('couples/'+coupleId+'/memories/202',{id:202,title:'기존',date:'2026-01-01',images:[]});
  const target=()=>doc(client.db,'couples',coupleId,'memories','202');
  as('alice'); await assertFails(updateDoc(target(),{ownerUid:'alice'}));
  await changeMemoryDeletion(coupleId,'alice',202,'delete');
  let d=(await getDocFromServer(target())).data()!.deletion;
  expect(d.status).toBe('pending');
  await expect(changeMemoryDeletion(coupleId,'alice',202,'approve',d.eventId)).rejects.toThrow();
  as('bob'); await changeMemoryDeletion(coupleId,'bob',202,'cancel',d.eventId);
  d=(await getDocFromServer(target())).data()!.deletion;
  expect(d.status).toBe('active');
  await changeMemoryDeletion(coupleId,'bob',202,'delete',d.eventId);
  d=(await getDocFromServer(target())).data()!.deletion;
  as('alice'); await changeMemoryDeletion(coupleId,'alice',202,'approve',d.eventId);
  expect((await getDocFromServer(target())).data()?.deletion.status).toBe('trashed');
  expect((await getDocFromServer(target())).data()?.ownerUid).toBeUndefined();
});

test('GPS actual consent transaction: first consent, owner-only access, joint verification and revocation', async () => {
  const { coupleId } = await pair();
  as('alice');
  const aliceId = await enableLocationConsent('alice', coupleId);
  expect(aliceId).toMatch(/^[A-Za-z0-9_-]{32,64}$/);
  expect(loadLocationSharing('alice', coupleId)).toMatchObject({ enabled: true, consentId: aliceId });
  expect((await getDocFromServer(doc(client.db, 'couples', coupleId, 'locationConsent', 'alice'))).data()).toMatchObject({ enabled: true, consentId: aliceId });
  as('bob');
  await expect(enableLocationConsent('alice', coupleId)).rejects.toMatchObject({ code: 'permission-denied' });
  const bobId = await enableLocationConsent('bob', coupleId);
  await verifyJointConsent(coupleId, 'bob', bobId, 'alice', aliceId);
  as('alice');
  markLocationRevocation('alice', coupleId, aliceId);
  expect(loadLocationSharing('alice', coupleId)).toMatchObject({ enabled: false, pendingRevoke: true });
  await expect(enableLocationConsent('alice', coupleId)).rejects.toThrow('location-revoke-pending');
  await flushLocationRevocation('alice', coupleId);
  expect(loadLocationSharing('alice', coupleId).pendingRevoke).not.toBe(true);
  as('bob');
  await expect(verifyJointConsent(coupleId, 'bob', bobId, 'alice', aliceId)).rejects.toThrow('location-consent-revoked');
  as('alice');
  const replacement = await enableLocationConsent('alice', coupleId);
  expect(replacement).not.toBe(aliceId);
  markLocationRevocation('alice', coupleId, aliceId);
  await flushLocationRevocation('alice', coupleId);
  expect((await getDocFromServer(doc(client.db, 'couples', coupleId, 'locationConsent', 'alice'))).data()).toMatchObject({ enabled: true, consentId: replacement });
});

test.skipIf(process.env.NANER_GPS_FUNCTIONS !== '1')('GPS emulator HTTP: Android origin, registration, background upload, partner listener, withdrawal, token revoke', async () => {
  const host = process.env.FUNCTIONS_EMULATOR_HOST;
  if (host !== '127.0.0.1:5001' || process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080' || process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9099') throw new Error('Loopback emulators required');
  const alice = await phoneSignup('+821011110003');
  const bob = await phoneSignup('+821011110004');
  Object.assign(client, alice); await syncUserProfile(alice.uid, profile('앨리스'));
  Object.assign(client, bob); await syncUserProfile(bob.uid, profile('밥'));
  Object.assign(client, alice); const invite = await createCoupleInvite(alice.uid, '앨리스');
  Object.assign(client, bob); await connectWithInviteCode(bob.uid, '밥', invite.code);
  Object.assign(client, alice); const coupleId = (await finalizeInviteAsOwner(alice.uid, '앨리스', invite.code))!.coupleId;
  Object.assign(client, bob); await completeJoinerConnection(bob.uid, invite.code);
  Object.assign(client, alice); const consentId = await enableLocationConsent(alice.uid, coupleId);
  const origin = 'https://localhost';
  const root = 'http://' + host + '/' + projectId + '/asia-northeast3/';
  const token = await getAuth(alice.db.app).currentUser!.getIdToken();
  const post = (name: string, body: unknown, authenticated = false) => fetch(root + name, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(authenticated ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  const preflight = await fetch(root + 'registerLocationUploadDevice', { method: 'OPTIONS', redirect: 'error', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
  const deniedOrigin = await fetch(root + 'registerLocationUploadDevice', { method: 'OPTIONS', redirect: 'error', headers: { Origin: 'https://untrusted.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
  // The Functions emulator may answer OPTIONS itself. Verify the application
  // handler on an actual POST and separately unit-test its exact CORS policy.
  expect([204, 403]).toContain(deniedOrigin.status);
  const deniedPost = await fetch(root + 'registerLocationUploadDevice', { method: 'POST', redirect: 'error', headers: { Origin: 'https://untrusted.example', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ coupleId, consentId }) });
  expect(deniedPost.status).toBe(403);
  expect((await deniedPost.json()).error).toBe('origin-not-allowed');
  const registered = await post('registerLocationUploadDevice', { coupleId, consentId }, true);
  expect(registered.status).toBe(201);
  expect(registered.headers.get('access-control-allow-origin')).toBe(origin);
  const credential = await registered.json() as { ownerUid: string; consentId: string; secret: string; tokenId: string };
  expect(credential).toMatchObject({ ownerUid: alice.uid, consentId });
  const timestamp = Date.now();
  const sample = { latitude: 37.5, longitude: 127, accuracy: 15, timestamp, background: true };
  const dayKey = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp));
  const payload = { coupleId, ownerUid: alice.uid, secret: credential.secret, points: [sample] };
  Object.assign(client, bob);
  const observed: string[] = [];
  const stop = subscribeMemberLocationSamples(coupleId, alice.uid, dayKey, points => observed.push(...points.map(point => point.id)), undefined, true);
  try {
    const uploaded = await post('uploadBackgroundLocation', payload);
    expect(uploaded.status).toBe(200);
    await vi.waitFor(() => expect(observed).toContain(String(timestamp)), { timeout: 5000 });
    const sampleRef = (db: Firestore) => doc(db, 'couples', coupleId, 'locationSamples', alice.uid + '-' + timestamp);
    await assertSucceeds(getDocFromServer(sampleRef(bob.db)));
    Object.assign(client, alice);
    markLocationRevocation(alice.uid, coupleId, consentId);
    await flushLocationRevocation(alice.uid, coupleId);
    expect((await post('uploadBackgroundLocation', payload)).status).toBe(401);
    await assertFails(getDocFromServer(sampleRef(bob.db)));
    await assertSucceeds(getDocFromServer(sampleRef(alice.db)));
    expect((await post('revokeLocationUploadDevice', { coupleId, tokenId: credential.tokenId }, true)).status).toBe(200);
  } finally { stop(); }
}, 60000);
