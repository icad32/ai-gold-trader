// Real market data: Twelve Data XAU/USD 1-minute candles (free API key required).
// This module never fabricates prices: on any failure it throws, and callers
// must show the data as unavailable.

export const SYMBOL = 'XAU/USD';

export function twelveDataUrl(apiKey, outputsize = 5000) {
  const p = new URLSearchParams({
    symbol: SYMBOL, interval: '1min', outputsize: String(outputsize),
    timezone: 'UTC', order: 'ASC', apikey: apiKey,
  });
  return `https://api.twelvedata.com/time_series?${p}`;
}

export class DataError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

// Parse a Twelve Data time_series response into M1 bars.
export function parseTwelveData(json) {
  if (!json || json.status === 'error' || !Array.isArray(json.values)) {
    throw new DataError(json?.message || 'Unexpected response from data provider', json?.code || 'BAD_RESPONSE');
  }
  const bars = json.values.map((v) => ({
    t: Date.parse(v.datetime.replace(' ', 'T') + 'Z'),
    o: +v.open, h: +v.high, l: +v.low, c: +v.close,
  })).filter((b) => Number.isFinite(b.t) && [b.o, b.h, b.l, b.c].every(Number.isFinite));
  bars.sort((a, b) => a.t - b.t);
  if (!bars.length) throw new DataError('Provider returned no candles', 'EMPTY');
  return bars;
}

export async function fetchM1(apiKey, { outputsize = 5000, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new DataError('No Twelve Data API key configured', 'NO_KEY');
  let res;
  try {
    res = await fetchImpl(twelveDataUrl(apiKey, outputsize), { cache: 'no-store' });
  } catch (e) {
    throw new DataError('Network error reaching Twelve Data: ' + e.message, 'NETWORK');
  }
  let json;
  try { json = await res.json(); } catch { throw new DataError(`Data provider HTTP ${res.status}`, 'HTTP_' + res.status); }
  return parseTwelveData(json);
}

// Spot gold trades Sunday 17:00 to Friday 17:00 New York time, with a daily
// 17:00-18:00 break. Used to tell "market closed" apart from "data delayed".
export function marketSession(now = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hour12: false,
  }).formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  const day = parts.weekday, hour = +parts.hour % 24;
  if (day === 'Sat') return { open: false, reason: 'Weekend' };
  if (day === 'Sun' && hour < 18) return { open: false, reason: 'Weekend' };
  if (day === 'Fri' && hour >= 17) return { open: false, reason: 'Weekend' };
  if (hour === 17) return { open: false, reason: 'Daily maintenance break (17:00-18:00 New York)' };
  return { open: true, reason: '' };
}

// Freshness of the newest candle: LIVE / DELAYED / CLOSED.
export function freshness(lastBarTime, now = Date.now()) {
  const session = marketSession(now);
  const ageMin = (now - (lastBarTime + 60_000)) / 60_000;
  if (!session.open) return { state: 'CLOSED', ageMin, label: `Market closed: ${session.reason}` };
  if (ageMin <= 3) return { state: 'LIVE', ageMin, label: 'Live' };
  return { state: 'DELAYED', ageMin, label: `Delayed ${Math.round(ageMin)} min` };
}
