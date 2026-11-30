// End-to-end browser test (Playwright + Chromium) at iPhone size.
// Market data responses are TEST FIXTURES injected by request interception; the app itself
// only ever requests real data from api.twelvedata.com or your server.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { start } from '../../tools/serve.mjs';
import { makeBars, toTwelveData, fakeBrowser } from '../helpers.mjs';
import { runScan, handleRequest } from '../../worker/src/index.js';

const require = createRequire(import.meta.url);
let pw;
try { pw = require('playwright'); } catch { pw = require(require.resolve('playwright', { paths: [process.env.NODE_PATH || '/usr/lib/node_modules', '/usr/local/lib/node_modules'] })); }
const shots = process.env.SHOTS || 'tests/e2e/screenshots';
mkdirSync(shots, { recursive: true });

const PORT = 8765;
const server = start('web', PORT);
const now = Date.now();
const lastClosed = Math.floor(now / 60_000) * 60_000 - 60_000;
const bars = makeBars({ n: 4000, start: lastClosed - 3999 * 60_000, drift: (i) => 0.06 + Math.sin(i / 40) * 0.25, seed: 11 });
const fixture = toTwelveData(bars);
const results = [];
const step = async (name, fn) => { try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };

const browser = await pw.chromium.launch();
const ctx = await browser.newContext({ ...pw.devices['iPhone 13'], serviceWorkers: 'allow' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });

let dataMode = 'ok';
await ctx.route('https://api.twelvedata.com/**', (route) => {
  if (dataMode === 'fail') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 401, message: '**apikey** parameter is incorrect', status: 'error' }) });
  return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(fixture) });
});

// Server mode: route https://srv.test/* through the real worker code with an in-memory KV.
const kv = new Map();
const env = { STORE: { get: async (k, t) => (kv.has(k) ? (t === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => kv.set(k, v) }, TWELVEDATA_API_KEY: 'k', ACCESS_CODE: 'pin123' };
const workerFetch = async (url) => ({ ok: true, status: 200, json: async () => fixture, body: JSON.stringify(fixture) });
await ctx.route('https://srv.test/**', async (route) => {
  const r = route.request();
  try {
    const res = await handleRequest(new Request(r.url(), { method: r.method(), headers: r.headers(), body: r.method() === 'POST' ? r.postData() ?? undefined : undefined }), env, {}, { fetchImpl: workerFetch });
    await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
  } catch (e) { console.error('mock server error', e); await route.abort(); }
});

const url = `http://localhost:${PORT}/`;

await step('First launch shows "Not connected" and no price', async () => {
  await page.goto(url);
  await page.waitForSelector('#setup-card:not([hidden])');
  assert.equal(await page.textContent('#status-pill'), 'Not connected');
  assert.equal(await page.textContent('#price'), '--');
  await page.screenshot({ path: `${shots}/1-not-connected.png` });
});

await step('Manifest and service worker are valid for install', async () => {
  const m = await (await page.request.get(url + 'manifest.webmanifest')).json();
  assert.equal(m.display, 'standalone');
  assert.ok(m.icons.some((i) => i.sizes === '512x512'));
  await page.waitForFunction(() => navigator.serviceWorker.controller || navigator.serviceWorker.ready.then(() => true), null, { timeout: 10000 });
  const reg = await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()));
  assert.ok(reg);
});

await step('Direct mode: real-format data renders M1/M5/M15 cards, live price and source', async () => {
  await page.click('.tabbar button[data-goto=settings]');
  await page.click('label:has(input[value=direct])');
  await page.fill('input[name=apiKey]', 'test-key');
  await page.click('#settings-form button[type=submit]');
  await page.click('.tabbar button[data-goto=scanner]');
  await page.waitForSelector('.sig >> nth=2');
  assert.equal(await page.locator('.sig').count(), 3);
  assert.equal(await page.textContent('#price'), bars[bars.length - 1].c.toFixed(2));
  const line = await page.textContent('#data-line');
  assert.match(line, /Twelve Data · XAU\/USD/);
  assert.match(line, /Last candle \d\d:\d\d UTC/);
  assert.match(await page.textContent('#status-pill'), /Live|Market closed/);
  for (const tf of ['M1', 'M5', 'M15']) assert.ok(await page.locator(`.sig[aria-label="${tf} signal"] .call`).isVisible());
  await page.screenshot({ path: `${shots}/2-scanner-direct.png`, fullPage: true });
});

await step('Active signals show entry, SL, TP and R:R; WAIT shows reasons', async () => {
  const cards = await page.$$eval('.sig', (els) => els.map((e) => ({ call: e.querySelector('.call').textContent, levels: [...e.querySelectorAll('.lv b')].map((b) => b.textContent), reasons: e.querySelectorAll('.reasons li').length })));
  assert.equal(cards.length, 3);
  for (const c of cards) {
    if (c.call === 'WAIT') { assert.deepEqual(c.levels, ['--', '--', '--', '--']); assert.ok(c.reasons > 0); }
    else { assert.ok(c.levels.slice(0, 3).every((v) => /^\d+\.\d\d$/.test(v)), JSON.stringify(c)); assert.equal(c.levels[3], '1 : 2.0'); }
  }
});

