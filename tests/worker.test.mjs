import test from 'node:test';
import assert from 'node:assert/strict';
import { runScan, handleRequest, config } from '../worker/src/index.js';
import { makeBars, toTwelveData, fakeBrowser } from './helpers.mjs';

function memKV() {
  const m = new Map(); let writes = 0;
  return { m, get writes() { return writes; },
    async get(k, type) { const v = m.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { writes++; m.set(k, v); } };
}

// Tuesday 15:00 UTC: market open. Candles end right before "now".
const NOW = Date.parse('2026-12-01T15:00:00Z');
const bars = makeBars({ n: 3000, start: NOW - 3000 * 60_000, drift: (i) => 0.06 + Math.sin(i / 40) * 0.25, seed: 11 });

// Find a point in the data where a fresh signal is active, so the test is deterministic.
import { scan } from '../web/engine/signals.js';
let cutAt = -1;
for (let k = 2999; k > 2000; k--) {
  const r = scan(bars.slice(0, k), bars[k - 1].t + 60_000);
  if (Object.values(r.tfs).some((s) => s.status === 'ACTIVE' && s.barsAgo === 0)) { cutAt = k; break; }
}
const sample = bars.slice(0, cutAt);
const sampleNow = sample[sample.length - 1].t + 60_000 + 5_000;

function mockFetch(pushLog, { dataFails = false, pushStatus = 201 } = {}) {
  return async (url, init) => {
    if (String(url).startsWith('https://api.twelvedata.com/')) {
      if (dataFails) return { status: 200, json: async () => ({ code: 429, message: 'API credits exhausted', status: 'error' }) };
      return { status: 200, json: async () => toTwelveData(sample) };
    }
    pushLog.push({ url, init });
    return { ok: pushStatus < 300, status: pushStatus };
  };
}

const envWith = (extra = {}) => ({ STORE: memKV(), TWELVEDATA_API_KEY: 'k', ...extra });
const req = (path, init = {}) => new Request('https://w.example' + path, init);

test('Fixture has a fresh signal to notify', () => assert.ok(cutAt > 0));

test('Scan sends one push per new signal and never duplicates it', async () => {
  const env = envWith();
  const b = fakeBrowser();
  await handleRequest(req('/api/subscribe', { method: 'POST', body: JSON.stringify({ subscription: b.subscription }) }), env);
  const log = [];
  const r1 = await runScan(env, { now: sampleNow, fetchImpl: mockFetch(log) });
  assert.ok(r1.newSignals.length >= 1);
  assert.equal(log.length, r1.newSignals.length);
  const msg = JSON.parse(b.decrypt(log[0].init.body));
  assert.match(msg.title, /^(BUY|SELL) XAUUSD · M(1|5|15)/);
  assert.match(msg.body, /^Entry \d+\.\d\d \| SL \d+\.\d\d \| TP \d+\.\d\d \| R:R 1:2$/);
  const r2 = await runScan(env, { now: sampleNow + 1000, fetchImpl: mockFetch(log) });
  assert.deepEqual(r2.newSignals, []);
  assert.equal(log.length, r1.newSignals.length, 'no duplicate notification');
  const state = await (await handleRequest(req('/api/state'), env)).json();
  assert.equal(state.data.status, 'OK');
  assert.equal(state.history.length, r1.newSignals.length);
  assert.equal(state.notified, undefined, 'internal dedupe list not exposed');
  assert.equal(state.scan.lastClose, sample[sample.length - 1].c, 'price is the real last close');
});

test('Data failure marks data UNAVAILABLE and keeps the last real scan; no invented prices', async () => {
  const env = envWith();
  await runScan(env, { now: sampleNow, fetchImpl: mockFetch([]) });
  const before = JSON.parse(env.STORE.m.get('state'));
  const r = await runScan(env, { now: sampleNow + 120_000, fetchImpl: mockFetch([], { dataFails: true }) });
  assert.match(r.error, /credits exhausted/);
  const after = JSON.parse(env.STORE.m.get('state'));
  assert.equal(after.data.status, 'UNAVAILABLE');
  assert.equal(after.scan.lastClose, before.scan.lastClose);
  assert.equal(after.data.lastSuccess, before.data.lastSuccess);
});

test('No scan and no API credit used while the market is closed', async () => {
  const env = envWith(); const log = [];
  let called = false;
  const r = await runScan(env, { now: Date.parse('2026-11-28T12:00:00Z'), fetchImpl: async () => { called = true; } });
  assert.equal(r.skipped, 'Weekend');
  assert.equal(called, false);
  assert.equal(env.STORE.writes, 0);
});

test('Missing API key is reported as unavailable data', async () => {
  const env = envWith({ TWELVEDATA_API_KEY: '' });
  const r = await runScan(env, { now: sampleNow, fetchImpl: mockFetch([]) });
  assert.match(r.error, /No Twelve Data API key/);
});

test('Expired subscriptions (410) are removed', async () => {
  const env = envWith();
  await handleRequest(req('/api/subscribe', { method: 'POST', body: JSON.stringify({ subscription: fakeBrowser().subscription }) }), env);
  const log = [];
  const res = await handleRequest(req('/api/test-push', { method: 'POST' }), env, {}, { fetchImpl: mockFetch(log, { pushStatus: 410 }) });
  assert.deepEqual(await res.json(), { sent: 0, failed: 1, removed: 1 });
  assert.deepEqual(JSON.parse(env.STORE.m.get('subs')), []);
});

test('Access code protects private endpoints; health and VAPID key stay public', async () => {
  const env = envWith({ ACCESS_CODE: 's3cret' });
  assert.equal((await handleRequest(req('/api/state'), env)).status, 401);
  assert.equal((await handleRequest(req('/api/state', { headers: { 'X-Access-Code': 'wrong' } }), env)).status, 401);
  assert.equal((await handleRequest(req('/api/state', { headers: { 'X-Access-Code': 's3cret' } }), env)).status, 200);
  assert.equal((await handleRequest(req('/api/health'), env)).status, 200);
  const v = await (await handleRequest(req('/api/vapid'), env)).json();
  assert.equal(typeof v.publicKey, 'string');
  const v2 = await (await handleRequest(req('/api/vapid'), env)).json();
  assert.equal(v.publicKey, v2.publicKey, 'VAPID key is generated once and reused');
});

test('Rejects invalid subscriptions; CORS headers present; health says signal-only', async () => {
  const env = envWith({ ALLOWED_ORIGIN: 'https://icad32.github.io' });
  const bad = await handleRequest(req('/api/subscribe', { method: 'POST', body: JSON.stringify({ subscription: { endpoint: 'http://insecure' } }) }), env);
  assert.equal(bad.status, 400);
  const h = await handleRequest(req('/api/health'), env);
  assert.equal(h.headers.get('Access-Control-Allow-Origin'), 'https://icad32.github.io');
  assert.equal((await h.json()).mode, 'signal-only');
  assert.equal((await handleRequest(req('/api/state', { method: 'OPTIONS' }), env)).status, 204);
});

test('Config reads env overrides with safe defaults', () => {
  assert.equal(config({}).minConfidence, 65);
  assert.equal(config({ MIN_CONFIDENCE: '75', SPREAD: '0.25', REWARD_RISK: 'x' }).minConfidence, 75);
  assert.equal(config({ SPREAD: '0.25' }).spread, 0.25);
  assert.equal(config({ REWARD_RISK: 'x' }).rewardRisk, 2);
});

test('Source code has no order-execution or broker-login code', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const files = ['web/app.js', 'web/sw.js', 'worker/src/index.js', ...readdirSync('web/engine').map((f) => 'web/engine/' + f)];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /order_send|OrderSend|placeOrder|mt5\.login|metaapi|oanda.*\/orders/i, f);
  }
});
