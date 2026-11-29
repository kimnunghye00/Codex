import { onAuthStateChanged } from 'firebase/auth';
import { auth } from './lib/firebaseAuth';
import { decideAccountIsolation } from './utils/accountIsolationPolicy';
import { signalPersistentStateChange } from './utils/persistenceSignal';
import { applyCleanupReceipt, consentKeysForAccount, disabledConsentValue, takeCleanupReceipt } from './lib/accountLocalData';

const NETWORK_BANNER_ID = 'route-network-status';
const RECOVERY_RELOAD_PREFIX = 'route.backup.reloadApplied:';
const ACCOUNT_SWITCH_RELOAD_KEY = 'route.accountSwitch.reload';
const LOCAL_DATA_OWNER_KEY = 'route.localData.ownerUid';
const ALBUM_PENDING_KEY = 'route.albumSync.pending';
const ACCOUNT_SHARED_CACHE_KEYS = [
  'route.messages.v2',
  'route.memories.v2',
  'route.memories.deleted.v1',
  'route.albumSync.pending',
] as const;

const rawStorageSetItem = typeof Storage !== 'undefined' ? Storage.prototype.setItem : undefined;
const rawStorageRemoveItem = typeof Storage !== 'undefined' ? Storage.prototype.removeItem : undefined;
const LEGACY_MEDIA_CACHE_LIMIT = 2_000_000;

function purgeLegacyHeavyMediaCaches() {
  try {
    for (const key of ['route.memories.v2', 'route.messages.v2'] as const) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const containsEmbeddedMedia =
        raw.includes('data:image/') ||
        raw.includes('data:video/') ||
        raw.includes('blob:');
      if (!containsEmbeddedMedia && raw.length <= LEGACY_MEDIA_CACHE_LIMIT) continue;

      if (rawStorageRemoveItem) rawStorageRemoveItem.call(localStorage, key);
      else localStorage.removeItem(key);
      console.warn('[ROUTE memory recovery] cleared oversized legacy cache', key);
    }

    // These markers belong to the retired per-account album synchronizer.
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (!key || (!key.startsWith('route.albumSync.pending') && key !== 'route.albumSync.pending')) continue;
      if (rawStorageRemoveItem) rawStorageRemoveItem.call(localStorage, key);
      else localStorage.removeItem(key);
    }
  } catch (error) {
    console.warn('[ROUTE memory recovery] legacy cache cleanup failed', error);
  }
}
let onlineHideTimer: number | undefined;
let accountResetInProgress = false;
let runtimeListenersInstalled = false;
let runtimeRecoveryPromise: Promise<void> | undefined;

function banner() {
  let node = document.getElementById(NETWORK_BANNER_ID);
  if (node) return node;

  node = document.createElement('div');
  node.id = NETWORK_BANNER_ID;
  node.className = 'route-network-status';
  node.setAttribute('role', 'status');
  node.setAttribute('aria-live', 'polite');
  document.body.appendChild(node);
  return node;
}

function setNetworkState(online: boolean, announceReconnect = false) {
  const root = document.documentElement;
  root.dataset.routeNetwork = online ? 'online' : 'offline';
  root.classList.toggle('route-offline', !online);

  const node = banner();
  if (onlineHideTimer !== undefined) {
    window.clearTimeout(onlineHideTimer);
    onlineHideTimer = undefined;
  }

  if (!online) {
    node.textContent = '인터넷 연결이 끊겼어요 · 저장된 내용은 그대로 사용할 수 있어요';
    node.dataset.state = 'offline';
    node.classList.add('show');
    return;
  }

  if (announceReconnect) {
    node.textContent = '인터넷이 다시 연결됐어요 · 변경 내용을 동기화하고 있어요';
    node.dataset.state = 'online';
    node.classList.add('show');
    onlineHideTimer = window.setTimeout(() => node.classList.remove('show'), 2600);
  } else {
    node.classList.remove('show');
  }
}

