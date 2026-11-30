# AI Gold Trader

A signal-only XAUUSD (spot gold) scanner. It installs on iPhone and Android as a web app (PWA) and scans
the **M1, M5 and M15** timeframes. For each one it shows **BUY / SELL / WAIT**, with entry, stop loss,
take profit, risk-to-reward, trend direction and a confidence score.
It sends **push notifications** for new signals and keeps a **signal history**.

> **SIGNAL ONLY.** The app never places trades, never connects to MT5 or a broker, and never asks
> for trading-account credentials. The signals are **not proven profitable**. Use the Backtest tab
> and `npm run backtest` on long history before trusting them. This is not financial advice.

## How it works

```
 ┌───────────────────┐  every 2 min   ┌────────────────────┐   1 credit   ┌───────────────┐
 │ Cloudflare Worker │ ─────────────► │ Twelve Data API    │ ◄─────────── │ real XAU/USD  │
 │  (free plan)      │ ◄───────────── │ XAU/USD 1-min bars │              │ 1-min candles │
 │  scan + history   │                └────────────────────┘              └───────────────┘
 │  Web Push sender  │ ── push ──► iPhone / Android (even when the app is closed)
 └────────┬──────────┘
          │ /api/state
 ┌────────▼──────────┐
 │ PWA on GitHub     │  Scanner · History/Dashboard · Backtest · Settings
 │ Pages (free)      │
 └───────────────────┘
```

* **Data:** Twelve Data `XAU/USD` 1-minute candles. M5, M15 and H1 are built from them.
  If the feed fails, the app shows **Data unavailable** and never invents a price. It shows **Delayed**
  when the newest candle is more than 3 minutes old, and **Market closed** on weekends and during
  the daily 17:00–18:00 New York break. Every screen shows the source, the last candle time and the update time.
* **Signal rules** (`web/engine/signals.js`, closed candles only):
  * **Trend votes:** EMA20/50 stack, Supertrend(10,3), market structure (HH/HL vs LH/LL from
    3-bar fractals) and price vs EMA200. At least 3 of the 4 must agree.
  * **Entry trigger:** a MACD histogram cross, an EMA20 pullback rejection or a Supertrend flip.
  * **RSI filter:** 45–70 for BUY, 30–55 for SELL.
  * **Multi-timeframe confirmation:** M1 needs M5/M15, M5 needs M15/H1, M15 needs H1. A higher
    timeframe must not oppose the trade, and at least one must agree.
  * **Confidence (0–100):** a weighted score of all of the above. The default threshold is 65%.
  * **Stop loss:** beyond the last swing, limited to 1–3 ATR and never less than 3× the spread.
    **Take profit** = 2× the risk (adjustable).
* **Notifications:** one push per signal ID (`TF-SIDE-time`). Sent IDs are stored, so a signal is never
  notified twice. The notification tag also collapses duplicates on the phone.

## What you need (all free)

