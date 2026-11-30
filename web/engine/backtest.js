// Backtest the exact live signal rules on historical M1 candles.
import { buildContexts, replay, SCAN_TFS, DEFAULTS } from './signals.js';

export function stats(trades) {
  const n = trades.length;
  const wins = trades.filter((t) => t.pnl > 0);
  const grossW = wins.reduce((s, t) => s + t.pnl, 0);
  const grossL = -trades.filter((t) => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0);
  let eq = 0, peak = 0, dd = 0;
  for (const t of trades) { eq += t.pnl; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return {
    trades: n,
    winRate: n ? (100 * wins.length) / n : 0,
    profitFactor: grossL ? grossW / grossL : n ? Infinity : 0,
    netUsdPerOz: eq,
    avgR: n ? trades.reduce((s, t) => s + t.r, 0) / n : 0,
    maxDrawdown: dd,
    tp: trades.filter((t) => t.outcome === 'TP').length,
    sl: trades.filter((t) => t.outcome === 'SL').length,
    expired: trades.filter((t) => t.outcome === 'EXPIRED').length,
  };
}

// Plain-language verdict. Never calls a strategy profitable on thin evidence.
export function verdict(s) {
  if (s.trades < 30) return { level: 'insufficient', text: `Only ${s.trades} trades: far too few to judge. Not proven profitable.` };
  if (s.trades < 100) return { level: 'insufficient', text: `${s.trades} trades: still too few for a reliable conclusion. Not proven profitable.` };
  if (s.profitFactor < 1) return { level: 'negative', text: 'Lost money on this sample after costs.' };
  if (s.profitFactor < 1.2) return { level: 'weak', text: 'Roughly break-even after costs: no demonstrated edge.' };
  return { level: 'positive', text: 'Profitable on this historical sample after costs. Past results do not guarantee future results; confirm on out-of-sample data.' };
}

export function backtest(m1, cfg = DEFAULTS, now = Infinity) {
  const ctxs = buildContexts(m1, now);
  const per = {};
  let all = [];
  for (const tf of SCAN_TFS) {
    const bars = ctxs[tf].bars;
    const { trades } = replay(ctxs, tf, 200, bars.length - 1, cfg); // skip warm-up
    per[tf] = { ...stats(trades), trades_list: trades };
    all = all.concat(trades);
  }
  all.sort((a, b) => a.time - b.time);
  const total = stats(all);
  return {
    from: m1[0]?.t, to: m1[m1.length - 1]?.t, bars: m1.length,
    perTF: per, total, verdict: verdict(total), spread: cfg.spread,
  };
}
