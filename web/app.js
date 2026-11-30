// AI Gold Trader — app controller. SIGNAL ONLY: no order execution anywhere in this app.
import { scan, DEFAULTS, SCAN_TFS } from './engine/signals.js';
import { fetchM1, parseTwelveData, freshness } from './engine/data.js';
import { backtest } from './engine/backtest.js';
import { toHistoryItem, mergeHistory, resolveOutcomes, newSignals, notificationFor } from './engine/history.js';

export const VERSION = '1.0.0';
const POLL_MS = { server: 60_000, direct: 120_000 };
const $ = (s) => document.querySelector(s);

// ---------- storage (never throws) ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('agt.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('agt.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

let settings = { mode: 'server', serverUrl: '', accessCode: '', apiKey: '', minConfidence: DEFAULTS.minConfidence, rewardRisk: DEFAULTS.rewardRisk, spread: DEFAULTS.spread, ...store.get('settings', {}) };
let history = store.get('history', []);
let notified = store.get('notified', []);
let current = { scan: null, data: null, config: null };
let lastM1 = null;
let timer = null, nextAt = 0, busy = false;

const cfg = () => ({ ...DEFAULTS, minConfidence: +settings.minConfidence, rewardRisk: +settings.rewardRisk, spread: +settings.spread });
const connected = () => (settings.mode === 'server' ? !!settings.serverUrl : !!settings.apiKey);
const serverUrl = (p) => settings.serverUrl.replace(/\/+$/, '') + p;
const serverHeaders = () => (settings.accessCode ? { 'X-Access-Code': settings.accessCode } : {});

// ---------- formatting ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (x, d = 2) => (x == null || Number.isNaN(+x) ? '--' : (+x).toFixed(d));
const utcTime = (t) => (t ? new Date(t).toISOString().slice(11, 16) + ' UTC' : '--');
const localTime = (t, sec = false) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) }) : '--');
const localDateTime = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const dirWord = (d) => (d > 0 ? 'up' : d < 0 ? 'down' : '');
const dirText = (d, up, down, flat = 'Neutral') => (d > 0 ? up : d < 0 ? down : flat);

// ---------- data ----------
async function refresh() {
  if (busy) return;
  if (!connected()) { renderAll(); return; }
  busy = true;
  $('#refresh-btn').disabled = true;
  try {
    if (settings.mode === 'server') await refreshServer();
    else await refreshDirect();
  } finally {
    busy = false;
    $('#refresh-btn').disabled = false;
    schedule();
    renderAll();
  }
}

async function refreshServer() {
  try {
    const r = await fetch(serverUrl('/api/state'), { headers: serverHeaders(), cache: 'no-store' });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `Server HTTP ${r.status}`);
    current = { scan: body.scan || null, data: body.data || null, config: body.config || null };
    if (Array.isArray(body.history)) {
      const byId = new Map(history.map((h) => [h.id, h]));
      for (const h of body.history) byId.set(h.id, { ...byId.get(h.id), ...h });
      history = mergeHistory([], [...byId.values()]);
      store.set('history', history);
    }
  } catch (e) {
    current = { ...current, data: { ...(current.data || {}), status: 'UNAVAILABLE', error: 'Cannot reach your server: ' + e.message, checkedAt: Date.now() } };
  }
}

async function refreshDirect() {
  const now = Date.now();
  try {
    const m1 = await fetchM1(settings.apiKey);
    lastM1 = m1;
    const c = cfg();
    const result = scan(m1, now, c);
    const fresh = newSignals(result, notified);
    history = resolveOutcomes(mergeHistory(history, fresh.map(toHistoryItem)), m1, c);
    store.set('history', history);
    if (fresh.length) {
      notified = [...fresh.map((s) => s.id), ...notified].slice(0, 500);
      store.set('notified', notified);
      for (const s of fresh) localNotify(notificationFor(s));
    }
    current = {
      scan: result, config: c,
      data: { status: 'OK', source: 'Twelve Data · XAU/USD · 1-minute candles (direct)', fetchedAt: now, lastSuccess: now, lastBarTime: result.lastBarTime },
    };
  } catch (e) {
    current = { ...current, data: { ...(current.data || {}), status: 'UNAVAILABLE', error: e.message, checkedAt: now } };
  }
}

