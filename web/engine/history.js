// Signal history helpers shared by the app and the worker.
import { TF_MINUTES } from './resample.js';
import { DEFAULTS } from './signals.js';

export const MAX_HISTORY = 300;

export function toHistoryItem(sig) {
  return {
    id: sig.id, tf: sig.tf, type: sig.type, time: sig.time, closeTime: sig.closeTime,
    entry: sig.entry, sl: sig.sl, tp: sig.tp, rr: sig.rr, confidence: sig.confidence,
    trend: sig.trend, reasons: sig.reasons, outcome: null, exit: null, pnl: null,
  };
}

// Add new signals (deduplicated by id), newest first.
export function mergeHistory(history, items) {
  const seen = new Set(history.map((h) => h.id));
  const fresh = items.filter((x) => x && x.id && !seen.has(x.id));
  return [...fresh, ...history].sort((a, b) => b.time - a.time).slice(0, MAX_HISTORY);
}

// Resolve open history items against M1 candles that closed after the signal.
// SL is assumed first if SL and TP are both inside one candle (conservative).
export function resolveOutcomes(history, m1, cfg = DEFAULTS) {
  if (!m1.length) return history;
  const lastEnd = m1[m1.length - 1].t + 60_000;
  return history.map((h) => {
    if (h.outcome) return h;
    const D = h.type === 'BUY' ? 1 : -1;
    const expiry = h.closeTime + cfg.maxHoldBars * TF_MINUTES[h.tf] * 60_000;
    let k = m1.findIndex((b) => b.t >= h.closeTime);
    if (k < 0) return h;
    for (; k < m1.length; k++) {
      const b = m1[k];
      if (b.t + 60_000 > expiry) {
        const exit = m1[k - 1]?.c ?? b.o;
        return { ...h, outcome: 'EXPIRED', exit, pnl: (exit - h.entry) * D - cfg.spread };
      }
      if (D > 0 ? b.l <= h.sl : b.h >= h.sl) return { ...h, outcome: 'SL', exit: h.sl, pnl: (h.sl - h.entry) * D - cfg.spread };
      if (D > 0 ? b.h >= h.tp : b.l <= h.tp) return { ...h, outcome: 'TP', exit: h.tp, pnl: (h.tp - h.entry) * D - cfg.spread };
    }
    return lastEnd > expiry ? { ...h, outcome: 'EXPIRED', exit: m1[m1.length - 1].c, pnl: (m1[m1.length - 1].c - h.entry) * D - cfg.spread } : h;
  });
}

// Signals that should trigger a notification now: active, fresh, not yet notified.
export function newSignals(scanResult, notifiedIds, maxBarsAgo = 3) {
  const seen = new Set(notifiedIds);
  return Object.values(scanResult.tfs).filter(
    (s) => s.status === 'ACTIVE' && s.id && s.barsAgo <= maxBarsAgo && !seen.has(s.id));
}

export function notificationFor(sig) {
  const f = (x) => x.toFixed(2);
  return {
    title: `${sig.type} XAUUSD · ${sig.tf} · ${sig.confidence}%`,
    body: `Entry ${f(sig.entry)} | SL ${f(sig.sl)} | TP ${f(sig.tp)} | R:R 1:${sig.rr}`,
    tag: sig.id,
    data: { id: sig.id, url: './#history' },
  };
}
