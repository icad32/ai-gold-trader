// AI Gold Trader push/scan server — Cloudflare Worker (free plan).
// Scans real XAU/USD candles on a cron schedule and sends Web Push notifications.
// SIGNAL ONLY: this worker never connects to a broker and never places orders.
import { scan, DEFAULTS } from '../../web/engine/signals.js';
import { fetchM1, marketSession, freshness, twelveDataUrl } from '../../web/engine/data.js';
import { toHistoryItem, mergeHistory, resolveOutcomes, newSignals, notificationFor } from '../../web/engine/history.js';
import { generateVapidKeys, sendPush } from './webpush.js';

const MAX_SUBS = 20;

export function config(env) {
  const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(+v) ? +v : d);
  return {
    ...DEFAULTS,
    minConfidence: num(env.MIN_CONFIDENCE, DEFAULTS.minConfidence),
    rewardRisk: num(env.REWARD_RISK, DEFAULTS.rewardRisk),
    spread: num(env.SPREAD, DEFAULTS.spread),
    bars: Math.min(5000, Math.max(1500, num(env.BARS, 5000))),
  };
}

async function getJSON(env, key, fallback) {
  const v = await env.STORE.get(key, 'json');
  return v ?? fallback;
}

async function getVapid(env) {
  let v = await getJSON(env, 'vapid', null);
  if (!v) {
    v = await generateVapidKeys();
    await env.STORE.put('vapid', JSON.stringify(v));
  }
  return v;
}

function subject(env) {
  return env.VAPID_SUBJECT || 'https://github.com/icad32/ai-gold-trader';
}

async function pushAll(env, payload, fetchImpl) {
  const subs = await getJSON(env, 'subs', []);
  if (!subs.length) return { sent: 0, failed: 0, removed: 0 };
  const vapid = await getVapid(env);
  let sent = 0, failed = 0;
  const keep = [];
  for (const s of subs) {
    try {
      const r = await sendPush(s, payload, vapid, subject(env), fetchImpl);
      if (r.ok) sent++; else failed++;
      if (!r.gone) keep.push(s);
    } catch { failed++; keep.push(s); }
  }
  if (keep.length !== subs.length) await env.STORE.put('subs', JSON.stringify(keep));
  return { sent, failed, removed: subs.length - keep.length };
}

// One scan cycle. Exported for tests.
export async function runScan(env, { now = Date.now(), fetchImpl = fetch, force = false } = {}) {
  const session = marketSession(now);
  if (!session.open && !force) return { skipped: session.reason };
  const cfg = config(env);
  const state = await getJSON(env, 'state', { history: [], notified: [] });
  let m1;
  try {
    m1 = await fetchM1(env.TWELVEDATA_API_KEY, { fetchImpl, outputsize: cfg.bars });
  } catch (e) {
    // Never invent prices: keep the old scan but mark the data unavailable.
    state.data = { status: 'UNAVAILABLE', error: e.message, checkedAt: now, lastSuccess: state.data?.lastSuccess ?? null };
    await env.STORE.put('state', JSON.stringify(state));
    return { error: e.message };
  }
  const result = scan(m1, now, cfg);
  const fresh = newSignals(result, state.notified);
  let history = mergeHistory(state.history, fresh.map(toHistoryItem));
  history = resolveOutcomes(history, m1, cfg);
  let push = { sent: 0 };
  for (const sig of fresh) {
    const r = await pushAll(env, notificationFor(sig), fetchImpl);
    push = { sent: push.sent + r.sent };
  }
  const next = {
    scan: result,
    history,
    notified: [...fresh.map((s) => s.id), ...state.notified].slice(0, 500),
    config: cfg,
    data: {
      status: 'OK', source: 'Twelve Data · XAU/USD · 1-minute candles',
      fetchedAt: now, lastSuccess: now, lastBarTime: result.lastBarTime,
      freshness: freshness(result.lastBarTime, now),
    },
  };
  await env.STORE.put('state', JSON.stringify(next));
  return { newSignals: fresh.map((s) => s.id), push };
}

function cors(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Access-Code',
    'Access-Control-Max-Age': '86400',
  };
}

function json(env, body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(env) } });
}

function authorized(env, req) {
  return !env.ACCESS_CODE || req.headers.get('X-Access-Code') === env.ACCESS_CODE;
}

function validSubscription(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === 'https:' && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string';
  } catch { return false; }
}

export async function handleRequest(req, env, ctx, { fetchImpl = fetch } = {}) {
  const url = new URL(req.url);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
  const path = url.pathname.replace(/\/+$/, '');

  if (path === '' || path === '/api/health') {
    return json(env, { ok: true, app: 'AI Gold Trader server', mode: 'signal-only', hasDataKey: !!env.TWELVEDATA_API_KEY, accessCodeRequired: !!env.ACCESS_CODE });
  }
  if (path === '/api/vapid' && req.method === 'GET') return json(env, { publicKey: (await getVapid(env)).publicKey });
  if (!authorized(env, req)) return json(env, { error: 'Wrong or missing access code' }, 401);

  if (path === '/api/state' && req.method === 'GET') {
    const state = await getJSON(env, 'state', null);
    if (!state) return json(env, { data: { status: 'UNAVAILABLE', error: 'No scan has run yet. Wait for the next 2-minute cycle or use Scan now.' }, history: [] });
    if (state.data?.lastBarTime) state.data.freshness = freshness(state.data.lastBarTime, Date.now());
    delete state.notified;
    return json(env, state);
  }
  if (path === '/api/subscribe' && req.method === 'POST') {
    const body = await req.json().catch(() => null);
    const sub = body?.subscription;
    if (!sub || !validSubscription(sub)) return json(env, { error: 'Invalid subscription' }, 400);
    const subs = (await getJSON(env, 'subs', [])).filter((s) => s.endpoint !== sub.endpoint);
    subs.unshift({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
    await env.STORE.put('subs', JSON.stringify(subs.slice(0, MAX_SUBS)));
    return json(env, { ok: true, devices: Math.min(subs.length, MAX_SUBS) });
  }
  if (path === '/api/unsubscribe' && req.method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const subs = await getJSON(env, 'subs', []);
    const keep = subs.filter((s) => s.endpoint !== body.endpoint);
    if (keep.length !== subs.length) await env.STORE.put('subs', JSON.stringify(keep));
    return json(env, { ok: true });
  }
  if (path === '/api/test-push' && req.method === 'POST') {
    const r = await pushAll(env, { title: 'AI Gold Trader test', body: 'Notifications are working. Signal alerts will look like this.', tag: 'test-' + Date.now(), data: { url: './' } }, fetchImpl);
    return json(env, r);
  }
  if (path === '/api/scan-now' && req.method === 'POST') {
    return json(env, await runScan(env, { force: true, fetchImpl }));
  }
  if (path === '/api/candles' && req.method === 'GET') {
    // Raw candles for the in-app backtest (costs 1 Twelve Data credit).
    if (!env.TWELVEDATA_API_KEY) return json(env, { status: 'error', message: 'Server has no Twelve Data key' }, 503);
    const r = await fetchImpl(twelveDataUrl(env.TWELVEDATA_API_KEY, 5000));
    return new Response(r.body, { status: r.status, headers: { 'Content-Type': 'application/json', ...cors(env) } });
  }
  return json(env, { error: 'Not found' }, 404);
}

export default {
  fetch: (req, env, ctx) => handleRequest(req, env, ctx),
  scheduled: (event, env, ctx) => ctx.waitUntil(runScan(env, { now: event.scheduledTime || Date.now() })),
};
