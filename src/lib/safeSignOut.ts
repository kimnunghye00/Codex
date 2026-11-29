import { signOut } from 'firebase/auth';
import { doc, getDocFromServer, waitForPendingWrites } from 'firebase/firestore';
import { auth, db } from './firebase';
import { flushBackupBeforeLogout } from './persistentBackupEfficient';
import { validLocalStateBackup, localStateBackupKeys } from './localStateBackup';
import { consentKeysForAccount, disabledConsentValue, registerCleanupReceipt, takeCleanupReceipt, verifiedCleanupReceipt } from './accountLocalData';
import { flushLocationRevocation } from './locationConsent';
import { stopNativeBackgroundLocation } from './native';

let pending: Promise<void> | undefined;
function timeout<T>(promise: Promise<T>, ms = 12000): Promise<T> {
  return new Promise((resolve,reject) => {
    const timer = window.setTimeout(() => reject(Error('logout-sync-timeout')),ms);
    promise.then(v=>{window.clearTimeout(timer);resolve(v);},e=>{window.clearTimeout(timer);reject(e);});
  });
}
function canonical(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string,unknown>;
    return '{'+Object.keys(obj).sort().map(k=>JSON.stringify(k)+':'+canonical(obj[k])).join(',')+'}';
  }
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  return JSON.stringify(value) ?? 'null';
}
async function signOutCurrent() {
  const user = auth.currentUser;
  if (!user) return;
  const uid = user.uid;
  const stillCurrent = () => { if (auth.currentUser !== user) throw Error('logout-account-changed'); };
  const prefix = 'naner-location-consent-v3:'+uid+':';
  // Disable collection locally first. Keep a pending marker until the server
  // acknowledges this device generation; never revoke another device's newer consent.
  for (const key of consentKeysForAccount(uid,localStorage)) {
    const off = disabledConsentValue(localStorage.getItem(key));
    if (off === null) localStorage.removeItem(key);
    else localStorage.setItem(key,off);
  }
  window.dispatchEvent(new Event('route-persistent-state-change'));
  await timeout(stopNativeBackgroundLocation());
  stillCurrent();
  for (const key of consentKeysForAccount(uid,localStorage)) {
    if (key.startsWith(prefix)) {
      try { await timeout(flushLocationRevocation(uid,key.slice(prefix.length))); }
      catch (error) {
        // A disconnected historical couple already denies consent reads and
        // uploads. Keep its pending marker rather than blocking logout forever.
        if ((error as {code?: string})?.code !== 'permission-denied') throw error;
      }
    }
    stillCurrent();
  }
  await timeout(flushBackupBeforeLogout(uid));
  await timeout(waitForPendingWrites(db));
  stillCurrent();
  const [backup,profile] = await timeout(Promise.all([
    getDocFromServer(doc(db,'users',uid,'backups','local-state-latest')),
    getDocFromServer(doc(db,'users',uid)),
  ]));
  stillCurrent();
  const cloud = validLocalStateBackup(uid,backup.data()?.value);
  const receipt = verifiedCleanupReceipt(uid,localStorage,cloud);
  // No unconfirmed location/draft/schedule data is removed. Fail logout if
  // a backed-up key differs, rather than silently losing unsynced records.
  for (const key of localStateBackupKeys(uid)) {
    if (key.endsWith(':'+uid) && localStorage.getItem(key) !== null && !Object.hasOwn(receipt,key)) throw Error('logout-backup-unconfirmed');
  }
  const profileKey = 'meluni-profile:'+uid;
  const profileRaw = localStorage.getItem(profileKey);
  if (profileRaw !== null && profile.exists()) {
    try { if (canonical(JSON.parse(profileRaw)) === canonical(profile.data()?.profile)) receipt[profileKey] = profileRaw; } catch { /* preserve invalid or unsynced local profile */ }
  }
  // The auth listener consumes this only when it observes the old owner's
  // departure. On any late write, the equality check retains the new value.
  registerCleanupReceipt(uid,receipt);
  try { await signOut(auth); } catch (error) { takeCleanupReceipt(uid); throw error; }
}
export function safeSignOut() {
  if (!pending) pending = signOutCurrent().finally(()=>{pending=undefined;});
  return pending;
}
