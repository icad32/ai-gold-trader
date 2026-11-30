import test from 'node:test';
import assert from 'node:assert/strict';
import { scan, buildContexts, evaluate, replay, DEFAULTS } from '../web/engine/signals.js';
import { backtest, verdict } from '../web/engine/backtest.js';
import { makeBars } from './helpers.mjs';

const trendUp = makeBars({ n: 4000, drift: (i) => 0.06 + Math.sin(i / 40) * 0.25, seed: 11 });
const trendDown = makeBars({ n: 4000, drift: (i) => -0.06 + Math.sin(i / 40) * 0.25, seed: 11 });

function allSignals(bars) {
  const ctxs = buildContexts(bars, Infinity);
  const out = [];
  for (const tf of ['M1', 'M5', 'M15']) {
    for (let i = 1; i < ctxs[tf].bars.length; i++) {
      const s = evaluate(ctxs, tf, i);
      if (s.type !== 'WAIT') out.push(s);
    }
  }
  return out;
}

test('Uptrend produces BUY signals only, downtrend SELL only', () => {
  const up = allSignals(trendUp), down = allSignals(trendDown);
  assert.ok(up.length > 5, 'expected BUY signals');
  assert.ok(down.length > 5, 'expected SELL signals');
  assert.ok(up.filter((s) => s.type === 'SELL').length < up.length * 0.1);
  assert.ok(down.filter((s) => s.type === 'BUY').length < down.length * 0.1);
});

test('Every signal has consistent entry / SL / TP / R:R and confidence', () => {
  for (const s of [...allSignals(trendUp), ...allSignals(trendDown)]) {
    const D = s.type === 'BUY' ? 1 : -1;
    assert.ok((s.entry - s.sl) * D > 0, 'SL on the losing side');
    assert.ok((s.tp - s.entry) * D > 0, 'TP on the winning side');
    assert.ok(Math.abs(Math.abs(s.tp - s.entry) / Math.abs(s.entry - s.sl) - DEFAULTS.rewardRisk) < 1e-9);
    assert.ok(Math.abs(s.entry - s.sl) >= DEFAULTS.spread * 3 - 1e-9);
    assert.ok(s.confidence >= DEFAULTS.minConfidence && s.confidence <= 100);
    assert.ok(s.reasons.length > 0 && s.id.startsWith(s.tf + '-' + s.type));
  }
});

test('A signal at bar i does not change when future candles are added (no look-ahead)', () => {
  const ctxFull = buildContexts(trendUp, Infinity);
  const cutT = trendUp[2999].t + 60_000;
  const ctxCut = buildContexts(trendUp.slice(0, 3000), cutT);
  for (const tf of ['M1', 'M5', 'M15']) {
    const n = ctxCut[tf].bars.length;
    for (let i = n - 200; i < n; i++) {
      const a = evaluate(ctxCut, tf, i), b = evaluate(ctxFull, tf, i);
      assert.equal(a.type, b.type, `${tf} bar ${i}`);
      assert.equal(a.confidence, b.confidence);
    }
  }
});

test('Scan returns M1, M5, M15 with BUY/SELL/WAIT and uses only closed candles', () => {
  const bars = trendUp.slice(0, 3000);
  const formingNow = bars[bars.length - 1].t + 30_000; // last M1 bar still forming
  const r = scan(bars, formingNow);
  assert.deepEqual(Object.keys(r.tfs), ['M1', 'M5', 'M15']);
  for (const s of Object.values(r.tfs)) assert.ok(['BUY', 'SELL', 'WAIT'].includes(s.type));
  assert.equal(r.lastBarTime, bars[bars.length - 2].t, 'forming candle excluded');
  assert.equal(r.lastClose, bars[bars.length - 2].c);
});

test('WAIT explains why', () => {
  const flat = makeBars({ n: 3000, seed: 21, vol: 0.5 });
  const r = scan(flat, flat[2999].t + 60_000);
  for (const s of Object.values(r.tfs)) if (s.type === 'WAIT') assert.ok(s.reasons.length > 0);
});

test('Replay never has two open signals at once and resolves by SL/TP/expiry', () => {
  const ctxs = buildContexts(trendUp, Infinity);
  const { trades } = replay(ctxs, 'M1', 200, ctxs.M1.bars.length - 1);
  assert.ok(trades.length > 0);
  for (let k = 1; k < trades.length; k++) assert.ok(trades[k].index >= trades[k - 1].index);
  for (const t of trades) {
    assert.ok(['TP', 'SL', 'EXPIRED'].includes(t.outcome));
    if (t.outcome === 'TP') assert.ok(Math.abs(t.pnl - (t.risk * DEFAULTS.rewardRisk - DEFAULTS.spread)) < 1e-9);
    if (t.outcome === 'SL') assert.ok(Math.abs(t.pnl - (-t.risk - DEFAULTS.spread)) < 1e-9);
  }
});

test('On a pure random walk the backtest shows no edge (loses about the spread)', () => {
  let trades = 0, net = 0;
  for (let s = 1; s <= 8; s++) {
    const bt = backtest(makeBars({ n: 4000, seed: s * 7919 }));
    trades += bt.total.trades; net += bt.total.netUsdPerOz;
  }
  assert.ok(trades > 200);
  assert.ok(net / trades < 0, `random data must not look profitable, got ${net / trades}`);
});

test('Verdict never claims profitability on thin evidence', () => {
  assert.equal(verdict({ trades: 20, profitFactor: 5 }).level, 'insufficient');
  assert.equal(verdict({ trades: 99, profitFactor: 3 }).level, 'insufficient');
  assert.equal(verdict({ trades: 150, profitFactor: 0.8 }).level, 'negative');
  assert.equal(verdict({ trades: 150, profitFactor: 1.1 }).level, 'weak');
  assert.equal(verdict({ trades: 150, profitFactor: 1.5 }).level, 'positive');
  assert.match(verdict({ trades: 150, profitFactor: 1.5 }).text, /do not guarantee/);
});
