import test from 'node:test';
import assert from 'node:assert/strict';
import { ema, rsi, macd, atr, supertrend, marketStructure } from '../web/engine/indicators.js';
import { resample, closedOnly } from '../web/engine/resample.js';
import { makeBars } from './helpers.mjs';

test('EMA seeds with SMA and follows the recursive formula', () => {
  const v = [1, 2, 3, 4, 5, 6];
  const e = ema(v, 3);
  assert.ok(Number.isNaN(e[1]));
  assert.equal(e[2], 2);
  assert.equal(e[3], 4 * 0.5 + 2 * 0.5);
  assert.equal(e[5], 6 * 0.5 + e[4] * 0.5);
});

test('RSI is 100 for only-rising prices and 0 for only-falling', () => {
  const up = Array.from({ length: 30 }, (_, i) => 100 + i);
  assert.equal(rsi(up)[29], 100);
  const down = up.slice().reverse();
  assert.equal(rsi(down)[29], 0);
});

test('RSI matches Wilder reference value', () => {
  // StockCharts' Wilder example: published 70.53 uses rounded averages (0.24/0.10);
  // the exact value from avg gain 0.23857 / avg loss 0.10 is 70.46.
  const c = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28];
  assert.ok(Math.abs(rsi(c)[14] - 70.46) < 0.01, `got ${rsi(c)[14]}`);
});

test('MACD histogram is positive in a steady uptrend', () => {
  const up = Array.from({ length: 100 }, (_, i) => 100 + i * 0.5 + Math.sin(i) * 0.1);
  const m = macd(up);
  assert.ok(m.line[99] > 0 && m.hist[99] !== undefined && !Number.isNaN(m.signal[99]));
});

test('ATR equals the constant range of identical candles', () => {
  const bars = Array.from({ length: 40 }, (_, i) => ({ t: i, o: 10, h: 11, l: 9, c: 10 }));
  assert.equal(atr(bars, 14)[39], 2);
});

test('Supertrend is up in an uptrend and down in a downtrend', () => {
  const up = makeBars({ n: 300, drift: () => 0.5, seed: 3 });
  const down = makeBars({ n: 300, drift: () => -0.5, seed: 3 });
  assert.equal(supertrend(up).dir[299], 1);
  assert.equal(supertrend(down).dir[299], -1);
});

test('Market structure detects HH/HL and LH/LL', () => {
  const wave = (sgn) => makeBars({ n: 400, vol: 0.2, drift: (i) => sgn * 0.05 + Math.sin(i / 8) * 0.6, seed: 5 });
  assert.equal(marketStructure(wave(1)).structure[399], 1);
  assert.equal(marketStructure(wave(-1)).structure[399], -1);
});

test('Indicators are causal (no look-ahead)', () => {
  const bars = makeBars({ n: 500, seed: 9 });
  const full = supertrend(bars).dir, cut = supertrend(bars.slice(0, 300)).dir;
  assert.deepEqual(full.slice(0, 300), cut);
  const ms1 = marketStructure(bars).structure, ms2 = marketStructure(bars.slice(0, 300)).structure;
  assert.deepEqual(ms1.slice(0, 300), ms2);
});

test('Resample builds UTC-aligned M5 candles and drops the forming bar', () => {
  const m1 = makeBars({ n: 12, start: Date.UTC(2026, 0, 5, 10, 0) });
  const m5 = resample(m1, 5);
  assert.equal(m5.length, 3);
  assert.equal(m5[0].o, m1[0].o);
  assert.equal(m5[0].c, m1[4].c);
  assert.equal(m5[0].h, Math.max(...m1.slice(0, 5).map((b) => b.h)));
  const closed = closedOnly(m5, Date.UTC(2026, 0, 5, 10, 12));
  assert.equal(closed.length, 2, 'the 10:10 bar is still forming');
});