function flushPendingState() {
  if (!navigator.onLine || accountResetInProgress) return;

  if (localStorage.getItem(ALBUM_PENDING_KEY) === '1') {
    // The legacy per-account album synchronizer was retired after memories
    // moved to the couple-scoped realtime collection. Clear its old pending
    // marker instead of loading a second, duplicate album sync pipeline.
    try { localStorage.removeItem(ALBUM_PENDING_KEY); } catch { /* Retired sync marker cleanup is best-effort when storage is blocked. */ }
  }
  try { signalPersistentStateChange(); } catch (error) { console.warn('[ROUTE reconnect backup]', error); }
  window.dispatchEvent(new Event('route-network-restored'));
}

function recoverRestoredBackup() {
  const uid = auth.currentUser?.uid;
  if (!uid || accountResetInProgress) return;
  const key = `${RECOVERY_RELOAD_PREFIX}${uid}`;
  try {
    if (sessionStorage.getItem(key) === '1') return;
    sessionStorage.setItem(key, '1');
  } catch { /* Storage may be blocked; still attempt to show the restored data. */ }

  window.setTimeout(() => window.location.reload(), 80);
}

function clearRecoveryReloadMarkers() {
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(RECOVERY_RELOAD_PREFIX)) sessionStorage.removeItem(key);
    }
  } catch { /* Session marker cleanup cannot prevent sign-out recovery. */ }
}

function localDataOwner() {
  try { return localStorage.getItem(LOCAL_DATA_OWNER_KEY) || ''; }
  catch { return ''; }
}

function hasSharedLocalCache() {
  try {
    return ACCOUNT_SHARED_CACHE_KEYS.some((key) => {
      const value = localStorage.getItem(key);
      return value !== null && value !== '' && value !== '[]' && value !== '{}';
    });
  } catch {
    return false;
  }
}

function removeSharedLocalCache(clearOwner: boolean) {
  try {
    ACCOUNT_SHARED_CACHE_KEYS.forEach((key) => {
      if (rawStorageRemoveItem) rawStorageRemoveItem.call(localStorage, key);
      else localStorage.removeItem(key);
    });
    if (clearOwner) {
      if (rawStorageRemoveItem) rawStorageRemoveItem.call(localStorage, LOCAL_DATA_OWNER_KEY);
      else localStorage.removeItem(LOCAL_DATA_OWNER_KEY);
    }
  } catch (error) {
    console.warn('[ROUTE account cache isolation]', error);
  }
}

function setLocalDataOwner(uid: string) {
  try {
    if (rawStorageSetItem) rawStorageSetItem.call(localStorage, LOCAL_DATA_OWNER_KEY, uid);
    else localStorage.setItem(LOCAL_DATA_OWNER_KEY, uid);
  } catch { /* If storage is blocked, the next startup must re-evaluate ownership. */ }
}

export function isAccountResetInProgress() { return accountResetInProgress; }

async function clearFirestoreAndReload(marker: string) {
  if (accountResetInProgress) return;
  accountResetInProgress = true;
  try { sessionStorage.setItem(ACCOUNT_SWITCH_RELOAD_KEY, marker); } catch { /* Reload remains necessary even if its session marker cannot be stored. */ }
  try {
    const { stopNativeBackgroundLocation } = await import('./lib/native');
    await stopNativeBackgroundLocation();
  } catch (cause) { console.warn('[NANER native location stop]', cause); }
  try {
    const { clearFirestoreCacheForAccountReset } = await import('./lib/firestoreCacheReset');
    await clearFirestoreCacheForAccountReset();
  } catch (cause) {
    // Never trust an uncleared IndexedDB on the next account. Firebase startup
    // disables persistence when this flag is present.
    try { localStorage.setItem('naner-firestore-cache-quarantined','1'); }
    catch { console.error('[NANER cache isolation blocked]',cause); return; }
  }
  window.location.reload();
}

