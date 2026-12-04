const crypto = require('node:crypto');
const { getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore, Timestamp } = require('firebase-admin/firestore');
const { onRequest } = require('firebase-functions/v2/https');

if (!getApps().length) initializeApp();

const REGION = 'asia-northeast3';
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BATCH = 24;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_ACCURACY_METERS = 300;
const MIN_UPLOAD_INTERVAL_MS = 1500;
const MIN_REGISTER_INTERVAL_MS = 1000;
const functionLimits = { maxInstances: 10, concurrency: 20, cors: false };
const allowedOrigins = new Set([
  'https://meluni-f4e00.web.app',
  'https://meluni-f4e00.firebaseapp.com',
  'https://danduli.web.app',
  'https://danduli.firebaseapp.com',
  'http://localhost:5173',
  'http://localhost',
  // Capacitor Android is explicitly configured with androidScheme: 'https'.
  'https://localhost',
  'capacitor://localhost',
]);

function json(res, status, body) {
  res.status(status).set('Cache-Control', 'private, no-store').json(body);
}

function allowCors(req, res) {
  const origin = req.get('origin') || '';
  if (!origin) return true;
  if (!allowedOrigins.has(origin)) {
    json(res, 403, { error: 'origin-not-allowed' });
    return false;
  }
  res.set('Access-Control-Allow-Origin', origin);
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.status(204).send('');
    return false;
  }
  return true;
}

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
}

function hashSecret(secret) {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function dayKeyFromMs(value) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(value));
  const part = (type) => parts.find((item) => item.type === type)?.value || '';
  return part('year') + '-' + part('month') + '-' + part('day');
}

function normalizePoint(value, now = Date.now()) {
  if (!value || typeof value !== 'object') return null;
  const latitude = Number(value.latitude);
  const longitude = Number(value.longitude);
  const accuracy = Number(value.accuracy);
  const timestamp = Number(value.timestamp);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return null;
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > MAX_ACCURACY_METERS) return null;
  if (!Number.isFinite(timestamp) || timestamp < now - MAX_AGE_MS || timestamp > now + MAX_FUTURE_MS) return null;
  return {
    latitude,
    longitude,
    accuracy,
    timestamp: Math.round(timestamp),
    background: value.background !== false,
  };
}

async function authenticatedUser(req, res) {
  const authorization = req.get('authorization') || '';
  if (!authorization.startsWith('Bearer ')) {
    json(res, 401, { error: 'authentication-required' });
    return null;
  }
  try {
    return await getAuth().verifyIdToken(authorization.slice(7), true);
  } catch {
    json(res, 401, { error: 'invalid-authentication' });
    return null;
  }
}

function verifyMembership(couple, uid) {
  const members = couple.exists && Array.isArray(couple.data()?.memberUids) ? couple.data().memberUids : [];
  return members.length === 2 && members.includes(uid) && couple.data()?.status !== 'disconnected';
}
function validConsentId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{32,64}$/.test(value);
}
function matchesConsent(consent, consentId) {
  return validConsentId(consentId) && consent?.enabled === true && consent.consentId === consentId;
}
function tokenMatches(token, tokenId) {
  return validConsentId(tokenId) && token?.tokenId === tokenId;
}
function tooSoon(lastMs, now, minimum) {
  return Number.isFinite(lastMs) && lastMs > 0 && now - lastMs < minimum;
}

exports.registerLocationUploadDevice = onRequest({
  ...functionLimits,
  region: REGION,
  timeoutSeconds: 15,
  memory: '256MiB',
}, async (req, res) => {
  if (!allowCors(req, res)) return;
  if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' });
  const decoded = await authenticatedUser(req, res);
  if (!decoded) return;

  const coupleId = typeof req.body?.coupleId === 'string' ? req.body.coupleId.trim() : '';
  if (!validId(coupleId)) return json(res, 400, { error: 'invalid-couple' });
  const consentId = req.body?.consentId;
  if (!validConsentId(consentId)) return json(res, 400, { error: 'invalid-consent' });
  const firestore = getFirestore();
  const root = 'couples/' + coupleId;
  const tokenRef = firestore.doc(root + '/locationUploadTokens/' + decoded.uid);
  const secret = crypto.randomBytes(32).toString('base64url');
  const tokenId = crypto.randomUUID();
  const expiresAtMs = Date.now() + TOKEN_TTL_MS;
  const result = await firestore.runTransaction(async (tx) => {
    const [couple, consent, previous] = await Promise.all([
      tx.get(firestore.doc(root)), tx.get(firestore.doc(root + '/locationConsent/' + decoded.uid)), tx.get(tokenRef),
    ]);
    if (!verifyMembership(couple, decoded.uid) || !matchesConsent(consent.data(), consentId)) return 403;
    if (tooSoon(previous.data()?.createdAt?.toMillis?.(), Date.now(), MIN_REGISTER_INTERVAL_MS)) return 429;
    tx.set(tokenRef, {
      ownerUid: decoded.uid, coupleId, consentId, tokenId,
      secretHash: hashSecret(secret), createdAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromMillis(expiresAtMs),
    });
    return 201;
  });
  if (result !== 201) return json(res, result, { error: result === 429 ? 'rate-limited' : 'location-consent-required' });
  return json(res, 201, { ownerUid: decoded.uid, coupleId, consentId, tokenId, secret, expiresAt: new Date(expiresAtMs).toISOString() });
});

