// AI Gold Trader signal engine (rule-based, deterministic, shared by app, worker and backtests).
// Signals are evaluated on CLOSED candles only. Nothing here places trades.
import { ema, rsi, macd, atr, supertrend, marketStructure } from './indicators.js';
import { resample, closedOnly, TF_MINUTES } from './resample.js';

export const SCAN_TFS = ['M1', 'M5', 'M15'];
export const HIGHER = { M1: ['M5', 'M15'], M5: ['M15', 'H1'], M15: ['H1'], H1: [] };

export const DEFAULTS = {
  minConfidence: 65,   // % score needed to raise BUY/SELL
  rewardRisk: 2,       // TP distance = rewardRisk x SL distance
  spread: 0.30,        // USD/oz round trip, used for minimum stop and backtest costs
  maxHoldBars: 30,     // a signal expires after this many bars on its timeframe
  lookbackBars: 40,    // live scan replays this many recent bars to track the active signal
};

const sign = (x) => (Number.isNaN(x) || x === 0 ? 0 : x > 0 ? 1 : -1);

export function computeTF(bars) {
  const c = bars.map((b) => b.c);
  return {
    bars,
    ema20: ema(c, 20), ema50: ema(c, 50), ema200: ema(c, 200),
    rsi: rsi(c, 14), macd: macd(c), atr: atr(bars, 14),
    st: supertrend(bars, 10, 3), ms: marketStructure(bars, 3),
  };
}

export function buildContexts(m1, now) {
  const ctxs = {};
  for (const tf of ['M1', 'M5', 'M15', 'H1']) ctxs[tf] = computeTF(closedOnly(resample(m1, TF_MINUTES[tf]), now));
  return ctxs;
}

// Trend votes at bar i: EMA20/50 stack, Supertrend, market structure, price vs EMA200.
export function biasAt(ctx, i) {
  if (i < 0) return { dir: 0, votes: 0, parts: {} };
  const b = ctx.bars[i];
  const e20 = ctx.ema20[i], e50 = ctx.ema50[i], e200 = ctx.ema200[i];
  const ema = sign(e20 - e50) === sign(b.c - e50) ? sign(e20 - e50) : 0;
  const st = sign(ctx.st.dir[i]);
  const struct = ctx.ms.structure[i];
  const long = sign(b.c - e200);
  const votes = ema + st + struct + long;
  return { dir: Math.abs(votes) >= 2 ? sign(votes) : 0, votes, parts: { ema, st, struct, long } };
}

