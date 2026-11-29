import { onAuthStateChanged, type User } from 'firebase/auth';
import { doc, getDocFromServer, runTransaction, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  type MemoryDeletionMap,
} from '../utils/storage';
import { auth, db } from './firebase';
import { mergeConfirmedLocalState, validLocalStateBackup, type LocalStateBackup } from './localStateBackup';

const KEEP_POLICY = 'keep-until-user-deletes';
const RESTORED_SESSION_KEY = 'route.backup.restored.uid';

type BackupEnvelope<T> = {
  value?: T;
  deleted?: MemoryDeletionMap;
  updatedAt?: unknown;
  retentionPolicy?: string;
  sourceDeviceId?: string;
};


function backupRef(uid: string, key: string) {
  return doc(db, 'users', uid, 'backups', key);
}









export async function saveBackupValue<T>(uid: string, key: string, value: T) {
  if (!uid) return;
  await setDoc(backupRef(uid, key), {
    value,
    updatedAt: serverTimestamp(),
    retentionPolicy: KEEP_POLICY,
  } satisfies BackupEnvelope<T>, { mergeFields: ['value', 'updatedAt', 'retentionPolicy'] });
}

// Write only keys changed against a confirmed server baseline. Concurrent
// device edits to the same key fail closed instead of silently replacing them.
export async function saveLocalStateBackup(uid: string, local: LocalStateBackup, baseline: LocalStateBackup) {
  if (auth.currentUser?.uid !== uid) throw Error('backup-user-changed');
  const target = backupRef(uid, 'local-state-latest');
  await runTransaction(db, async (tx) => {
    if (auth.currentUser?.uid !== uid) throw Error('backup-user-changed');
    const current = (await tx.get(target)).data()?.value;
    const value = mergeConfirmedLocalState(uid, current, baseline, local);
    tx.set(target, { value, updatedAt: serverTimestamp(), retentionPolicy: KEEP_POLICY },
      { mergeFields: ['value', 'updatedAt', 'retentionPolicy'] });
  });
}

export async function loadBackupValue<T>(uid: string, key: string): Promise<T | undefined> {
  if (!uid) return undefined;
  // A stale offline snapshot cannot establish a safe baseline for replacement.
  const snapshot = await getDocFromServer(backupRef(uid, key));
  if (!snapshot.exists()) return undefined;
  return (snapshot.data() as BackupEnvelope<T>).value;
}




export async function restoreCoreBackup() {
  // Chat and couple memories are now restored by their realtime Firestore
  // collections. Reading legacy "messages-latest" / "memories-live" documents
  // here could pull old base64 media into memory a second time and crash Chrome.
  return { messages: [], memories: [], deleted: {} as MemoryDeletionMap };
}

async function waitForInitialAuth(): Promise<User | null> {
  return new Promise((resolve) => {
    let done = false;
    let unsubscribe: () => void = () => {};
    const finish = (user: User | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timeout);
      unsubscribe();
      resolve(user);
    };
    const timeout = window.setTimeout(() => finish(auth.currentUser), 3500);
    unsubscribe = onAuthStateChanged(auth, finish);
  });
}

async function restoreIntoLocalStorage(uid: string) {
  const expectedUser = auth.currentUser;
  if (expectedUser?.uid !== uid) throw new Error('backup-user-changed');
  const [localState, userSnapshot] = await Promise.all([
    loadBackupValue<LocalStateBackup>(uid, 'local-state-latest'),
    getDocFromServer(doc(db, 'users', uid)),
  ]);

  if (auth.currentUser !== expectedUser) throw new Error('backup-user-changed');

  let changed = false;
  const cloudState = validLocalStateBackup(uid, localState);

  if (localState) {
    Object.entries(cloudState).forEach(([key, value]) => {
      if (localStorage.getItem(key) === null && typeof value === 'string') {
        localStorage.setItem(key, value);
        changed = true;
      }
    });
  }

  const profileKey = `meluni-profile:${uid}`;
  if (localStorage.getItem(profileKey) === null && userSnapshot.exists()) {
    const cloudProfile = userSnapshot.data()?.profile;
    if (cloudProfile && typeof cloudProfile === 'object') {
      localStorage.setItem(profileKey, JSON.stringify(cloudProfile));
      changed = true;
    }
  }

  return { changed, cloudState };
}

let prepared: { user: User; promise: ReturnType<typeof restoreIntoLocalStorage> } | null = null;

// Share startup restoration with the efficient writer. Rejected restoration is
// never treated as an empty cloud backup, and may be retried after reconnecting.
export function prepareUserLocalStateBackup(uid: string) {
  const user = auth.currentUser;
  if (!user || user.uid !== uid) return Promise.reject(new Error('backup-user-changed'));
  if (prepared?.user === user) return prepared.promise;
  const promise = restoreIntoLocalStorage(uid).catch((error) => {
    if (prepared?.promise === promise) prepared = null;
    throw error;
  });
  prepared = { user, promise };
  return promise;
}

export async function preparePersistentBackup() {
  const user = await waitForInitialAuth();
  if (!user) return;
  try {
    await prepareUserLocalStateBackup(user.uid);
    if (auth.currentUser?.uid === user.uid) sessionStorage.setItem(RESTORED_SESSION_KEY, user.uid);
  } catch (error) {
    console.warn('[ROUTE backup restore]', error);
  }
}

