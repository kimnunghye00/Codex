const test = require('node:test');
const assert = require('node:assert/strict');
const { __test } = require('./index.js');

test('location samples reject stale, future, inaccurate and invalid coordinates', () => {
  const now = Date.parse('2026-09-27T09:00:00.000Z');
  const good = { latitude: 37.5665, longitude: 126.978, accuracy: 18, timestamp: now - 60_000 };
  assert.equal(__test.normalizePoint(good, now)?.timestamp, now - 60_000);
  assert.equal(__test.normalizePoint({ ...good, latitude: 91 }, now), null);
  assert.equal(__test.normalizePoint({ ...good, accuracy: 301 }, now), null);
  assert.equal(__test.normalizePoint({ ...good, timestamp: now - __test.constants.MAX_AGE_MS - 1 }, now), null);
  assert.equal(__test.normalizePoint({ ...good, timestamp: now + __test.constants.MAX_FUTURE_MS + 1 }, now), null);
});

test('device secret comparison is hash based and constant-length checked', () => {
  const a = __test.hashSecret('a-secret-that-is-long-enough');
  const b = __test.hashSecret('a-secret-that-is-long-enough');
  const c = __test.hashSecret('different-secret');
  assert.equal(__test.safeEqualHex(a, b), true);
  assert.equal(__test.safeEqualHex(a, c), false);
  assert.equal(__test.safeEqualHex(a, ''), false);
});

test('day key uses Korea time instead of UTC boundary', () => {
  const utc = Date.parse('2026-09-27T15:30:00.000Z');
  assert.equal(__test.dayKeyFromMs(utc), '2026-09-28');
});

test('consent and token generations are fail closed; stale revoke cannot match replacement', () => {
  const first = 'a'.repeat(36), second = 'b'.repeat(36);
  assert.equal(__test.matchesConsent(undefined, first), false);
  assert.equal(__test.matchesConsent({enabled:false, consentId:first}, first), false);
  assert.equal(__test.matchesConsent({enabled:true, consentId:first}, second), false);
  assert.equal(__test.matchesConsent({enabled:true, consentId:first}, first), true);
  assert.equal(__test.tokenMatches({tokenId:second}, first), false);
  assert.equal(__test.tokenMatches({tokenId:second}, second), true);
  assert.equal(__test.tooSoon(10000, 10400, 1500), true);
  assert.equal(__test.tooSoon(10000, 11500, 1500), false);
});

test('CORS handler permits only approved origins and denies untrusted preflight and POST', () => {
  for (const method of ['OPTIONS', 'POST']) {
    for (const origin of ['https://localhost', 'http://localhost', 'https://untrusted.example']) {
      const headers = {};
      const response = { statusCode: 0, body: undefined, status(n) { this.statusCode = n; return this; }, set(k,v) { headers[k] = v; return this; }, json(v) { this.body = v; return this; }, send(v) { this.body = v; return this; } };
      const allowed = __test.allowCors({ method, get: name => name.toLowerCase() === 'origin' ? origin : '' }, response);
      if (origin === 'https://untrusted.example') {
        assert.equal(allowed, false);
        assert.equal(response.statusCode, 403);
        assert.equal(response.body.error, 'origin-not-allowed');
        assert.equal(headers['Access-Control-Allow-Origin'], undefined);
      } else {
        assert.equal(headers['Access-Control-Allow-Origin'], origin);
        assert.equal(allowed, method !== 'OPTIONS');
        if (method === 'OPTIONS') assert.equal(response.statusCode, 204);
      }
    }
  }
});
