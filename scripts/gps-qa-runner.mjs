import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
for (const [key, value] of Object.entries({FIRESTORE_EMULATOR_HOST:'127.0.0.1:8080', FIREBASE_AUTH_EMULATOR_HOST:'127.0.0.1:9099'})) {
  if (process.env[key] !== value) throw new Error('Loopback emulator required: ' + key);
}
if (process.env.DANDULI_BASELINE_RULES) throw new Error('GPS gate must use current firestore.rules');
console.log('Firestore rules SHA-256:', createHash('sha256').update(readFileSync('firestore.rules')).digest('hex'));
const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs','run','--config','vitest.security.config.ts','-t','GPS'], {
  stdio:'inherit', env:{...process.env, NANER_GPS_FUNCTIONS:'1', FUNCTIONS_EMULATOR_HOST:'127.0.0.1:5001'}
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