| Service | Needed for | Cost / limits |
|---|---|---|
| GitHub (this repo, public) | Hosting the app on GitHub Pages | Free |
| [Twelve Data](https://twelvedata.com/pricing) API key | Real XAU/USD prices | Free "Basic" plan: 800 credits/day, 8/minute. The server uses about 690/day on trading days and 0 on weekends. |
| [Cloudflare](https://dash.cloudflare.com/sign-up) account | Push server that scans while the app is closed | Workers free plan: 100k requests/day, cron triggers, KV storage (1,000 writes/day; this uses about 720). |

No paid service is needed. If you exceed a free limit, the service refuses requests until the next
day; nothing is billed unless you upgrade a plan yourself.

Two modes in **Settings**:
* **Server mode (recommended):** the app reads from your Cloudflare Worker. Push notifications work even
  when the app is closed.
* **Direct mode (no Cloudflare):** enter your Twelve Data key in the app. It scans only while the app
  is open, every 2 minutes, and alerts only while the app is open.
  Use a different key from the server's if you run both, so they don't share the 800-credit limit.

## Deploy from your iPhone

### 1. Publish the app (GitHub Pages)
1. In Safari, open `https://github.com/icad32/ai-gold-trader/settings/pages`.
2. Under **Build and deployment → Source**, choose **GitHub Actions**.
3. Open the **Actions** tab. The *Test and deploy app to GitHub Pages* run starts on every push to `main`.
   If you don't see a run, open the workflow and tap **Run workflow**.
4. When it shows a green tick, the app is live at **https://icad32.github.io/ai-gold-trader/**

### 2. Get a free Twelve Data key
Sign up at https://twelvedata.com, open **Dashboard → API Keys** and copy the key.

### 3. Deploy the push server (Cloudflare Worker)
1. Sign up at https://dash.cloudflare.com, then open **Workers & Pages** once. This creates your free
   `*.workers.dev` subdomain.
2. Copy your **Account ID** from the right side of the Workers & Pages overview page.
3. Go to **My Profile → API Tokens → Create Token** and use the template **Edit Cloudflare Workers**.
   It includes *Workers KV Storage: Edit*. Create it and copy the token.
4. On GitHub, open `https://github.com/icad32/ai-gold-trader/settings/secrets/actions` and add these
   **repository secrets**:
   * `CLOUDFLARE_API_TOKEN`: the token from step 3
   * `CLOUDFLARE_ACCOUNT_ID`: the Account ID from step 2
   * `TWELVEDATA_API_KEY`: your Twelve Data key
   * `ACCESS_CODE` (optional, recommended): any PIN. The app must send it to read your signals.
5. Go to **Actions → Deploy notification server (Cloudflare Worker) → Run workflow**.
   When it finishes, the run summary shows your **Server URL**, e.g. `https://ai-gold-trader.<you>.workers.dev`.

### 4. Install on iPhone and turn on notifications
1. Open **https://icad32.github.io/ai-gold-trader/** in **Safari**.
2. Tap **Share → Add to Home Screen → Add**.
3. Open **Gold Trader** from the Home Screen icon. Notifications only work from the installed app,
   on iOS 16.4 or later.
4. Go to **Settings**, choose **Server**, paste the Server URL (and access code) and tap **Save**.
5. Tap **Enable notifications → Allow**, then **Send test**. A test notification should arrive.

**Android (Chrome):** open the URL, tap **⋮ → Install app**, then follow steps 4–5.

## Backtesting (required before trusting any signal)

* **In the app:** Backtest tab. It runs the exact live rules on the last ~5,000 real M1 candles
  (3–4 trading days). That is far too small to prove anything, and the app says so: it shows
  "insufficient" below 100 trades.
* **On years of data:** export M1 bars from MT5 (Ctrl+U → Bars → XAUUSD, M1 → Request → Export Bars), then:

  ```bash
  npm install
  node tools/backtest-csv.mjs XAUUSD_M1.csv --spread 0.30
  ```

  This prints in-sample (first 70%) and **out-of-sample (last 30%)** results separately. Look for
  a profit factor above 1.2 on out-of-sample data with 100+ trades before treating the signals as having an edge.

The engine has been checked for look-ahead bias. On random price data it loses roughly the spread per
trade, which is what a strategy with no edge should do (see `tests/signals.test.mjs`).

## Development

```bash
npm install
npm test          # 38 unit/integration tests (indicators, signals, data, web push, worker)
npm run e2e       # 11 browser checks at iPhone size (needs Playwright + Chromium)
npm run serve     # http://localhost:8080
```

| Path | What it is |
|---|---|
| `web/` | The PWA (no build step). Deployed to GitHub Pages as-is. |
| `web/engine/` | Indicators, signal engine, data feed, backtest and history. Shared by the app and the worker. |
| `worker/` | Cloudflare Worker: cron scan, Web Push (RFC 8291/8292 with WebCrypto, no libraries), API. |
| `tools/backtest-csv.mjs` | Long backtest on an MT5/TradingView CSV export. |
| `tests/` | `node --test` suites and the Playwright e2e test. Synthetic prices exist **only** in tests. |

Server settings live in `worker/wrangler.toml` under `[vars]`: `MIN_CONFIDENCE`, `REWARD_RISK`, `SPREAD`, `BARS`.

### Known limits
* The Twelve Data free feed is the only price source. Its prices can differ slightly from your
  broker's MT5 quotes, so check levels against your own chart.
* Cloudflare free cron runs every 2 minutes, so an M1 signal can reach you up to about 2–3 minutes after its candle closes.
* Cloudflare's free plan limits CPU time per run. A warm scan of 5,000 candles takes about 2–3 ms. If the worker
  log ever shows "Exceeded CPU time limit", lower `BARS` (for example to `3000`) and redeploy.
* iPhone push requires iOS 16.4+ and the Home Screen app. Safari tabs cannot receive push.
