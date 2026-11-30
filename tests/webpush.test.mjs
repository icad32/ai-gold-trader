import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fakeBrowser } from './helpers.mjs';
import { encryptPayload, generateVapidKeys, vapidAuthHeader, sendPush, b64u } from '../worker/src/webpush.js';

test('Payload encryption (RFC 8291) decrypts with an independent implementation', async () => {
  const b = fakeBrowser();
  const payload = { title: 'BUY XAUUSD · M5', body: 'Entry 2650.10 | SL 2645.00 | TP 2660.30' };
  const body = await encryptPayload(b.subscription, payload);
  assert.deepEqual(JSON.parse(b.decrypt(body)), payload);
});

test('VAPID JWT (RFC 8292) has the right audience and a valid ES256 signature', async () => {
  const v = await generateVapidKeys();
  const h = await vapidAuthHeader('https://web.push.apple.com/abc', v, 'mailto:test@example.com');
  const m = h.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  assert.ok(m, h);
  const claims = JSON.parse(Buffer.from(b64u.decode(m[2])).toString());
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'mailto:test@example.com');
  assert.ok(claims.exp > Date.now() / 1000);
  assert.equal(m[4], v.publicKey);
  const pub = await crypto.subtle.importKey('raw', b64u.decode(v.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64u.decode(m[3]), new TextEncoder().encode(`${m[1]}.${m[2]}`));
  assert.ok(ok);
});

test('sendPush posts encrypted body with required headers and flags gone subscriptions', async () => {
  const b = fakeBrowser();
  const v = await generateVapidKeys();
  let seen;
  const r = await sendPush(b.subscription, { title: 't' }, v, 'mailto:a@b.c', async (url, init) => { seen = { url, init }; return { ok: false, status: 410 }; });
  assert.equal(seen.url, b.subscription.endpoint);
  assert.equal(seen.init.headers['Content-Encoding'], 'aes128gcm');
  assert.match(seen.init.headers.Authorization, /^vapid t=/);
  assert.equal(JSON.parse(b.decrypt(seen.init.body)).title, 't');
  assert.equal(r.gone, true);
});
