// Technical indicators. Every function is causal: value[i] only uses bars 0..i.
// Bars: [{ t: epochMs (bar open time, UTC), o, h, l, c }]. Missing values are NaN.

export function ema(values, period) {
  const out = new Array(values.length).fill(NaN);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  out[period - 1] = sum / period; // seed with SMA
  for (let i = period; i < values.length; i++) out[i] = values[i] * k + out[i - 1] * (1 - k);
  return out;
}

export function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

export function macd(closes, fast = 12, slow = 26, signal = 9) {
  const ef = ema(closes, fast), es = ema(closes, slow);
  const line = closes.map((_, i) => ef[i] - es[i]);
  const firstValid = line.findIndex((v) => !Number.isNaN(v));
  const sig = new Array(closes.length).fill(NaN);
  if (firstValid >= 0) {
    const s = ema(line.slice(firstValid), signal);
    for (let i = 0; i < s.length; i++) sig[firstValid + i] = s[i];
  }
  const hist = line.map((v, i) => v - sig[i]);
  return { line, signal: sig, hist };
}

export function atr(bars, period = 14) {
  const out = new Array(bars.length).fill(NaN);
  if (bars.length <= period) return out;
  const tr = bars.map((b, i) =>
    i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)));
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  out[period] = sum / period;
  for (let i = period + 1; i < bars.length; i++) out[i] = (out[i - 1] * (period - 1) + tr[i]) / period;
  return out;
}

// Supertrend: returns { dir: +1/-1 per bar (NaN before ready), line }
export function supertrend(bars, period = 10, mult = 3) {
  const a = atr(bars, period);
  const n = bars.length;
  const dir = new Array(n).fill(NaN), line = new Array(n).fill(NaN);
  let upper = NaN, lower = NaN, d = 1;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(a[i])) continue;
    const hl2 = (bars[i].h + bars[i].l) / 2;
    const bu = hl2 + mult * a[i], bl = hl2 - mult * a[i];
    const prevClose = i > 0 ? bars[i - 1].c : bars[i].c;
    const newUpper = Number.isNaN(upper) || bu < upper || prevClose > upper ? bu : upper;
    const newLower = Number.isNaN(lower) || bl > lower || prevClose < lower ? bl : lower;
    if (!Number.isNaN(upper)) {
      if (d === 1 && bars[i].c < newLower) d = -1;
      else if (d === -1 && bars[i].c > newUpper) d = 1;
    } else {
      d = bars[i].c >= hl2 ? 1 : -1;
    }
    upper = newUpper; lower = newLower;
    dir[i] = d;
    line[i] = d === 1 ? lower : upper;
  }
  return { dir, line };
}

// Fractal swing points. A swing at bar j is only *confirmed* at bar j+k,
// so the structure value at bar i uses swings confirmed by i (no look-ahead).
// Returns per bar: structure (+1 HH+HL, -1 LH+LL, 0 mixed/unknown),
// lastSwingHigh, lastSwingLow (most recent confirmed swing prices).
export function marketStructure(bars, k = 3) {
  const n = bars.length;
  const structure = new Array(n).fill(0);
  const swingHigh = new Array(n).fill(NaN), swingLow = new Array(n).fill(NaN);
  const highs = [], lows = [];
  for (let i = 0; i < n; i++) {
    const j = i - k; // candidate confirmed now
    if (j >= k) {
      let isH = true, isL = true;
      for (let m = j - k; m <= j + k; m++) {
        if (m === j) continue;
        if (bars[m].h >= bars[j].h) isH = false;
        if (bars[m].l <= bars[j].l) isL = false;
      }
      if (isH) highs.push(bars[j].h);
      if (isL) lows.push(bars[j].l);
    }
    if (highs.length) swingHigh[i] = highs[highs.length - 1];
    if (lows.length) swingLow[i] = lows[lows.length - 1];
    if (highs.length >= 2 && lows.length >= 2) {
      const hh = highs[highs.length - 1] > highs[highs.length - 2];
      const hl = lows[lows.length - 1] > lows[lows.length - 2];
      structure[i] = hh && hl ? 1 : !hh && !hl ? -1 : 0;
    }
  }
  return { structure, swingHigh, swingLow };
}
