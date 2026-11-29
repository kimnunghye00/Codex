import { Capacitor } from '@capacitor/core';
import { clearIndexedDbPersistence, initializeFirestore, persistentLocalCache, terminate } from 'firebase/firestore';
import { firebaseApp } from './firebaseCore';
import { auth, authPersistenceReady } from './firebaseAuth';

export { firebaseApp, auth, authPersistenceReady };

// Capacitor runs the web Firebase SDK inside a private app WebView. Keep its
// Firestore cache across app restarts so previously loaded chats, schedules,
// locations and settings remain readable during a temporary network outage.
// Firestore itself now enters the graph only when a feature imports this module;
// session restoration can finish through firebaseAuth.ts without initializing DB.
const nativePersistenceAvailable = Capacitor.isNativePlatform() && typeof indexedDB !== 'undefined';
const CACHE_QUARANTINE_KEY = 'naner-firestore-cache-quarantined';
function cacheQuarantined() {
  try { return localStorage.getItem(CACHE_QUARANTINE_KEY) === '1'; }
  catch { return true; }
}
export const nativeFirestorePersistenceEnabled = nativePersistenceAvailable && !cacheQuarantined();
export const db = initializeFirestore(firebaseApp, nativeFirestorePersistenceEnabled
  ? {
      ignoreUndefinedProperties: true,
      localCache: persistentLocalCache({ cacheSizeBytes: 50 * 1024 * 1024 }),
    }
  : { ignoreUndefinedProperties: true });

export async function clearNativeFirestorePersistence() {
  if (!nativePersistenceAvailable) return;
  // Mark before attempting reset; a subsequent boot uses only memory cache
  // if the old persistence database could not be cleared safely.
  localStorage.setItem(CACHE_QUARANTINE_KEY, '1');
  try {
    await terminate(db);
  } catch (cause) {
    console.warn('[ROUTE firestore terminate]', cause);
  }
  try {
    await clearIndexedDbPersistence(db);
    localStorage.removeItem(CACHE_QUARANTINE_KEY);
  } catch (cause) {
    console.warn('[ROUTE firestore cache clear]', cause);
    throw cause;
  }
}