// Index of the last bar of ctx that had closed by time t (ms).
export function indexAt(ctx, t) {
  let lo = 0, hi = ctx.bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ctx.bars[mid].end <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

// Evaluate one closed bar. Returns BUY / SELL / WAIT with full reasoning.
export function evaluate(ctxs, tf, i, cfg = DEFAULTS) {
  const ctx = ctxs[tf];
  const b = ctx.bars[i];
  const r = ctx.rsi[i], h = ctx.macd.hist[i], hPrev = ctx.macd.hist[i - 1], a = ctx.atr[i];
  const bias = biasAt(ctx, i);
  const base = {
    tf, time: b.t, closeTime: b.end, price: b.c, type: 'WAIT', confidence: 0, reasons: [],
    trend: bias.votes >= 3 ? 'Strong bullish' : bias.votes >= 2 ? 'Bullish' : bias.votes <= -3 ? 'Strong bearish' : bias.votes <= -2 ? 'Bearish' : 'Ranging',
    indicators: {
      ema20: ctx.ema20[i], ema50: ctx.ema50[i], ema200: ctx.ema200[i], rsi: r,
      macdHist: h, supertrend: ctx.st.dir[i], structure: ctx.ms.structure[i], atr: a,
      emaVote: bias.parts.ema, ema200Vote: bias.parts.long,
    },
    htf: [],
  };
  if (Number.isNaN(a) || Number.isNaN(r) || Number.isNaN(h) || Number.isNaN(hPrev) || Number.isNaN(ctx.ema50[i])) {
    base.reasons.push('Not enough history yet');
    return base;
  }

  // Higher-timeframe confirmation
  const htf = HIGHER[tf].map((h2) => {
    const c2 = ctxs[h2];
    const j = c2 ? indexAt(c2, b.end) : -1;
    return { tf: h2, dir: j >= 0 && c2.bars.length ? biasAt(c2, j).dir : 0 };
  });
  base.htf = htf;

  const D = Math.abs(bias.votes) >= 3 ? sign(bias.votes) : 0;
  if (D === 0) {
    base.reasons.push(Math.abs(bias.votes) === 2 ? 'Trend too weak (need 3 of 4 trend votes)' : 'No clear trend: EMA, Supertrend, structure disagree');
    return base;
  }
  const side = D > 0 ? 'BUY' : 'SELL';

  // Confidence score (0-100)
  let conf = 0;
  if (bias.parts.ema === D) conf += 20;
  if (bias.parts.st === D) conf += 15;
  conf += bias.parts.struct === D ? 15 : bias.parts.struct === 0 ? 5 : 0;
  conf += bias.parts.long === D ? 10 : bias.parts.long === 0 ? 5 : 0;
  if (sign(h) === D) conf += 10;
  const rsiOk = D > 0 ? r >= 45 && r <= 70 : r >= 30 && r <= 55;
  if (rsiOk) conf += 10;
  const share = 20 / Math.max(htf.length, 1);
  for (const x of htf) conf += x.dir === D ? share : x.dir === 0 ? share / 3 : 0;
  base.confidence = Math.round(conf);

  // Entry trigger on this bar
  const triggers = [];
  if (sign(h) === D && sign(hPrev) !== D) triggers.push('MACD histogram cross');
  if (D > 0 ? b.l <= ctx.ema20[i] && b.c > ctx.ema20[i] && b.c > b.o : b.h >= ctx.ema20[i] && b.c < ctx.ema20[i] && b.c < b.o) triggers.push('EMA20 pullback rejection');
  if (ctx.st.dir[i] === D && ctx.st.dir[i - 1] === -D) triggers.push('Supertrend flip');

  const blockers = [];
  if (!triggers.length) blockers.push(`${side} bias, waiting for entry trigger`);
  if (!rsiOk) blockers.push(`RSI ${r.toFixed(0)} outside ${side} zone (${D > 0 ? '45-70' : '30-55'})`);
  const opposing = htf.filter((x) => x.dir === -D).map((x) => x.tf);
  if (opposing.length) blockers.push(`Higher timeframe ${opposing.join(', ')} opposes`);
  if (htf.length && !htf.some((x) => x.dir === D)) blockers.push('No higher-timeframe confirmation');
  if (base.confidence < cfg.minConfidence) blockers.push(`Confidence ${base.confidence}% below ${cfg.minConfidence}%`);
  if (blockers.length) { base.reasons.push(...blockers); return base; }

  // Risk: beyond last swing, clamped to 1-3 ATR, never tighter than 3x spread
  const swing = D > 0 ? ctx.ms.swingLow[i] : ctx.ms.swingHigh[i];
  let risk = Number.isNaN(swing) ? a * 1.5 : Math.abs(b.c - (swing - D * 0.2 * a));
  risk = Math.min(Math.max(risk, a, cfg.spread * 3), a * 3);
  const entry = b.c, sl = entry - D * risk, tp = entry + D * risk * cfg.rewardRisk;
  return {
    ...base, type: side, reasons: triggers, entry, sl, tp, risk,
    rr: cfg.rewardRisk, id: `${tf}-${side}-${b.t}`,
  };
}

// Replay bars [from, to] on one timeframe: at most one open signal at a time,
// resolved by SL/TP (SL first if both inside one candle — conservative) or expiry.
export function replay(ctxs, tf, from, to, cfg = DEFAULTS) {
  const bars = ctxs[tf].bars;
  const trades = [];
  let open = null;
  for (let i = Math.max(from, 1); i <= to; i++) {
    if (open) {
      const b = bars[i], D = open.type === 'BUY' ? 1 : -1;
      const hitSL = D > 0 ? b.l <= open.sl : b.h >= open.sl;
      const hitTP = D > 0 ? b.h >= open.tp : b.l <= open.tp;
      let exit = null, outcome = null;
      if (hitSL) { exit = open.sl; outcome = 'SL'; }
      else if (hitTP) { exit = open.tp; outcome = 'TP'; }
      else if (i - open.index >= cfg.maxHoldBars) { exit = b.c; outcome = 'EXPIRED'; }
      if (outcome) {
        const pnl = (exit - open.entry) * D - cfg.spread;
        trades.push({ ...open, outcome, exit, exitTime: b.end, pnl, r: pnl / open.risk });
        open = null;
      }
      continue;
    }
    const s = evaluate(ctxs, tf, i, cfg);
    if (s.type !== 'WAIT') open = { ...s, index: i };
  }
  return { trades, open };
}

// Live scan of the latest closed bars. Returns one result per timeframe.
export function scan(m1, now = Date.now(), cfg = DEFAULTS) {
  const ctxs = buildContexts(m1, now);
  const out = {};
  for (const tf of SCAN_TFS) {
    const n = ctxs[tf].bars.length;
    if (n < 60) { out[tf] = { tf, type: 'WAIT', confidence: 0, reasons: ['Not enough candles'], htf: [], trend: 'Unknown' }; continue; }
    const last = n - 1;
    const latest = evaluate(ctxs, tf, last, cfg);
    const { trades, open } = replay(ctxs, tf, last - cfg.lookbackBars, last, cfg);
    if (open) {
      out[tf] = { ...open, status: 'ACTIVE', barsAgo: last - open.index, latest };
    } else {
      const prev = trades[trades.length - 1];
      out[tf] = { ...latest, status: 'NONE', lastClosed: prev ? { type: prev.type, outcome: prev.outcome, time: prev.time, pnl: prev.pnl } : null };
    }
  }
  const dirs = SCAN_TFS.map((tf) => biasAt(ctxs[tf], ctxs[tf].bars.length - 1).dir);
  const sum = dirs.reduce((x, y) => x + y, 0);
  const lastBar = ctxs.M1.bars[ctxs.M1.bars.length - 1];
  return {
    time: now, tfs: out,
    overall: sum >= 2 ? 'Bullish' : sum <= -2 ? 'Bearish' : 'Mixed',
    lastClose: lastBar ? lastBar.c : NaN,
    lastBarTime: lastBar ? lastBar.t : NaN,
  };
}
