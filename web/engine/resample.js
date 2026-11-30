// Build higher-timeframe candles from M1 candles (UTC-aligned buckets).
export const TF_MINUTES = { M1: 1, M5: 5, M15: 15, H1: 60 };

export function resample(m1, minutes) {
  if (minutes === 1) return m1.map((b) => ({ ...b, end: b.t + 60_000 }));
  const ms = minutes * 60_000;
  const out = [];
  let cur = null;
  for (const b of m1) {
    const start = Math.floor(b.t / ms) * ms;
    if (!cur || cur.t !== start) {
      cur = { t: start, o: b.o, h: b.h, l: b.l, c: b.c, end: start + ms };
      out.push(cur);
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
    }
  }
  return out;
}

// Keep only bars whose period has fully ended at `now`.
export function closedOnly(bars, now) {
  let n = bars.length;
  while (n > 0 && bars[n - 1].end > now) n--;
  return n === bars.length ? bars : bars.slice(0, n);
}
