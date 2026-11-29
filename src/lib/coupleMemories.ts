import { collection, doc, getDocFromServer, onSnapshot, runTransaction, serverTimestamp } from 'firebase/firestore';
import { publishCoupleActivity } from './coupleActivity';
import type { Memory } from '../types';
import { db } from './firebase';
import { planMemoryAction, type MemoryAction } from './memoryDeletionPolicy';

type CloudMemory = Omit<Memory, 'createdBy' | 'deletion'> & {
  ownerUid: string;
  updatedAt?: unknown;
  createdAt?: unknown;
};

function memoryRef(coupleId: string, memoryId: number) {
  return doc(db, 'couples', coupleId, 'memories', String(memoryId));
}

const remoteMemorySignatures = new Map<string, string>();
const inFlightMemoryWrites = new Map<string, { signature: string; promise: Promise<void> }>();
const activeMemorySubscriptions = new Map<string, number>();

function memoryWriteKey(coupleId: string, memoryId: number) {
  return `${coupleId}:${memoryId}`;
}

function payloadSignature(payload: Omit<CloudMemory, 'updatedAt' | 'createdAt'>) {
  return JSON.stringify({
    id: payload.id,
    title: payload.title,
    date: payload.date,
    description: payload.description,
    images: payload.images,
    videos: payload.videos ?? [],
    location: payload.location ?? '',
    tags: payload.tags ?? [],
    favorite: payload.favorite ?? false,
    ownerUid: payload.ownerUid ?? '',
  });
}

function sanitizeMemory(memory: Memory, currentUid: string) {
  const ownerUid = memory.ownerUid || currentUid;
  const payload = JSON.parse(JSON.stringify({
    id: memory.id,
    title: memory.title,
    date: memory.date,
    description: memory.description,
    images: memory.images,
    videos: memory.videos,
    location: memory.location,
    tags: memory.tags,
    favorite: memory.favorite ?? false,
    ownerUid,
  })) as Omit<CloudMemory, 'updatedAt' | 'createdAt'>;
  return { payload, ownerUid };
}

/**
 * Canonical, persisted-field-only signature for a memory. This MUST stay in
 * sync with sanitizeMemory()'s payload shape and with how
 * subscribeCoupleMemories() rebuilds a Memory from a Firestore doc.
 *
 * Why this exists: App.tsx compares "the memory we last synced" against "the
 * current memory" to decide whether to write it back to Firestore. Comparing
 * raw Memory objects was buggy because Memory carries fields that are either
 * locally-derived and never persisted (createdBy, which flips between 'me'
 * and 'partner' purely based on which device is looking at it) or whose
 * on/off-device defaults don't match (a brand-new memory has `favorite:
 * undefined`, but Firestore always stores `favorite: false`). Those mismatches
 * meant a memory could look "changed" forever, even though nothing the user
 * did actually changed it - the couple's two devices would keep re-writing
 * the same memory back and forth, which is exactly what was flooding
 * Firestore ("Write stream exhausted maximum allowed queued writes") and
 * ballooning memory while the app just sat idle.
 */
export function memorySyncSignature(memory: Memory) {
  return JSON.stringify({
    id: memory.id,
    title: memory.title,
    date: memory.date,
    description: memory.description,
    images: memory.images,
    videos: memory.videos ?? [],
    location: memory.location ?? '',
    tags: memory.tags ?? [],
    favorite: memory.favorite ?? false,
    ownerUid: memory.ownerUid ?? '',
  });
}

function parseDeletion(raw: unknown): Memory['deletion'] {
  const d = raw as {status?:string;requestedBy?:string;actorUid?:string;changedAt?:{toDate?:()=>Date};eventId?:string} | undefined;
  if (!d || !['active','pending','trashed'].includes(d.status ?? '')) return undefined;
  return {status:d.status as NonNullable<Memory['deletion']>['status'], requestedBy:d.requestedBy ?? '',actorUid:d.actorUid ?? '',
    changedAt:d.changedAt?.toDate?.()?.toISOString() ?? '',eventId:d.eventId ?? ''};
}
function toMemory(item: { id: string; data: () => unknown }, currentUid: string): Memory | undefined {
  const data = item.data() as Partial<CloudMemory>;
  const id = Number(data.id ?? item.id);
  if (!Number.isFinite(id)) return undefined;
  const ownerUid = String(data.ownerUid ?? '');

  const memory: Memory = {
    id,
    title: String(data.title ?? ''),
    date: String(data.date ?? ''),
    description: String(data.description ?? ''),
    images: Array.isArray(data.images) ? data.images.filter((value): value is string => typeof value === 'string') : [],
    ownerUid: ownerUid || undefined,
    deletion: parseDeletion((data as Record<string,unknown>).deletion),
    createdBy: ownerUid && ownerUid !== currentUid ? 'partner' : 'me',
    favorite: Boolean(data.favorite),
  };
  if (Array.isArray(data.videos)) memory.videos = data.videos.filter((value): value is string => typeof value === 'string');
  if (data.location) memory.location = String(data.location);
  if (Array.isArray(data.tags)) memory.tags = data.tags.filter((value): value is string => typeof value === 'string');
  return memory;
}

