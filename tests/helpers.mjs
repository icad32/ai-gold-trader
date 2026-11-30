import crypto from 'node:crypto';
import ece from 'http_ece';
import { b64u } from '../worker/src/webpush.js';

// TEST-ONLY synthetic candles. Never used by the app at runtime.
export function makeBars({ n = 3000, start = Date.UTC(2026, 10, 24, 0, 0), price = 2650, drift = () => 0, vol = 0.8, seed = 1 } = {}) {
  let s = seed;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const bars = [];
  let p = price;
  for (let i = 0; i < n; i++) {
    const o = p;
    p += (rnd() - 0.5) * 2 * vol + drift(i);
    const c = p;
    bars.push({ t: start + i * 60_000, o, h: Math.max(o, c) + rnd() * vol * 0.6, l: Math.min(o, c) - rnd() * vol * 0.6, c });
  }
  return bars;
}

// Convert bars to a Twelve Data style response (format verified against the live API).
export function toTwelveData(bars) {
  const fmt = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
  return {
    meta: { symbol: 'XAU/USD', interval: '1min', currency_base: 'Gold Spot', currency_quote: 'US Dollar', type: 'Physical Currency' },
    values: bars.map((b) => ({ datetime: fmt(b.t), open: String(b.o), high: String(b.h), low: String(b.l), close: String(b.c) })),
    status: 'ok',
  };
}

// Simulate a browser PushSubscription with a real P-256 key pair.
export function fakeBrowser() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh, auth,
    subscription: { endpoint: 'https://push.example.test/send/abc', keys: { p256dh: b64u.encode(ecdh.getPublicKey()), auth: b64u.encode(auth) } },
    decrypt: (body) => ece.decrypt(Buffer.from(body), { version: 'aes128gcm', privateKey: ecdh, authSecret: auth }).toString(),
  };
}

