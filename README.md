# Telegram Data Assistant — Full Portfolio Suite

[![CI](https://github.com/ScriptSmith-star/telegram-data-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/ScriptSmith-star/telegram-data-assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/Tests-128%20unit%20%2B%208%20smoke-brightgreen)](#testing--verification)
[![npm audit](https://img.shields.io/badge/npm%20audit-0%20vulnerabilities-brightgreen)](SECURITY.md)

**Language:** English | [فارسی (README.fa.md)](README.fa.md)

**Telegram Data Assistant** (**Node.js 24+, TypeScript strict ESM, grammY, SQLite WAL**) — an offline-first private Telegram assistant for market/FX tracking, deduplicated alerts, scheduled digests, and CSV/TSV profiling.

> **Repository scope note:** The root repository is **Telegram Data Assistant**. The `projects/marketpulse-api/` and `projects/ledgerclean-etl/` subdirectories are **companion Python 3.11+ modules** added alongside the bot during initial development (kept in-repo for now because they share the same 18-asset contract and cross-module integration pipeline; they can be split into separate repositories later if desired). They are not separately approved production services without their own deployment review.

![Portfolio Animated Preview](docs/demo/demo-preview.gif)

> **Full HD Demo Video (1280×720, H.264, 33s):** [`docs/demo/telegram-data-assistant-demo.mp4`](docs/demo/telegram-data-assistant-demo.mp4) (reproducible via `make media` — rendered directly from live executed outputs).

## Components in This Repo

| # | Component | Role | Path | Stack | Automated Checks (Offline / Simulator) |
| :-: | :--- | :--- | :--- | :--- | :--- |
| **1** | **Telegram Data Assistant** | Core project | `/` (root) | Node 24+, TypeScript strict, grammY, SQLite WAL | `tsc`, ESLint, **71 Vitest**, **8/8 E2E smoke** |
| **2** | **MarketPulse API** | Companion module | [`projects/marketpulse-api/`](projects/marketpulse-api/README.md) | Python 3.11+, FastAPI, Pydantic v2, httpx, SQLite WAL | `ruff`, `mypy --strict`, **31 Pytest**, ASGI demo |
| **3** | **LedgerClean ETL** | Companion module | [`projects/ledgerclean-etl/`](projects/ledgerclean-etl/README.md) | Python 3.11+, Pydantic v2, SQLite star schema, inline SVG | `ruff`, `mypy --strict`, **26 Pytest**, CLI verify |
| **+** | **Integration & Security** | Verification | [`scripts/`](scripts/) | Python 3.11+ & Bash | Strict JSON ETL → API → Bot reconciliation (22 sample email tokens checked) + secret scanner + `pip-audit` |

> **Environment & readiness boundaries (read carefully):**
> - **Offline demo / portfolio showcase (`development`):** Every component runs locally with zero API keys; `PROVIDER=mock` labels all quotes/reports `(demo data)`.
> - **Controlled live staging (`staging`):** All three components **fail closed** identically to production (no simulator, mandatory credentials/salts, `PROVIDER=live` default, `mock` rejected, `https://` webhook + ≥32-byte `WEBHOOK_SECRET`). Run the manual real-Telegram checklist in [`docs/STAGING_AND_WEBHOOK.fa.md`](docs/STAGING_AND_WEBHOOK.fa.md) using dedicated test accounts and zero real customer data.
> - **Production (`production`):** Requires completing live staging verification first, plus host TLS/reverse-proxy configuration, monitoring/backups, and independent deployment review for the two companion Python modules if deployed.
> - **CI tests run against `MockTelegramTransport`, not the live Telegram Bot API or live CoinGecko/FX upstreams.**

## Documentation (Persian & English)

- **English:** [`README.md`](README.md) · [`SECURITY.md`](SECURITY.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`CHANGELOG.md`](CHANGELOG.md)
- **Persian (فارسی):** [`README.fa.md`](README.fa.md) · [راهنمای Staging، Webhook و بکاپ SQLite](docs/STAGING_AND_WEBHOOK.fa.md) · [نمای کلی پورتفولیو](docs/PORTFOLIO_OVERVIEW.fa.md) · [سناریوی دموی زنده](docs/DEMO_SCRIPT.fa.md) · [محدوده و تخمین زمان](docs/SCOPE_AND_ESTIMATES.fa.md) · [پیشنهاد فنی اختصاصی](docs/TECHNICAL_PROPOSAL.fa.md) · [چک‌لیست امنیت و کنترل کیفیت](docs/QUALITY_AND_SECURITY_CHECKLIST.fa.md)

---

## Features

| Area | Capabilities |
| :--- | :--- |
| **Access Control** | Owner bootstrap, private-by-default lockdown, single-use expiring invite codes (atomic redemption), access request workflow with inline Approve/Deny, block/unblock, owner/admin/user permission matrix enforced on commands **and** callbacks |
| **Market Data & Watchlist** | 8 crypto assets (BTC, ETH, SOL, TON, BNB, XRP, DOGE, ADA in USD) + 10 fiat currencies (USD plus EUR, GBP, JPY, CHF, CAD, AUD, TRY, AED, IRR per 1 USD — 18 total), Levenshtein typo suggestions, flexible `/convert`, watchlist (up to 20) with inline `[Refresh]` |
| **Resilient API Client** | 8s timeout, 2× exponential-backoff retries with jitter (honors `Retry-After`), 30s in-memory cache with concurrent request coalescing, circuit breaker (5 failures → open 60s), stale SQLite snapshot fallback with age badge |
| **Alerts & Deduplicated Outbox** | `once` and `repeat` modes (up to 20 active/user), anti-flapping re-arm (2 consecutive false checks + 15 min cooldown), already-true creation guard, 1h snooze, ≥5% 24h significant-move notices, SQLite outbox with `UNIQUE dedupe_key`, retry backoff (5s→15s→60s→5m→15m), 403/400 auto-mute, 2-min stuck-claim reclaim |
| **Reports & Daily Digests** | `/report [today|7d]` with min/max range, Unicode sparklines (`▁▂▄▆█`), top mover, and `[Export CSV]`; timezone-aware `/digest` (DST-safe via `Intl`, once per local day, 6h catch-up window, non-counting `/digest now` preview) |
| **CSV / TSV Import** | File upload (≤ 1 MB) or pasted CSV under `/import`; auto-detects delimiter (`,`, `;`, `\t`, `\|`), UTF-8 BOM, header row, US/EU decimals, ISO/DMY/MDY dates; reports missing values, duplicates, numeric stats, >3σ outliers; inline `[Download summary CSV]`, `[Show top values]`, `[Save to history]` |
| **Operations & Observability** | `/logs`, `/errors`, `/error <id>`, `/stats`, `/status`, `/broadcast` (with confirmation), `/simulate` (demo-only), `/health` HTTP endpoint (503 on DB error), daily retention job, pino JSON/pretty logs, graceful `SIGINT`/`SIGTERM` shutdown |
| **UX & Offline Testing** | HTML parse mode with strict escaping, 4096-char tag-balanced splitting, adaptive decimals, color+symbol accessibility (no color-only meaning), role-scoped `setMyCommands` menus, interactive CLI simulator, 63 vitest tests, end-to-end smoke script |

---

## Architecture

```mermaid
flowchart LR
  TG[Telegram Bot API] -->|Polling or Webhook| MW

  subgraph Bot["grammY Bot (src/bot)"]
    MW["Middleware Chain\n1. updateDedupe\n2. requestContext\n3. errorBoundary\n4. sequentialize (per chat)\n5. rateLimit (20/min)\n6. auth (RBAC)"]
    H["Commands & Callbacks\n/price /convert /watch /alert\n/report /digest /import /admin"]
    MW --> H
  end

  subgraph Services["Domain Services (src/services)"]
    SVC["access · alerts · digest\nimporter · notifications · events"]
    PROV["ResilientProvider\ncache · coalesce · retry · breaker"]
    MOCK[MockProvider]
    LIVE["LiveProvider\nCoinGecko + open.er-api"]
    PROV --> MOCK
    PROV --> LIVE
  end

  subgraph Jobs["Scheduler (src/jobs)"]
    SCH["croner (per-job mutex)\npricePoll · alertEval\ndigestJob · cleanup"]
    OBX["outboxWorker (2s)\nclaim · send · retry · dead"]
  end

  DB[(SQLite WAL\n/migrations)]
  HTTP["node:http\nGET /health\nPOST /webhook"]

  H --> SVC
  H --> PROV
  SVC --> DB
  SCH --> PROV
  SCH --> SVC
  OBX --> DB
  OBX -->|sendMessage| TG
  HTTP --> DB
  HTTP --> MW
```

---

## Quick Start

### 1. Offline Simulator (Zero Config, No Token)

```bash
npm install
npm run migrate
npm run simulate
```

> Tip: Running `npm run dev` without `BOT_TOKEN` set also starts the offline simulator automatically. Use `npm run simulate -- --db ./data/demo.db` to persist state across simulator restarts.

### 2. Real Telegram Bot

```bash
npm install
cp .env.example .env
# Edit .env and set BOT_TOKEN and OWNER_TELEGRAM_ID (and PROVIDER=live for live quotes)
npm run dev
```

For production (compiled JS):

```bash
npm run build
npm start
```

---

## Getting a Bot Token & Your Telegram ID

### Step-by-step via `@BotFather`

1. Open Telegram and search for **`@BotFather`** (verified account).
2. Send `/newbot`.
3. Enter a display name (e.g. `Data Assistant`).
4. Enter a unique username ending in `bot` (e.g. `acme_data_assistant_bot`).
5. Copy the HTTP API token (looks like `123456789:AAH...`) into `BOT_TOKEN` in `.env`.
6. **You do NOT need to run `/setcommands` in BotFather.** The bot automatically configures the default scope (`/start`, `/help`) on startup and sets per-user role-scoped command menus via `setMyCommands` (and clears them on `/block` or `/removeuser`).

### Finding your numeric `OWNER_TELEGRAM_ID`

1. Open **`@userinfobot`** or **`@RawDataBot`** on Telegram and send `/start`.
2. Copy the numeric `Id` (e.g. `412890123`) into `OWNER_TELEGRAM_ID` in `.env`.
3. On startup and first message, that ID is automatically bootstrapped as `role=owner, status=active`.

---

## Environment Variables

Validated at startup with `zod` (`src/config.ts`). See `.env.example`.

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `BOT_TOKEN` | — | Real bot only | Token from `@BotFather`. Omit to launch the offline simulator. |
| `OWNER_TELEGRAM_ID` | `100000001` (sim only) | When `BOT_TOKEN` is set | Numeric Telegram user ID of the bot owner. |
| `DATABASE_PATH` | `./data/bot.db` | No | Path to SQLite database file (parent directory auto-created). |
| `PROVIDER` | `mock` | No | `mock` (offline deterministic demo data) or `live` (CoinGecko + open.er-api.com). |
| `DEMO_MODE` | `true` | No | Enables `/simulate` when `PROVIDER=mock`. |
| `POLL_INTERVAL_SEC` | `60` | No | Price poll + alert evaluation cadence in seconds (`5`–`86400`). |
| `DEFAULT_TZ` | `UTC` | No | Default IANA timezone for new users (e.g. `Europe/Amsterdam`). |
| `LOG_LEVEL` | `info` | No | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, or `silent`. |
| `PORT` | `8080` | No | Port for `node:http` server serving `GET /health` (and webhook when enabled). |
| `WEBHOOK_URL` | — | Webhook only | Public HTTPS URL for Telegram updates (e.g. `https://bot.example.com/telegram/webhook`). |
| `WEBHOOK_SECRET` | — | When `WEBHOOK_URL` is set | Secret string (min 8 chars) validated against `x-telegram-bot-api-secret-token`. |

---

## Command Reference

### User Commands (Authorized Users)

| Command | Example | Description |
| :--- | :--- | :--- |
| `/start` | `/start` | Welcome message with `[Prices]`, `[My watchlist]`, `[Help]` (or access prompt for unknown users) |
| `/join` | `/join AB3K-9P2Q` | Redeem a single-use invite code |
| `/help` | `/help` | Grouped, role-aware command reference |
| `/price` | `/price BTC` | Latest price, 24h change %, source, timestamp, demo/stale labels |
| `/convert` | `/convert 0.5 BTC EUR` | Cross-rate conversion via USD (`1,000.50 usd eur`, `100 USD to EUR`, `1 000 usd eur`) |
| `/watch` | `/watch add BTC ETH EUR` | `add <SYM…>`, `remove <SYM>`, or `list` (with inline `[Refresh]`, max 20) |
| `/alert` | `/alert BTC > 70000` | Create price alert (`above\|below\|>\|<`, optional `repeat`, max 20 active) or `/alert delete <id>` |
| `/alerts` | `/alerts` | List alerts with state and inline `[Delete]` buttons |
| `/report` | `/report 7d` | Watchlist table, min/max range, sparkline, top mover, summary + `[Export CSV]` |
| `/digest` | `/digest time 08:30` | `on`, `off`, `time HH:MM`, or `now` (preview; does not consume daily quota) |
| `/tz` | `/tz Europe/Amsterdam` | Set IANA timezone (validated with `Intl`) |
| `/import` | `/import` | Instructions, or paste CSV on lines below `/import`; or upload `.csv`/`.tsv`/`.txt` ≤ 1 MB |
| `/history` | `/history` | Last 10 notifications and last 5 saved CSV imports |
| `/settings` | `/settings` | View and toggle daily digest and notifications inline |
| `/status` | `/status` | Uptime, provider state, last poll time, pending outbox, DB size (+ admin details) |

### Admin & Owner Commands

| Command | Scope | Description |
| :--- | :--- | :--- |
| `/users` | Admin | Paginated user list with role, status, last seen, inline Prev/Next |
| `/adduser <id> [role]` | Admin | Pre-authorize user (`admin` role requires owner) |
| `/removeuser <id>` | Admin | Delete user (and cascade their data); clears chat command menu |
| `/block <id>` / `/unblock <id>` | Admin | Revoke or restore access; updates chat command menu |
| `/promote <id>` / `/demote <id>` | Owner | Promote user to admin or demote admin to user |
| `/invite [role] [hours]` | Admin | Create single-use invite code (default `user`, `24` hours; `admin` requires owner) |
| `/requests` | Admin | List pending access requests with inline `[Approve]` / `[Deny]` |
| `/broadcast <text>` | Admin | Send to all active users via outbox (requires inline `[Confirm]`) |
| `/logs [n] [level] [type]` | Admin | Recent structured event log entries |
| `/errors` / `/error <id>` | Admin | Last 10 errors and full context for a given `ERR-XXXXXX` |
| `/stats` | Admin | Users, active alerts, sent today, outbox failures, 1h API error rate, cache hit rate |
| `/simulate …` | Admin (demo only) | `<SYM> <price>`, `fail [on\|off\|once]`, `boom`, `reset` |

### Example Conversations

```text
You: /price BTC
Bot: 💹 Bitcoin (BTC) (demo data)
     • Price: $65,000.00 USD
     • 24h change: 🟢 ▲ +1.42%
     • Source: demo (demo data)
     • As of: 2026-01-15 12:00 UTC

You: /convert 0.5 BTC EUR
Bot: 💱 Currency Conversion (demo data)
     0.50 BTC = 29,900.00 EUR
     Rate: 1 BTC = 59,800.00 EUR
```

### Screenshots (Captured Live from Offline Execution)

| Onboarding & RBAC | Quotes, Alerts & Reports |
| :---: | :---: |
| ![Welcome & Access Control](docs/screenshots/welcome.png) | ![Market Quotes & Alerts](docs/screenshots/report-and-alert.png) |

| CSV Auto-Profiling & Insights | Python Companion Suite (API + ETL) |
| :---: | :---: |
| ![CSV Summary](docs/screenshots/csv-summary.png) | ![Python API & ETL Suite](docs/screenshots/python-suite.png) |

| Error Handling, Health & Security Verification |
| :---: |
| ![Security, Errors & Health](docs/screenshots/security-errors-health.png) |

---

## Notification Deduplication & Outbox

All asynchronous notifications go through the `notifications` outbox table, enforced by a `UNIQUE` index on `dedupe_key` (`INSERT OR IGNORE`):

| Kind | `dedupe_key` Format |
| :--- | :--- |
| Price alert | `alert:<alertId>:<triggerSeq>` |
| Daily digest | `digest:<userId>:<YYYY-MM-DD in user tz>` |
| Significant move (≥ 5%) | `move:<userId>:<symbol>:<YYYY-MM-DD>:<5% bucket>` |
| Access request | `access_request:<telegramId>` (plus `:<adminId>` for additional admins) |
| Broadcast | `broadcast:<sha256_12(text)>:<minuteBucket>:<userId>` |
| Error alert (owner) | `error:<signature>:<10-min bucket>` |

Delivery guarantees:
- **Atomic alert trigger:** Updating `alerts.state = 'triggered'`, incrementing `trigger_seq`, and inserting the outbox row execute in a single SQLite transaction.
- **Claim & reclaim:** The outbox worker (every 2s) atomically claims due rows with a random `claim_token`. Any row left claimed for > 2 minutes (e.g. crash mid-send) is automatically reclaimed.
- **Retries & errors:** `429` honors Telegram's `retry_after`. `5xx` and network errors back off exponentially (`5s`, `15s`, `60s`, `5m`, `15m`) up to 6 attempts before moving to `dead`. `403` (blocked) and `400 chat not found` mark `dead` immediately and set `notifications_enabled = 0` (`user.unreachable`).
- **Retention job (daily 03:15 UTC):** Prunes `events > 30d`, `price_snapshots > 14d`, `processed_updates > 2d`, and `sent`/`dead` notifications `> 30d`.

---

## Error Handling & Event Logging

- Every handler exception is caught by `errorBoundary` (and global `bot.catch`), assigned a reference ID (`ERR-XXXXXX`), logged via `pino` with full stack trace and correlation ID, stored in `events`, and reported to the user **without** stack traces or internal details.
- The owner receives at most one outbox alert per 10 minutes per error signature.
- Every command execution, auth denial, job run, provider failure, outbox outcome, and admin action (`admin.*` audit trail) is recorded in `events`.
- `GET /health` returns JSON (`200` for `ok` or `degraded`, `503` when SQLite fails):

```json
{
  "status": "ok",
  "uptimeSec": 3621,
  "db": "ok",
  "provider": { "name": "mock", "state": "closed" },
  "lastPollAt": "2026-01-15T12:00:00.000Z",
  "outboxPending": 0,
  "outboxDead": 0
}
```

---

## Simulator REPL

Run `npm run simulate` (or `npm run simulate -- --db ./data/demo.db`):

| Meta-Command | Description |
| :--- | :--- |
| `/as <id> [name]` | Switch acting Telegram user (default: `OWNER_TELEGRAM_ID`) |
| `/click <n>` | Press the nth inline button on the last bot message sent to you |
| `/file <path>` | Upload a local file (e.g. `/file samples/sales.csv`) |
| `/time +<N><s\|m\|h\|d>` | Advance the injected clock and run jobs once (e.g. `/time +2h`) |
| `/jobs` | Force-run `pricePoll`, `alertEval`, `digest`, and `outbox` once |
| `/health` | Print the live `/health` JSON payload |
| `/whoami` | Print current acting user and simulated UTC time |
| `/quit` | Exit cleanly |

---

## Testing & Verification

Run all checks across **all three components** (128 unit/integration tests + 8/8 smoke + cross-module JSON reconciliation + `npm audit` + `pip-audit` + security scanner):

```bash
make verify
# or: bash scripts/verify-all.sh
```

Or run Telegram Data Assistant checks individually (Node 24+ required; CI runs on Node 24):

```bash
npm run typecheck   # TypeScript strict check (src, tests, scripts)
npm run lint        # ESLint with typescript-eslint type-checked rules
npm run build       # Emit dist/ (also exercises compiled lock module in subprocess test)
npm test            # Vitest suite (71 tests across 10 files, temp SQLite DB per test, fake clock, offline)
npm run smoke       # Full 8-step end-to-end demo script + restart persistence check
npm audit           # Dependency audit (0 vulnerabilities)
```

For the two companion modules independently, see [`projects/marketpulse-api/README.md`](projects/marketpulse-api/README.md) and [`projects/ledgerclean-etl/README.md`](projects/ledgerclean-etl/README.md).

---

## Extending the Bot

### Adding a New Command

1. Create `src/bot/commands/<name>.ts` exporting `register<Name>Commands(bot: Bot<BotContext>)`.
2. Register it in `src/bot/createBot.ts` before `registerCallbacks(bot)` and the catch-all `bot.on('message')`.
3. Add its entry to `USER_COMMANDS` or `ADMIN_COMMANDS` in `src/bot/menu.ts` and `messages.help` in `src/bot/messages.ts`.
4. Add a test using `createBot` + `MockTelegramTransport`.

### Adding a New Market Data Provider

1. Implement `MarketProvider` (`readonly name: string` and `getQuotes(symbols: string[]): Promise<QuoteResult>`) in `src/services/market/<name>Provider.ts`.
2. Pass it to `createBot({ provider: new MyProvider(), ... })` or wire a new enum value into `PROVIDER` in `src/config.ts` and `src/bot/createBot.ts`. It automatically inherits caching, coalescing, timeouts, retries, circuit breaking, and stale snapshot fallback from `ResilientMarketProvider`.

---

## Deployment

- **Hosting:** Requires a **long-running single-instance process** with a persistent disk volume for SQLite (e.g. Railway, Render, Fly.io, or a VPS). Not suitable for ephemeral serverless functions without replacing SQLite and the scheduler.
- **Why single instance only?** SQLite uses a local file, Telegram long polling allows only one active `getUpdates` consumer per bot token, and the rate limiter / quote cache / import session cache live in process memory.
- **Polling vs. Webhook:**
  - **Long polling (default):** Leave `WEBHOOK_URL` unset. Zero inbound TLS setup required.
  - **Webhook:** Put the container behind an HTTPS reverse proxy (Caddy/Nginx/Cloudflare) forwarding to `PORT`, and set `WEBHOOK_URL` + `WEBHOOK_SECRET`. The server checks `x-telegram-bot-api-secret-token` using `crypto.timingSafeEqual`.

### Docker

```bash
cp .env.example .env
# The Docker image runs with NODE_ENV=production (fail-closed).
# In .env, set:
#   BOT_TOKEN=<token-from-botfather>
#   OWNER_TELEGRAM_ID=<your-numeric-telegram-id>
#   PROVIDER=live
#   DEMO_MODE=false
# (And if using webhooks: WEBHOOK_URL=https://... and WEBHOOK_SECRET=<openssl rand -hex 32>)
docker compose up -d --build
curl http://localhost:8080/health
```

---

## 5-Minute Client Demo Script

Start the simulator with a persistent file (so step 8 tests a real restart):

```bash
rm -f /tmp/client-demo.db*
npm run simulate -- --db /tmp/client-demo.db
```

1. **Private access & approval:**
   ```text
   /as 222222222 Alice
   /start
   /price BTC
   /click 1
   /as 100000001 Owner
   /click 1
   /as 222222222 Alice
   /start
   ```
2. **Market quotes, FX & watchlist:**
   ```text
   /price BTC
   /convert 0.5 BTC EUR
   /watch add BTC ETH EUR
   /watch list
   /click 1
   ```
3. **Exact-once price alert:**
   ```text
   /as 100000001 Owner
   /simulate BTC 65000
   /as 222222222 Alice
   /alert BTC > 66000
   /as 100000001 Owner
   /simulate BTC 67500
   /jobs
   /jobs
   /as 222222222 Alice
   /alerts
   ```
   *(Alert arrives once, stays silent on repeated `/jobs` polls, and transitions to `disabled`.)*
4. **Report CSV export & digest preview:**
   ```text
   /report today
   /click 1
   /digest now
   ```
5. **CSV import & insights:**
   ```text
   /file samples/sales.csv
   /click 1
   /click 3
   /history
   ```
6. **Error handling & admin inspection:**
   *(Show stale fallback vs. missing-asset outage vs. unhandled exception:)*
   ```text
   /as 100000001 Owner
   /simulate fail
   /price ADA
   /simulate boom
   /simulate reset
   /errors
   /error <ERR-ID from above>
   ```
7. **Admin tooling & health:**
   ```text
   /invite user 12
   /as 333333333 Bob
   /join <CODE>
   /as 100000001 Owner
   /users
   /block 333333333
   /as 333333333 Bob
   /help
   /as 100000001 Owner
   /logs 10
   /stats
   /health
   /quit
   ```
8. **Restart persistence (no duplicate notifications):**
   ```bash
   npm run simulate -- --db /tmp/client-demo.db
   ```
   Run `/jobs` and `/users` — zero notifications are resent, and Alice, Bob (blocked), watchlist, alerts, and saved import history are all intact.

---

## Honest Limitations

1. **At-least-once delivery window:** Network delivery to Telegram cannot share a transaction with SQLite. The worker marks `status = 'sent'` and stores `telegram_message_id` synchronously on the same tick immediately after `sendMessage` returns, keeping the duplicate window to a narrow crash-right-after-API-success interval.
2. **Single-instance deployment:** Designed for one Node.js process backed by a persistent SQLite volume (in-memory token bucket, quote cache, and temporary import sessions are not shared across replicas; long polling also requires a single active consumer). An atomic `<DATABASE_PATH>.lock` PID file blocks accidental duplicate instances on the same DB. Use `npm run backup -- backup <src.db> <dst.db>` (SQLite Online Backup API + `PRAGMA integrity_check`) for WAL-safe backups; see [`docs/STAGING_AND_WEBHOOK.fa.md`](docs/STAGING_AND_WEBHOOK.fa.md) for restore steps.
3. **Simulator vs. live Telegram CI:** Automated CI tests exercise `MockTelegramTransport` rather than the live Telegram Bot API. Run the staging checklist in [`docs/STAGING_AND_WEBHOOK.fa.md`](docs/STAGING_AND_WEBHOOK.fa.md) with a dedicated test bot and synthetic data before production rollout.
4. **Free upstream API limits:** CoinGecko's public endpoint and `open.er-api.com` have rate limits and occasional outages. The 30s cache, request coalescing, retries, circuit breaker, and stale snapshot fallback cushion these, but heavy polling should keep `POLL_INTERVAL_SEC >= 60`.
5. **Ephemeral CSV import sessions:** Raw uploaded CSV files are never written to disk or SQLite. Parsed summaries stay in a bounded in-memory cache (100 entries, 2h TTL) for interactive button actions until the user taps **Save to history** (which persists only the JSON summary).
6. **Local `better-sqlite3` build:** On environments without a matching prebuilt binary, `npm install` compiles SQLite via `node-gyp` (requires Python 3 + C++ toolchain, included in the `Dockerfile` builder stage).
