import type { LocalStateBackup } from './localStateBackup';
const cleanupKeys = (uid:string) => ['route-scheduled-chat:'+uid,'route-date-plans:'+uid,'route-local-schedules:'+uid,'meluni-location-visits:'+uid];

export type CleanupReceipt = Record<string,string>;
type StorageReader = Pick<Storage,'getItem'|'key'|'length'>;

/** Only exact UID keys are eligible, never another account or shared records. */
export function verifiedCleanupReceipt(uid: string, storage: Pick<Storage,'getItem'>, cloud: LocalStateBackup): CleanupReceipt {
  const result: CleanupReceipt = {};
  for (const key of cleanupKeys(uid)) {
    if (!key.endsWith(':'+uid)) continue;
    const value = storage.getItem(key);
    if (value !== null && Object.hasOwn(cloud,key) && cloud[key] === value) result[key] = value;
  }
  return result;
}
export function applyCleanupReceipt(storage: Pick<Storage,'getItem'>, receipt: CleanupReceipt, remove: (key:string)=>void) {
  for (const [key,value] of Object.entries(receipt)) {
    // A write made after confirmation must not be discarded.
    if (storage.getItem(key) === value) remove(key);
  }
}
export function consentKeysForAccount(uid: string, storage: StorageReader) {
  const keys: string[] = [];
  if (!uid) return keys;
  for (let i=0;i<storage.length;i++) {
    const key = storage.key(i);
    if (key === 'meluni-location-sharing:'+uid || key?.startsWith('naner-location-consent-v3:'+uid+':')) keys.push(key);
  }
  return keys;
}
export function disabledConsentValue(raw: string | null) {
  try {
    const state = JSON.parse(raw ?? 'null');
    if (typeof state?.consentId === 'string' && /^[A-Za-z0-9_-]{32,64}$/.test(state.consentId)) {
      return JSON.stringify({...state,enabled:false,pendingRevoke:state.enabled === true || state.pendingRevoke === true});
    }
  } catch { /* Legacy flag or invalid JSON; never activate it. */ }
  return null;
}
const receipts = new Map<string,CleanupReceipt>();
export function registerCleanupReceipt(uid: string, receipt: CleanupReceipt) { receipts.set(uid,receipt); }
export function takeCleanupReceipt(uid: string) {
  const receipt = receipts.get(uid) ?? {};
  receipts.delete(uid);
  return receipt;
}