await step('Data failure shows "Data unavailable" and keeps no fake price', async () => {
  dataMode = 'fail';
  await page.evaluate(() => localStorage.clear());
  await page.evaluate(() => localStorage.setItem('agt.settings', JSON.stringify({ mode: 'direct', apiKey: 'bad' })));
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#status-pill').textContent === 'Data unavailable');
  assert.equal(await page.textContent('#price'), '--');
  assert.match(await page.textContent('#data-warning'), /apikey/);
  assert.equal(await page.locator('.sig').count(), 0);
  await page.screenshot({ path: `${shots}/3-data-unavailable.png` });
  dataMode = 'ok';
});

await step('Server mode: wrong access code is rejected, correct one loads server scan', async () => {
  await runScan(env, { now: Date.now(), force: true, fetchImpl: workerFetch });
  await page.evaluate(() => localStorage.setItem('agt.settings', JSON.stringify({ mode: 'server', serverUrl: 'https://srv.test', accessCode: 'nope' })));
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#status-pill').textContent === 'Data unavailable');
  assert.match(await page.textContent('#data-warning'), /access code/);
  await page.evaluate(() => localStorage.setItem('agt.settings', JSON.stringify({ mode: 'server', serverUrl: 'https://srv.test', accessCode: 'pin123' })));
  await page.reload();
  await page.waitForSelector('.sig >> nth=2');
  assert.equal(await page.textContent('#price'), bars[bars.length - 1].c.toFixed(2));
});

await step('History & dashboard show saved signals with outcomes', async () => {
  const st = JSON.parse(kv.get('state'));
  // seed some resolved history server-side via a replayed backtest-free path
  st.history = [
    { id: 'M5-BUY-1', tf: 'M5', type: 'BUY', time: Date.now() - 3600e3, closeTime: Date.now() - 3300e3, entry: 2650.1, sl: 2646.0, tp: 2658.3, rr: 2, confidence: 78, outcome: 'TP', pnl: 7.9 },
    { id: 'M1-SELL-2', tf: 'M1', type: 'SELL', time: Date.now() - 1800e3, closeTime: Date.now() - 1740e3, entry: 2655.0, sl: 2657.0, tp: 2651.0, rr: 2, confidence: 70, outcome: 'SL', pnl: -2.3 },
    { id: 'M15-BUY-3', tf: 'M15', type: 'BUY', time: Date.now() - 900e3, closeTime: Date.now(), entry: 2652.0, sl: 2648.0, tp: 2660.0, rr: 2, confidence: 82, outcome: null, pnl: null },
    ...st.history];
  kv.set('state', JSON.stringify(st));
  await page.click('#refresh-btn');
  await page.click('.tabbar button[data-goto=history]');
  await page.waitForSelector('#history-list li >> nth=2');
  const dash = await page.textContent('#dash');
  assert.match(dash, /Hit TP/);
  assert.match(await page.textContent('#history-list'), /Entry 2650\.10 · SL 2646\.00 · TP 2658\.30/);
  await page.selectOption('#hist-filter', 'M5');
  assert.ok((await page.$$eval('#history-list li', (l) => l.map((x) => x.textContent))).every((t) => /M5/.test(t)));
  await page.selectOption('#hist-filter', 'all');
  await page.screenshot({ path: `${shots}/4-history.png`, fullPage: true });
});

await step('Backtest runs on server candles and gives an honest verdict', async () => {
  await page.click('.tabbar button[data-goto=backtest]');
  await page.click('#bt-run');
  await page.waitForSelector('.verdict', { timeout: 20000 });
  assert.equal(await page.locator('table.bt tbody tr').count(), 4);
  assert.doesNotMatch(await page.textContent('.verdict'), /guaranteed profit/i);
  await page.screenshot({ path: `${shots}/5-backtest.png`, fullPage: true });
});

await step('Settings: iPhone Safari (not installed) shows Add to Home Screen hint', async () => {
  await page.click('.tabbar button[data-goto=settings]');
  assert.ok(await page.locator('#ios-hint').isVisible());
  await page.screenshot({ path: `${shots}/6-settings.png`, fullPage: true });
});

await step('Server push registration works end to end (Chromium push service mocked)', async () => {
  // Headless Chromium cannot reach a real push service, so verify the server side of subscribe + test push.
  const b = fakeBrowser();
  const sub = await handleRequest(new Request('https://srv.test/api/subscribe', { method: 'POST', headers: { 'X-Access-Code': 'pin123' }, body: JSON.stringify({ subscription: b.subscription }) }), env);
  assert.equal(sub.status, 200);
  const sent = [];
  const r = await handleRequest(new Request('https://srv.test/api/test-push', { method: 'POST', headers: { 'X-Access-Code': 'pin123' } }), env, {}, { fetchImpl: async (u, init) => { sent.push(init); return { ok: true, status: 201 }; } });
  assert.equal((await r.json()).sent, 1);
  assert.match(JSON.parse(b.decrypt(sent[0].body)).title, /test/);
});

await step('No JavaScript errors and no horizontal scroll at phone width', async () => {
  for (const v of ['scanner', 'history', 'backtest', 'settings']) {
    await page.click(`.tabbar button[data-goto=${v}]`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, v);
  }
  assert.deepEqual(errors, []);
});

await browser.close();
server.close();
for (const r of results) console.log(r.join('  '));
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} e2e checks passed`);
process.exit(failed ? 1 : 0);