function schedule() {
  clearTimeout(timer);
  if (!connected()) return;
  const ms = POLL_MS[settings.mode];
  nextAt = Date.now() + ms;
  timer = setTimeout(refresh, ms);
}

// ---------- rendering ----------
function renderAll() {
  renderStatus();
  renderCards();
  renderHistory();
  renderNotifStatus();
}

function renderStatus() {
  const pill = $('#status-pill');
  const d = current.data;
  $('#setup-card').hidden = connected();
  const warn = $('#data-warning');
  warn.hidden = true; warn.className = 'warn';
  if (!connected()) {
    pill.className = 'pill pill-muted'; pill.textContent = 'Not connected';
    $('#price').textContent = '--'; $('#overall').textContent = '--';
    $('#data-line').textContent = 'Data source: not connected. No prices are shown until real data is connected.';
    return;
  }
  if (!d) { pill.className = 'pill pill-muted'; pill.textContent = 'Loading…'; return; }
  const hasBar = d.lastBarTime != null && current.scan;
  const fr = hasBar ? freshness(d.lastBarTime, Date.now()) : null;
  if (d.status === 'UNAVAILABLE') {
    pill.className = 'pill pill-down'; pill.textContent = 'Data unavailable';
    warn.hidden = false; warn.classList.add('err');
    warn.textContent = `Market data unavailable: ${d.error || 'unknown error'}.` +
      (hasBar ? ` Showing the last real data from ${localDateTime(d.lastBarTime)} — it is out of date, do not trade on it.` : ' No prices to show.');
  } else if (fr) {
    pill.className = 'pill ' + { LIVE: 'pill-live', DELAYED: 'pill-delayed', CLOSED: 'pill-closed' }[fr.state];
    pill.textContent = fr.state === 'LIVE' ? 'Live' : fr.state === 'DELAYED' ? `Delayed ${Math.round(fr.ageMin)}m` : 'Market closed';
    if (fr.state === 'DELAYED') { warn.hidden = false; warn.textContent = `Data is delayed: newest candle is ${Math.round(fr.ageMin)} minutes old. Signals may be stale.`; }
    if (fr.state === 'CLOSED') { warn.hidden = false; warn.textContent = fr.label + '. Prices and signals are from the last session.'; }
  }
  $('#price').textContent = hasBar ? num(current.scan.lastClose) : '--';
  $('#overall').textContent = current.scan?.overall ?? '--';
  $('#overall').style.color = current.scan?.overall === 'Bullish' ? 'var(--buy)' : current.scan?.overall === 'Bearish' ? 'var(--sell)' : '';
  $('#data-line').textContent = hasBar
    ? `Source: ${d.source || 'Twelve Data XAU/USD'} · Last candle ${utcTime(d.lastBarTime)} (${localTime(d.lastBarTime)} your time) · Updated ${localTime(d.lastSuccess ?? d.fetchedAt, true)}`
    : `Source: Twelve Data XAU/USD · no data received yet`;
}

function chip(text, d) { return `<span class="chip ${dirWord(d)}">${esc(text)}</span>`; }