function retainMemorySubscription(coupleId: string) {
  activeMemorySubscriptions.set(coupleId, (activeMemorySubscriptions.get(coupleId) ?? 0) + 1);
}

function releaseMemorySubscription(coupleId: string) {
  const remaining = Math.max(0, (activeMemorySubscriptions.get(coupleId) ?? 1) - 1);
  if (remaining > 0) {
    activeMemorySubscriptions.set(coupleId, remaining);
    return;
  }
  activeMemorySubscriptions.delete(coupleId);
  const prefix = `${coupleId}:`;
  for (const key of [...remoteMemorySignatures.keys()]) {
    if (key.startsWith(prefix)) remoteMemorySignatures.delete(key);
  }
}

export function subscribeCoupleMemories(
  coupleId: string,
  currentUid: string,
  onChange: (memories: Memory[], all: Memory[], confirmed: boolean) => void,
  onError: (error: unknown) => void = () => undefined,
) {
  const byId = new Map<number, Memory>();
  let emitted = false;
  let lastConfirmed = false;
  retainMemorySubscription(coupleId);

  const unsubscribe = onSnapshot(collection(db, 'couples', coupleId, 'memories'), {includeMetadataChanges:true}, (snapshot) => {
    const confirmed = !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
    let semanticChanged = !emitted || confirmed !== lastConfirmed;
    lastConfirmed = confirmed;

    // Firestore already knows which documents changed. Rebuilding every memory
    // object from snapshot.docs on each write was O(total album size) work even
    // when one favorite flag changed. Process only document changes instead.
    for (const change of snapshot.docChanges()) {
      const item = change.doc;
      const rawId = Number((item.data() as Partial<CloudMemory>).id ?? item.id);
      if (!Number.isFinite(rawId)) continue;
      const key = memoryWriteKey(coupleId, rawId);

      if (change.type === 'removed') {
        if (byId.delete(rawId)) semanticChanged = true;
        remoteMemorySignatures.delete(key);
        continue;
      }

      const memory = toMemory(item, currentUid);
      if (!memory) continue;
      const signature = memorySyncSignature(memory);
      const previous = byId.get(memory.id);
      const previousSignature = previous ? memorySyncSignature(previous) : '';

      // A serverTimestamp acknowledgement can produce another snapshot even
      // though none of the fields rendered by ROUTE changed. Keep the remote
      // write signature current but skip the React update in that case.
      remoteMemorySignatures.set(key, signature);
      if (previousSignature === signature && JSON.stringify(previous?.deletion) === JSON.stringify(memory.deletion)) continue;

      byId.set(memory.id, memory);
      semanticChanged = true;
    }

    if (!semanticChanged) return;
    const memories = [...byId.values()].sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
    emitted = true;
    onChange(memories.filter(item=>item.deletion?.status !== 'trashed'),memories,confirmed);
  }, onError);

  return () => {
    unsubscribe();
    byId.clear();
    releaseMemorySubscription(coupleId);
  };
}

