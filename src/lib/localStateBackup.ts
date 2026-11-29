export type LocalStateBackup = Record<string, string>;

export function localStateBackupKeys(uid: string) {
  return [
    `route-scheduled-chat:${uid}`,
    `route-date-plans:${uid}`,
    `route-local-schedules:${uid}`,
    `meluni-location-visits:${uid}`,
    'route.memories.deleted.v1',
  ];
}

export function readLocalStateBackup(uid: string, storage: Pick<Storage, 'getItem'>): LocalStateBackup {
  const result: LocalStateBackup = {};
  for (const key of localStateBackupKeys(uid)) {
    const value = storage.getItem(key);
    if (value !== null) result[key] = value;
  }
  return result;
}

export function validLocalStateBackup(uid: string, value: unknown): LocalStateBackup {
  const result: LocalStateBackup = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const key of localStateBackupKeys(uid)) {
    const entry = (value as Record<string, unknown>)[key];
    if (Object.hasOwn(value, key) && typeof entry === 'string') result[key] = entry;
  }
  return result;
}

// Preserve keys not owned by this writer, including unknown legacy fields.
// An absent local key is not evidence of a deliberate user deletion. The app
// writes explicit empty arrays/maps when a supported collection is emptied.
export function mergeConfirmedLocalState(uid: string, remote: unknown, baseline: LocalStateBackup, local: LocalStateBackup) {
  if (remote !== undefined && (!remote || typeof remote !== 'object' || Array.isArray(remote))) throw Error('backup-invalid-remote');
  const original = (remote ?? {}) as Record<string, unknown>;
  const result = {...original};
  const safe = validLocalStateBackup(uid, local);
  for (const [key,value] of Object.entries(safe)) {
    if (baseline[key] === value) continue;
    if (original[key] !== baseline[key] && original[key] !== value) throw Error('backup-concurrent-device-conflict');
    result[key] = value;
  }
  return result;
}
