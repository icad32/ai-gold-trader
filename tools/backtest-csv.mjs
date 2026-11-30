// Backtest the live scanner rules on a long MT5 / TradingView export.
// Usage: node tools/backtest-csv.mjs XAUUSD_M1.csv [--spread 0.30] [--minConfidence 65] [--rewardRisk 2]
// The CSV must be M1 candles (MT5: Ctrl+U > Bars > XAUUSD, M1 > Request > Export Bars).
// Prints in-sample (first 70%) and out-of-sample (last 30%) results separately.
import { readFileSync } from 'node:fs';
import { backtest } from '../web/engine/backtest.js';
import { DEFAULTS } from '../web/engine/signals.js';

export function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  const sep = lines[0].includes('\t') ? '\t' : lines[0].includes(';') ? ';' : ',';
  const head = lines[0].split(sep).map((h) => h.replace(/[<>"]/g, '').trim().toLowerCase());
  const col = (...names) => head.findIndex((h) => names.includes(h));
  const iDate = col('date', 'datetime', 'time', 'timestamp', 'gmt time', 'local time'), iTime = head.indexOf('time');
  const [io, ih, il, ic] = [col('open'), col('high'), col('low'), col('close')];
  if ([iDate, io, ih, il, ic].some((i) => i < 0)) throw new Error('CSV needs date/time, open, high, low, close columns. Found: ' + head.join(', '));
  const bars = [];
  for (const line of lines.slice(1)) {
    const f = line.split(sep).map((x) => x.replace(/"/g, '').trim());
    let ts = f[iDate];
    if (iTime >= 0 && iTime !== iDate) ts += ' ' + f[iTime];
    ts = ts.replace(/\./g, '-').replace(' ', 'T');
    const t = Date.parse(/Z|[+-]\d\d:?\d\d$/.test(ts) ? ts : ts + 'Z');
    const b = { t, o: +f[io], h: +f[ih], l: +f[il], c: +f[ic] };
    if (Number.isFinite(t) && [b.o, b.h, b.l, b.c].every(Number.isFinite)) bars.push(b);
  }
  bars.sort((a, b) => a.t - b.t);
  return bars.filter((b, i) => i === 0 || b.t !== bars[i - 1].t);
}

function report(label, bt) {
  console.log(`\n== ${label}: ${bt.bars} M1 bars, ${new Date(bt.from).toISOString().slice(0, 16)} -> ${new Date(bt.to).toISOString().slice(0, 16)} UTC`);
  console.log('TF     Trades  Win%    PF   Net$/oz   MaxDD');
  for (const [tf, s] of [...Object.entries(bt.perTF), ['ALL', bt.total]]) {
    console.log(`${tf.padEnd(6)} ${String(s.trades).padStart(6)} ${s.winRate.toFixed(1).padStart(5)} ${(Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : 'inf').padStart(5)} ${s.netUsdPerOz.toFixed(2).padStart(9)} ${s.maxDrawdown.toFixed(2).padStart(7)}`);
  }
  console.log('Verdict:', bt.verdict.text);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (!args[0]) { console.error('Usage: node tools/backtest-csv.mjs XAUUSD_M1.csv [--spread 0.30]'); process.exit(1); }
  const opt = (n, d) => { const i = args.indexOf('--' + n); return i > 0 ? +args[i + 1] : d; };
  const cfg = { ...DEFAULTS, spread: opt('spread', DEFAULTS.spread), minConfidence: opt('minConfidence', DEFAULTS.minConfidence), rewardRisk: opt('rewardRisk', DEFAULTS.rewardRisk) };
  const bars = parseCsv(readFileSync(args[0], 'utf8'));
  const gaps = bars.slice(1).filter((b, i) => b.t - bars[i].t > 60_000).length;
  if (bars.length > 1 && bars.length < (bars[bars.length - 1].t - bars[0].t) / 60_000 / 20) console.warn('Warning: data does not look like M1 candles.');
  console.log(`Loaded ${bars.length} candles (${gaps} gaps). Spread ${cfg.spread} $/oz, min confidence ${cfg.minConfidence}%, R:R 1:${cfg.rewardRisk}`);
  const cut = Math.floor(bars.length * 0.7);
  report('IN-SAMPLE (first 70%)', backtest(bars.slice(0, cut), cfg));
  report('OUT-OF-SAMPLE (last 30%) — trust this one', backtest(bars.slice(cut), cfg));
}