async function applyAccountIsolation(uid: string | null, markInitialReady: () => void) {
  if (!uid) {
    clearRecoveryReloadMarkers();
    try { sessionStorage.removeItem(ACCOUNT_SWITCH_RELOAD_KEY); } catch { /* An unavailable session store must not prevent sign-out. */ }
  }

  const previousOwner = localDataOwner();
  const sharedCachePresent = hasSharedLocalCache();
  const action = decideAccountIsolation(previousOwner, sharedCachePresent, uid);

  if (action === 'ready') {
    markInitialReady();
    return;
  }

  if (action === 'adopt-owner') {
    if (uid) setLocalDataOwner(uid);
    markInitialReady();
    return;
  }

  if (previousOwner && previousOwner !== uid) {
    // Do not erase unconfirmed records on forced auth changes. They remain
    // scoped to their owner. Only exact server-confirmed values can be purged.
    try {
      applyCleanupReceipt(localStorage,takeCleanupReceipt(previousOwner), key => {
        if (rawStorageRemoveItem) rawStorageRemoveItem.call(localStorage,key);
        else localStorage.removeItem(key);
      });
      for (const key of consentKeysForAccount(previousOwner,localStorage)) {
        const value = disabledConsentValue(localStorage.getItem(key));
        if (value === null) localStorage.removeItem(key);
        else if (rawStorageSetItem) rawStorageSetItem.call(localStorage,key,value);
        else localStorage.setItem(key,value);
      }
    } catch (cause) { console.warn('[NANER private cache cleanup]',cause); }
  }

  if (action === 'reset-signout') {
    removeSharedLocalCache(true);
    await clearFirestoreAndReload(`signed-out:${previousOwner}`);
    return;
  }

  if (action === 'reset-switch') {
    removeSharedLocalCache(false);
    if (uid) setLocalDataOwner(uid);
    await clearFirestoreAndReload(`account-switch:${uid ?? 'signed-out'}`);
    return;
  }

  if (action === 'reset-orphan') {
    removeSharedLocalCache(!uid);
    if (uid) setLocalDataOwner(uid);
    await clearFirestoreAndReload(`orphaned-cache:${uid ?? 'signed-out'}`);
    return;
  }

  markInitialReady();
}

function installRuntimeListeners() {
  if (runtimeListenersInstalled) return;
  runtimeListenersInstalled = true;

  setNetworkState(navigator.onLine);

  window.addEventListener('offline', () => setNetworkState(false));
  window.addEventListener('online', () => {
    setNetworkState(true, true);
    flushPendingState();
  });

  window.addEventListener('route-backup-restored', recoverRestoredBackup);
  window.addEventListener('route-app-resume', () => {
    setNetworkState(navigator.onLine, false);
    flushPendingState();
  });

  window.addEventListener('pageshow', (event) => {
    if ((event as PageTransitionEvent).persisted) {
      setNetworkState(navigator.onLine, false);
      flushPendingState();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      setNetworkState(navigator.onLine, false);
      flushPendingState();
    }
  });
}

export function initializeRuntimeRecovery() {
  if (runtimeRecoveryPromise) return runtimeRecoveryPromise;
  purgeLegacyHeavyMediaCaches();
  installRuntimeListeners();

  runtimeRecoveryPromise = new Promise<void>((resolve) => {
    let initialReady = false;
    const markInitialReady = () => {
      if (initialReady) return;
      initialReady = true;
      resolve();
    };

    onAuthStateChanged(auth, (user) => {
      void applyAccountIsolation(user?.uid ?? null, markInitialReady).catch((cause) => {
        console.error('[ROUTE account isolation]', cause);
        if (!accountResetInProgress) markInitialReady();
      });
    }, (cause) => {
      console.error('[ROUTE auth isolation listener]', cause);
      markInitialReady();
    });
  });

  return runtimeRecoveryPromise;
}
