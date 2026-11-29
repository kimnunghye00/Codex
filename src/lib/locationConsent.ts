import { doc, getDocFromServer, onSnapshot, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db } from './firebase';
import { loadLocationSharing, saveLocationSharing } from '../utils/location';

export type ServerLocationConsent = { enabled: boolean; consentId: string };
const consentRef = (coupleId: string, uid: string) => doc(db, 'couples', coupleId, 'locationConsent', uid);

export function subscribeLocationConsent(coupleId: string, uid: string, onValue: (value: ServerLocationConsent | null) => void) {
  return onSnapshot(consentRef(coupleId, uid), { includeMetadataChanges: true }, (snap) => {
    if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) { onValue(null); return; }
    const data = snap.data();
    onValue({ enabled: data?.enabled === true, consentId: typeof data?.consentId === 'string' ? data.consentId : '' });
  }, () => onValue(null));
}

export async function enableLocationConsent(uid: string, coupleId: string) {
  if (loadLocationSharing(uid, coupleId).pendingRevoke) throw new Error('location-revoke-pending');
  const consentId = crypto.randomUUID();
  await runTransaction(db, async (tx) => {
    const ref = consentRef(coupleId, uid);
    await tx.get(ref);
    if (loadLocationSharing(uid, coupleId).pendingRevoke) throw Error('location-revoke-pending');
    tx.set(ref, { enabled: true, consentId, updatedAt: serverTimestamp() });
  });
  saveLocationSharing(uid, coupleId, { enabled: true, consentId });
  return consentId;
}

// Stop locally immediately; retry the server transaction without ever
// overwriting a newer consent from another device.
export function markLocationRevocation(uid: string, coupleId: string, consentId: string) {
  if (!consentId) return;
  saveLocationSharing(uid, coupleId, { enabled: false, consentId, pendingRevoke: true });
}
export async function flushLocationRevocation(uid: string, coupleId: string) {
  const state = loadLocationSharing(uid, coupleId);
  if (!state.pendingRevoke || !state.consentId) return;
  const consentId = state.consentId;
  const ref = consentRef(coupleId, uid);
  await runTransaction(db, async (tx) => {
    const data = (await tx.get(ref)).data();
    if (data?.consentId === consentId && data.enabled === true) {
      tx.set(ref, { enabled: false, consentId, updatedAt: serverTimestamp() });
    }
  });
  const current = loadLocationSharing(uid, coupleId);
  if (current.pendingRevoke && current.consentId === consentId) saveLocationSharing(uid, coupleId, { enabled: false, consentId });
}

export async function verifyJointConsent(coupleId: string, uid: string, ownId: string, partnerUid: string, partnerId: string) {
  if (!coupleId || !uid || !partnerUid || !ownId || !partnerId) throw Error('location-consent-required');
  const [mine, partner] = await Promise.all([getDocFromServer(consentRef(coupleId,uid)),getDocFromServer(consentRef(coupleId,partnerUid))]);
  if (mine.data()?.enabled !== true || mine.data()?.consentId !== ownId
    || partner.data()?.enabled !== true || partner.data()?.consentId !== partnerId) throw Error('location-consent-revoked');
}