function renderCards() {
  const box = $('#signal-cards');
  if (!current.scan) { box.innerHTML = ''; return; }
  const c = current.config || cfg();
  box.innerHTML = SCAN_TFS.map((tf) => {
    const s = current.scan.tfs[tf];
    if (!s) return '';
    const ind = s.indicators || {};
    const active = s.status === 'ACTIVE';
    const meta = active ? `Active · ${s.barsAgo === 0 ? 'new this bar' : s.barsAgo + ' bar' + (s.barsAgo > 1 ? 's' : '') + ' ago'}<br>Signal ${localTime(s.time)}` : s.lastClosed ? `Last: ${esc(s.lastClosed.type)} → ${esc(s.lastClosed.outcome)}` : 'No active signal';
    const chips = [
      chip('Trend: ' + (s.trend || '--'), /bull/i.test(s.trend) ? 1 : /bear/i.test(s.trend) ? -1 : 0),
      chip('EMA 20/50 ' + dirText(ind.emaVote, '▲', '▼', '–'), ind.emaVote),
      chip('EMA200 ' + dirText(ind.ema200Vote, 'above', 'below', 'n/a'), ind.ema200Vote),
      chip('RSI ' + num(ind.rsi, 0), 0),
      chip('MACD ' + dirText(Math.sign(ind.macdHist ?? 0), '+', '−', '0'), Math.sign(ind.macdHist ?? 0)),
      chip('Supertrend ' + dirText(ind.supertrend, '▲', '▼', '–'), ind.supertrend),
      chip('Structure ' + dirText(ind.structure, 'HH/HL', 'LH/LL', 'mixed'), ind.structure),
      ...(s.htf || []).map((h) => chip(`${h.tf} ${dirText(h.dir, '▲', '▼', '–')}`, h.dir)),
    ].join('');
    const lv = (cls, label, v) => `<div class="lv ${cls}"><b>${v}</b><span>${label}</span></div>`;
    return `<article class="card sig ${s.type}" aria-label="${tf} signal">
      <div class="sig-head">
        <div><div class="tf">${tf}</div><div class="call ${s.type}">${s.type}</div></div>
        <div class="sig-meta">${meta}</div>
      </div>
      <div class="conf" title="Confidence"><i style="width:${Math.max(0, Math.min(100, s.confidence || 0))}%"></i></div>
      <div class="label">Confidence ${s.confidence ?? 0}% (needs ${c.minConfidence}%)</div>
      <div class="levels">
        ${lv('', 'Entry', active ? num(s.entry) : '--')}${lv('sl', 'Stop loss', active ? num(s.sl) : '--')}
        ${lv('tp', 'Take profit', active ? num(s.tp) : '--')}${lv('', 'Risk : reward', active ? '1 : ' + num(s.rr, 1) : '--')}
      </div>
      <div class="chips">${chips}</div>
      <ul class="reasons">${(s.reasons || []).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
    </article>`;
  }).join('');
}

function renderHistory() {
  const filter = $('#hist-filter').value;
  const items = history.filter((h) => filter === 'all' || h.tf === filter);
  const resolved = items.filter((h) => h.outcome);
  const tp = resolved.filter((h) => h.outcome === 'TP').length;
  const sl = resolved.filter((h) => h.outcome === 'SL').length;
  const net = resolved.reduce((s, h) => s + (h.pnl || 0), 0);
  const stat = (v, l) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
  $('#dash').innerHTML = stat(items.length, 'Signals') + stat(items.length - resolved.length, 'Open') +
    stat(resolved.length ? Math.round((100 * resolved.filter((h) => h.pnl > 0).length) / resolved.length) + '%' : '--', 'Win rate') +
    stat(tp, 'Hit TP') + stat(sl, 'Hit SL') + stat((net >= 0 ? '+' : '') + net.toFixed(2), 'Net $/oz');
  $('#history-list').innerHTML = items.length ? items.map((h) => `<li>
      <span class="h-type ${h.type}">${h.type}</span><span>${h.tf} · ${localDateTime(h.time)} · ${h.confidence}%</span>
      <span class="h-out ${h.outcome || 'OPEN'}">${h.outcome || 'OPEN'}${h.pnl != null ? ` ${h.pnl >= 0 ? '+' : ''}${h.pnl.toFixed(2)}` : ''}</span>
      <span class="h-sub">Entry ${num(h.entry)} · SL ${num(h.sl)} · TP ${num(h.tp)} · R:R 1:${num(h.rr, 1)}</span></li>`).join('')
    : '<li class="muted">No signals yet. New BUY / SELL signals are saved here automatically.</li>';
}