export async function upsertCoupleMemory(coupleId: string, currentUid: string, memory: Memory, createOnly = false) {
  const { payload } = sanitizeMemory(memory, currentUid);
  const key = memoryWriteKey(coupleId, memory.id);
  const signature = payloadSignature(payload);

  // onSnapshot already tells us the exact persisted shape. If Firestore has
  // this same payload, do not enqueue another write merely to refresh updatedAt.
  if (remoteMemorySignatures.get(key) === signature) return;

  const inFlight = inFlightMemoryWrites.get(key);
  if (inFlight?.signature === signature) {
    await inFlight.promise;
    return;
  }

  // Only genuinely NEW memories generate notifications. Editing an album's
  // favorite, metadata or synchronizing a cached existing memory must not spam.
  const promise = (async () => {
    let isNew = false;
    if (!remoteMemorySignatures.has(key)) {
      try { isNew = !(await getDocFromServer(memoryRef(coupleId, memory.id))).exists(); }
      catch { /* Save the memory normally even if the optional check failed. */ }
    }
    const written = await runTransaction(db, async tx => {
      const target = memoryRef(coupleId,memory.id);
      const existing = await tx.get(target);
      if (existing.exists()) {
        if (createOnly) return false;
        if (['pending','trashed'].includes(existing.data()?.deletion?.status)) throw Error('memory-deletion-locked');
        // Never claim a legacy ownerless record or rewrite the owner of a shared memory.
        const {ownerUid: _owner, id: _id, ...fields} = payload;
        void _owner; void _id;
        tx.set(target,{...fields,updatedAt:serverTimestamp()},{merge:true});
      } else {
        tx.set(target,{...payload,ownerUid:createOnly && !memory.ownerUid ? '' : currentUid,updatedAt:serverTimestamp()});
      }
      return true;
    });
    if (!written) return;
    remoteMemorySignatures.set(key, signature);
    if (isNew && payload.ownerUid === currentUid) {
      await publishCoupleActivity(coupleId, currentUid, {
        id: 'memory-' + memory.id, kind: 'memory', sourceId: String(memory.id), revision: 0,
        title: '새 추억이 올라왔어요', detail: String(memory.title || '우리의 추억').slice(0, 200),
        target: { screen: 'album', itemId: String(memory.id) },
      }).catch((cause) => console.warn('[DANDULI memory activity]', cause));
    }
  })().finally(() => {
    const current = inFlightMemoryWrites.get(key);
    if (current?.promise === promise) inFlightMemoryWrites.delete(key);
  });

  inFlightMemoryWrites.set(key, { signature, promise });
  await promise;
}

export async function changeMemoryDeletion(coupleId: string, currentUid: string, memoryId: number, action: MemoryAction, expectedEventId = '') {
  const target = memoryRef(coupleId,memoryId);
  const eventId = 'memory-action-'+crypto.randomUUID();
  await runTransaction(db,async tx=>{
    const [item,pair] = await Promise.all([tx.get(target),tx.get(doc(db,'couples',coupleId))]);
    if (!item.exists()) throw Error('memory-not-synced');
    const data = item.data();
    const members = pair.data()?.memberUids as string[] | undefined;
    if (!members || (data.deletion?.eventId ?? '') !== expectedEventId) throw Error('memory-state-changed');
    const next = planMemoryAction(data.ownerUid ?? '',members,currentUid,data.deletion,action);
    const title = next.status === 'pending' ? '추억 삭제 요청이 왔어요' : next.status === 'trashed' ? (action === 'approve' ? '추억 삭제 요청이 승인됐어요' : '추억이 휴지통으로 이동했어요') : action === 'restore' ? '추억을 복구했어요' : '추억 삭제 요청이 취소되거나 거절됐어요';
    tx.update(target,{deletion:{...next,actorUid:currentUid,changedAt:serverTimestamp(),eventId},updatedAt:serverTimestamp()});
    tx.set(doc(db,'couples',coupleId,'activity',eventId),{id:eventId,authorUid:currentUid,recipientUid:members.find(x=>x!==currentUid),
      kind:'memory',title,detail:String(data.title ?? '우리의 추억').slice(0,200),target:{screen:'album',itemId:String(memoryId)},sourceId:String(memoryId),revision:1,createdAt:serverTimestamp()});
  });
}

export async function migrateLocalMemoriesToCouple(coupleId: string, currentUid: string, memories: Memory[]) {
  if (!memories.length) return;

  // Do not dump dozens of migration writes into Firestore at once. A tiny
  // concurrency window keeps the SDK write stream responsive and still moves
  // an old local album quickly enough for the first sync.
  let cursor = 0;
  const worker = async () => {
    while (cursor < memories.length) {
      const memory = memories[cursor++];
      await upsertCoupleMemory(coupleId, currentUid, {
        ...memory,
        ownerUid: memory.ownerUid,
        createdBy: memory.ownerUid && memory.ownerUid !== currentUid ? 'partner' : 'me',
      }, true);
    }
  };
  await Promise.all([worker(), worker()]);
}
