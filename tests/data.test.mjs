import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTwelveData, fetchM1, marketSession, freshness, twelveDataUrl } from '../web/engine/data.js';
import { resolveOutcomes, mergeHistory, newSignals, notificationFor, toHistoryItem } from '../web/engine/history.js';

// Real response captured from api.twelvedata.com (demo key, EUR/USD) — same format as XAU/USD.
const REAL = { meta: { symbol: 'EUR/USD', interval: '1min' }, values: [
  { datetime: '2026-11-30 16:33:00', open: '1.08738', high: '1.08743', low: '1.0873', close: '1.08742' },
  { datetime: '2026-11-30 16:32:00', open: '1.08731', high: '1.08741', low: '1.08731', close: '1.0874' }], status: 'ok' };

test('Parses the provider format, sorted oldest first, UTC times', () => {
  const b = parseTwelveData(REAL);
  assert.equal(b.length, 2);
  assert.equal(b[0].t, Date.UTC(2026, 10, 30, 16, 32));
  assert.equal(b[1].c, 1.08742);
});

test('Provider errors throw instead of returning prices', () => {
  assert.throws(() => parseTwelveData({ code: 401, message: 'Invalid API key', status: 'error' }), /Invalid API key/);
  assert.throws(() => parseTwelveData({ status: 'ok', values: [] }), /no candles/);
  assert.throws(() => parseTwelveData(null));
});

test('fetchM1 requires a key and reports network failures', async () => {
  await assert.rejects(fetchM1(''), /No Twelve Data API key/);
  await assert.rejects(fetchM1('k', { fetchImpl: async () => { throw new Error('offline'); } }), /Network error/);
  await assert.rejects(fetchM1('k', { fetchImpl: async () => ({ status: 502, json: async () => { throw new Error('html'); } }) }), /HTTP 502/);
  const ok = await fetchM1('k', { fetchImpl: async (url) => { assert.match(url, /symbol=XAU%2FUSD/); assert.match(url, /interval=1min/); return { json: async () => REAL }; } });
  assert.equal(ok.length, 2);
});

test('Request URL asks for XAU/USD 1-minute candles in UTC', () => {
  const u = new URL(twelveDataUrl('KEY'));
  assert.equal(u.searchParams.get('symbol'), 'XAU/USD');
  assert.equal(u.searchParams.get('timezone'), 'UTC');
});

test('Market session: weekend and daily break are closed', () => {
  assert.equal(marketSession(Date.parse('2026-11-28T15:00:00Z')).open, false); // Saturday
  assert.equal(marketSession(Date.parse('2026-11-29T20:00:00Z')).open, false); // Sun 15:00 NY
  assert.equal(marketSession(Date.parse('2026-11-29T23:30:00Z')).open, true);  // Sun 18:30 NY
  assert.equal(marketSession(Date.parse('2026-12-01T22:30:00Z')).open, false); // Tue 17:30 NY break
  assert.equal(marketSession(Date.parse('2026-12-01T15:00:00Z')).open, true);
  assert.equal(marketSession(Date.parse('2026-12-04T22:30:00Z')).open, false); // Fri after close
});

test('Freshness: live, delayed, closed', () => {
  const now = Date.parse('2026-12-01T15:00:00Z');
  assert.equal(freshness(now - 120_000, now).state, 'LIVE');
  assert.equal(freshness(now - 15 * 60_000, now).state, 'DELAYED');
  assert.equal(freshness(now - 120_000, Date.parse('2026-11-28T15:00:00Z')).state, 'CLOSED');
});

const sig = (over = {}) => ({ id: 'M5-BUY-1', tf: 'M5', type: 'BUY', time: 0, closeTime: 300_000, entry: 100, sl: 99, tp: 102, rr: 2, confidence: 80, status: 'ACTIVE', barsAgo: 0, reasons: ['x'], ...over });
const bar = (i, l, h, c = (l + h) / 2) => ({ t: 300_000 + i * 60_000, o: c, h, l, c });

test('History outcome: TP, SL (SL wins ties), still open', () => {
  const h = [toHistoryItem(sig())];
  assert.equal(resolveOutcomes(h, [bar(0, 99.5, 100.5), bar(1, 100, 102.1)])[0].outcome, 'TP');
  assert.equal(resolveOutcomes(h, [bar(0, 98.9, 100.5)])[0].outcome, 'SL');
  assert.equal(resolveOutcomes(h, [bar(0, 98.9, 102.5)])[0].outcome, 'SL');
  assert.equal(resolveOutcomes(h, [bar(0, 99.5, 100.5)])[0].outcome, null);
  const tp = resolveOutcomes(h, [bar(0, 100, 102.1)])[0];
  assert.ok(Math.abs(tp.pnl - (2 - 0.3)) < 1e-9);
});

test('History dedupes by id; notifications only for new, fresh, active signals', () => {
  const h1 = mergeHistory([], [toHistoryItem(sig())]);
  assert.equal(mergeHistory(h1, [toHistoryItem(sig())]).length, 1);
  const r = { tfs: { M1: sig({ id: 'a', tf: 'M1' }), M5: sig({ id: 'b', barsAgo: 9 }), M15: { type: 'WAIT', status: 'NONE' } } };
  assert.deepEqual(newSignals(r, []).map((s) => s.id), ['a']);
  assert.deepEqual(newSignals(r, ['a']), []);
  const n = notificationFor(sig());
  assert.match(n.body, /Entry 100\.00 \| SL 99\.00 \| TP 102\.00/);
  assert.equal(n.tag, 'M5-BUY-1');
});