// ---------- backtest ----------
async function runBacktest() {
  const out = $('#bt-out'), btn = $('#bt-run');
  if (!connected()) { out.innerHTML = '<p class="warn">Connect a data source in Settings first.</p>'; return; }
  btn.disabled = true; out.innerHTML = '<p class="muted">Downloading real candles…</p>';
  try {
    let m1;
    if (settings.mode === 'server') {
      const r = await fetch(serverUrl('/api/candles'), { headers: serverHeaders(), cache: 'no-store' });
      m1 = parseTwelveData(await r.json());
    } else {
      m1 = lastM1 && Date.now() - lastM1[lastM1.length - 1].t < 5 * 60_000 ? lastM1 : await fetchM1(settings.apiKey);
    }
    out.innerHTML = '<p class="muted">Running…</p>';
    await new Promise((r) => setTimeout(r, 30));
    const bt = backtest(m1, cfg(), Date.now());
    const row = (name, s) => `<tr><td>${name}</td><td>${s.trades}</td><td>${s.winRate.toFixed(0)}%</td><td>${Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞'}</td><td>${s.netUsdPerOz >= 0 ? '+' : ''}${s.netUsdPerOz.toFixed(2)}</td><td>${s.maxDrawdown.toFixed(2)}</td></tr>`;
    out.innerHTML = `<p class="small muted">Sample: ${bt.bars.toLocaleString()} real M1 candles, ${localDateTime(bt.from)} → ${localDateTime(bt.to)}. Spread ${bt.spread} $/oz per trade. Min confidence ${cfg().minConfidence}%, R:R 1:${cfg().rewardRisk}.</p>
      <table class="bt"><thead><tr><th>TF</th><th>Trades</th><th>Win</th><th>PF</th><th>Net $/oz</th><th>Max DD</th></tr></thead><tbody>
      ${SCAN_TFS.map((tf) => row(tf, bt.perTF[tf])).join('')}${row('<b>All</b>', bt.total)}</tbody></table>
      <div class="verdict ${bt.verdict.level}">${esc(bt.verdict.text)}</div>
      <p class="small muted">PF = profit factor (gross wins ÷ gross losses). Results are per 1 oz. Past performance does not predict future results.</p>`;
  } catch (e) {
    out.innerHTML = `<p class="warn err">Backtest needs real data and it is unavailable: ${esc(e.message)}</p>`;
  } finally { btn.disabled = false; }
}

// ---------- notifications ----------
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function b64uToBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function localNotify(n) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker?.ready;
    if (reg) await reg.showNotification(n.title, { body: n.body, tag: n.tag, data: n.data, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png' });
    else new Notification(n.title, { body: n.body, tag: n.tag });
  } catch { /* ignore */ }
}

async function renderNotifStatus() {
  const el = $('#notif-status');
  $('#ios-hint').hidden = !(isIOS() && !isStandalone());
  if (!('Notification' in window)) { el.textContent = isIOS() ? 'Add the app to your Home Screen to enable notifications.' : 'This browser does not support notifications.'; return; }
  const perm = Notification.permission;
  let sub = null;
  try { sub = pushSupported() ? await (await navigator.serviceWorker.ready).pushManager.getSubscription() : null; } catch { /* */ }
  el.textContent = perm === 'denied' ? 'Notifications are blocked. Allow them in your phone settings for this app.'
    : perm !== 'granted' ? 'Notifications are off.'
    : settings.mode === 'server' ? (sub ? 'Push notifications on: alerts arrive even when the app is closed.' : 'Permission granted, but this device is not registered with your server yet. Tap Enable.')
    : 'Notifications on (Direct mode: alerts only while the app is open).';
}

async function enableNotifications() {
  const el = $('#notif-status');
  try {
    if (isIOS() && !isStandalone()) { $('#ios-hint').hidden = false; return; }
    if (!('Notification' in window)) throw new Error('Notifications are not supported here');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Permission was not granted');
    if (settings.mode === 'server') {
      if (!settings.serverUrl) throw new Error('Set your server URL first');
      if (!pushSupported()) throw new Error('Push is not supported in this browser');
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await (await fetch(serverUrl('/api/vapid'))).json();
      let sub = await reg.pushManager.getSubscription();
      if (sub) {
        const cur = sub.options?.applicationServerKey;
        const same = cur && btoa(String.fromCharCode(...new Uint8Array(cur))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === publicKey;
        if (!same) { await sub.unsubscribe(); sub = null; }
      }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(publicKey) });
      const r = await fetch(serverUrl('/api/subscribe'), { method: 'POST', headers: { 'Content-Type': 'application/json', ...serverHeaders() }, body: JSON.stringify({ subscription: sub.toJSON() }) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || 'Server rejected the subscription');
    }
    await renderNotifStatus();
  } catch (e) { el.textContent = 'Could not enable notifications: ' + e.message; }
}