exports.revokeLocationUploadDevice = onRequest({
  ...functionLimits,
  region: REGION,
  timeoutSeconds: 15,
  memory: '256MiB',
}, async (req, res) => {
  if (!allowCors(req, res)) return;
  if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' });
  const decoded = await authenticatedUser(req, res);
  if (!decoded) return;

  const coupleId = typeof req.body?.coupleId === 'string' ? req.body.coupleId.trim() : '';
  if (!validId(coupleId)) return json(res, 400, { error: 'invalid-couple' });

  const tokenId = req.body?.tokenId;
  if (!validConsentId(tokenId)) return json(res, 400, { error: 'invalid-token-generation' });
  const firestore = getFirestore();
  const tokenRef = firestore.doc('couples/' + coupleId + '/locationUploadTokens/' + decoded.uid);
  const revoked = await firestore.runTransaction(async (tx) => {
    const token = (await tx.get(tokenRef)).data();
    if (token?.ownerUid !== decoded.uid || !tokenMatches(token, tokenId)) return false;
    tx.delete(tokenRef);
    return true;
  });
  return json(res, 200, { revoked });
});

exports.uploadBackgroundLocation = onRequest({
  ...functionLimits,
  region: REGION,
  timeoutSeconds: 20,
  memory: '256MiB',
}, async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' });

  const coupleId = typeof req.body?.coupleId === 'string' ? req.body.coupleId.trim() : '';
  const ownerUid = typeof req.body?.ownerUid === 'string' ? req.body.ownerUid.trim() : '';
  const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
  const points = Array.isArray(req.body?.points) ? req.body.points : [];

  if (!validId(coupleId) || !validId(ownerUid) || secret.length < 32 || secret.length > 128) {
    return json(res, 400, { error: 'invalid-upload-credential' });
  }
  if (!points.length || points.length > MAX_BATCH) {
    return json(res, 400, { error: 'invalid-location-batch' });
  }

  const firestore = getFirestore();
  const root = 'couples/' + coupleId;
  const tokenRef = firestore.doc(root + '/locationUploadTokens/' + ownerUid);
  const normalized = points.map((point) => normalizePoint(point));
  if (normalized.some((point) => point == null)) return json(res, 400, { error: 'invalid-location-point' });

  // Admin SDK bypasses rules: check consent and token in the SAME transaction
  // as writes. A concurrent withdrawal or replacement forces revalidation.
  const status = await firestore.runTransaction(async (tx) => {
    const [tokenDoc, couple, consent] = await Promise.all([
      tx.get(tokenRef), tx.get(firestore.doc(root)), tx.get(firestore.doc(root + '/locationConsent/' + ownerUid)),
    ]);
    const token = tokenDoc.data();
    if (!verifyMembership(couple, ownerUid)
      || token?.ownerUid !== ownerUid || token?.coupleId !== coupleId
      || !matchesConsent(consent.data(), token?.consentId)
      || (token?.expiresAt?.toMillis?.() || 0) <= Date.now()
      || !safeEqualHex(hashSecret(secret), token?.secretHash || '')) return 401;
    if (tooSoon(token.lastUploadAt?.toMillis?.(), Date.now(), MIN_UPLOAD_INTERVAL_MS)) return 429;
    for (const point of normalized) {
      const id = String(point.timestamp);
      const sampleRef = firestore.doc(root + '/locationSamples/' + ownerUid + '-' + id);
      tx.set(sampleRef, {
        id, ownerUid, consentId: token.consentId,
        dayKey: dayKeyFromMs(point.timestamp),
        latitude: point.latitude, longitude: point.longitude, accuracy: point.accuracy,
        recordedAt: new Date(point.timestamp).toISOString(), background: point.background,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    }
    tx.update(tokenRef, { lastUploadAt: FieldValue.serverTimestamp() });
    return 200;
  });
  if (status !== 200) return json(res, status, { error: status === 429 ? 'rate-limited' : 'invalid-upload-credential' });
  return json(res, 200, { accepted: normalized.length, latestTimestamp: normalized[normalized.length - 1].timestamp });
});

exports.__test = {
  allowCors,
  hashSecret,
  safeEqualHex,
  dayKeyFromMs,
  normalizePoint,
  matchesConsent, tokenMatches, tooSoon,
  constants: { MAX_BATCH, MAX_AGE_MS, MAX_FUTURE_MS, MAX_ACCURACY_METERS },
};