async function testNotification() {
  const el = $('#notif-status');
  try {
    if (settings.mode === 'server' && settings.serverUrl) {
      const r = await fetch(serverUrl('/api/test-push'), { method: 'POST', headers: serverHeaders() });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'HTTP ' + r.status);
      el.textContent = b.sent ? `Test sent to ${b.sent} device(s).` : 'No registered devices yet. Tap Enable first.';
    } else {
      await localNotify({ title: 'AI Gold Trader test', body: 'Notifications are working.', tag: 'test', data: { url: './' } });
    }
  } catch (e) { el.textContent = 'Test failed: ' + e.message; }
}

// ---------- settings & navigation ----------
function fillSettings() {
  const f = $('#settings-form');
  for (const k of ['serverUrl', 'accessCode', 'apiKey', 'minConfidence', 'rewardRisk', 'spread']) f.elements[k].value = settings[k] ?? '';
  for (const r of f.querySelectorAll('input[name=mode]')) r.checked = r.value === settings.mode;
  syncModeFields();
}
function syncModeFields() {
  const mode = $('#settings-form').querySelector('input[name=mode]:checked')?.value || 'server';
  for (const el of document.querySelectorAll('[data-mode]')) el.hidden = el.dataset.mode !== mode;
}
function saveSettings(e) {
  e.preventDefault();
  const f = e.target;
  const clamp = (v, lo, hi, d) => (Number.isFinite(+v) && v !== '' ? Math.min(hi, Math.max(lo, +v)) : d);
  settings = {
    mode: f.querySelector('input[name=mode]:checked')?.value || 'server',
    serverUrl: f.elements.serverUrl.value.trim(), accessCode: f.elements.accessCode.value,
    apiKey: f.elements.apiKey.value.trim(),
    minConfidence: clamp(f.elements.minConfidence.value, 40, 95, DEFAULTS.minConfidence),
    rewardRisk: clamp(f.elements.rewardRisk.value, 1, 5, DEFAULTS.rewardRisk),
    spread: clamp(f.elements.spread.value, 0, 2, DEFAULTS.spread),
  };
  store.set('settings', settings);
  fillSettings();
  $('#save-msg').textContent = 'Saved.';
  setTimeout(() => ($('#save-msg').textContent = ''), 2500);
  current = { scan: null, data: null, config: null };
  refresh();
}

function show(view) {
  if (!['scanner', 'history', 'backtest', 'settings'].includes(view)) view = 'scanner';
  for (const s of document.querySelectorAll('.view')) s.hidden = s.dataset.view !== view;
  for (const b of document.querySelectorAll('.tabbar button')) b.classList.toggle('active', b.dataset.goto === view);
  if (location.hash !== '#' + view) history_replace('#' + view);
  window.scrollTo(0, 0);
}
function history_replace(h) { try { window.history.replaceState(null, '', h); } catch { location.hash = h; } }

function tick() {
  const left = Math.max(0, Math.round((nextAt - Date.now()) / 1000));
  $('#next-refresh').textContent = connected() && nextAt ? `Next refresh in ${left}s` : '';
  if (current.data) renderStatus();
}

function init() {
  $('#version').textContent = VERSION;
  fillSettings();
  document.addEventListener('click', (e) => { const g = e.target.closest('[data-goto]'); if (g) show(g.dataset.goto); });
  $('#settings-form').addEventListener('change', (e) => { if (e.target.name === 'mode') syncModeFields(); });
  $('#settings-form').addEventListener('submit', saveSettings);
  $('#refresh-btn').addEventListener('click', refresh);
  $('#bt-run').addEventListener('click', runBacktest);
  $('#hist-filter').addEventListener('change', renderHistory);
  $('#notif-enable').addEventListener('click', enableNotifications);
  $('#notif-test').addEventListener('click', testNotification);
  $('#clear-history').addEventListener('click', () => { if (confirm('Delete all saved signals on this device?')) { history = []; store.set('history', []); renderHistory(); } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() > nextAt - 5000) refresh(); });
  window.addEventListener('hashchange', () => show(location.hash.slice(1)));
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  show(location.hash.slice(1) || 'scanner');
  setInterval(tick, 1000);
  renderAll();
  refresh();
}

init();
