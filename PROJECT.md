# Project: IN-PULSE — Real-Time NSE/BSE Intraday Trading Insights & Tracking Terminal

## Vision & Constraints
A real-time, trader-grade NSE/BSE intraday tracking, analytics, and insights web application running locally on a single origin (`http://127.0.0.1:8000`).
- **Source of Truth for User Request**: `/home/antigravity/.agents/teamwork/ORIGINAL_REQUEST.md`
- **Data Honesty & Provenance Mandate**: Every API response, WebSocket frame, and UI badge carries explicit provenance metadata (`source`, `is_live`, `market_state`, `as_of_timestamp_ist`, `latency_ms`, `stale`, `fallback_reason`). Never label delayed, cached, replayed, or simulated data as live.
- **Regulatory Disclaimer**: Prominent educational/analytical disclaimer — not SEBI-registered investment advice; paper trading only (no real broker order execution).
- **Verified Live Data Behavior (probed Tue 2026-12-29 ~11:55 IST)**:
  - **NSE Direct (HTTP/1.1 + browser headers + CookieJar warmup on `https://www.nseindia.com`)**: LIVE 200 OK across `/api/marketStatus`, `/api/allIndices` (139 indices + A/D breadth), `/api/live-analysis-variations?index=gainers|loosers`, `/api/live-analysis-volume-gainers`, `/api/live-analysis-most-active-securities?index=volume`, `/api/fiidiiTradeReact`, `/api/market-turnover`, `/api/chart-databyindex-dynamic` (IST-as-UTC `-19800s` quirk), `/api/NextApi/apiClient/indexTrackerApi?functionName=getIndexData&&index=...`, and `/api/NextApi/apiClient/GetQuoteApi?functionName=getSymbolData&marketType=N&series=EQ&symbol=...` (5-level live `orderBook`, VWAP `averagePrice`, delivery %, impact cost, volatility). *Note*: HTTP/2 (`curl`) gets 403; legacy `/api/equity-stockIndices`, `/api/option-chain-indices`, `/api/search/autocomplete` return 404; `/api/quote-equity` returns 403.
  - **BSE Direct (`api.bseindia.com`)**: Returns 403 Akamai `Access Denied` from this sandbox even after warmup. Keep circuit-broken client for residential-IP compatibility, gracefully falling back to Yahoo Finance `^BSESN` / `*.BO`.
  - **Yahoo Finance (`query1.finance.yahoo.com/v8/finance/chart/...` with browser User-Agent)**: 200 OK (~47–61 ms). **CRITICAL**: `.NS` / `^NSEI` / `^NSEBANK` are **near-real-time (~1s lag)**; `^BSESN` / `*.BO` are **~15 min delayed** (must be explicitly badged as `15m delayed` / `YAHOO_FALLBACK`, `is_live: false`, and NSE/BSE spreads must flag `DELAYED_COMPARISON` when `|ts_nse - ts_bse| > 5s`).

## Architecture
```text
[NSE NextApi HTTP/1.1]  [BSE Direct (cb)]  [Yahoo .NS (~1s) / .BO (15m delayed)]
          \                    |                    /
           v                   v                   v
  [Ingestion & Resilience: TokenBucket | TTLCache | CircuitBreaker | MarketClock]
  [Fallback Engines: AnchoredReplayEngine (OU/U-curve) | ScenarioSimEngine]
                               |
                               v
         [MarketDataHub — single shared asyncio task + 250-500ms coalescer]
            /                  |                  \
           v                   v                   v
  [Analytics Engine]   [Alert & Paper Engines]  [SQLite WAL (data/terminal.db)]
  (13 TA indicators,   (edge-triggered alerts,   (9 tables + cached snapshots)
   Bias -100..+100,     auto SL/Tgt, MTM P&L,
   7 setups, Charges)   CSV export)
            \                  |                  /
             v                 v                 v
       [FastAPI :8000 — REST /api/* + WS /ws/stream + SPA frontend/dist]
                               |
                               v
  [React 19 + Vite + TS + Tailwind v4 + TradingView lightweight-charts v5.4.0]
  [Views: 1 Pulse | 2 Terminal | 3 Scanner & Signals | 4 Risk/Alerts/Paper | 5 Data/Settings]
```

### Tech Stack
- **Backend**: Python 3.12 (`.venv`), FastAPI, Uvicorn (`wsproto`), Pydantic v2, `httpx` + stdlib `urllib` HTTP/1.1 NSE session client, stdlib `sqlite3` (WAL mode), stdlib `zoneinfo` (`Asia/Kolkata` + `tzdata`), pure-Python quantitative math (zero pandas/numpy bloat).
- **Frontend**: React 19, Vite, TypeScript (`^5.8` pinned for ecosystem stability, verified with `tsc --noEmit`), Tailwind CSS v4 (`@tailwindcss/vite`), TradingView `lightweight-charts` `5.4.0`, `lucide-react`.
- **Note on `lightweight-charts` v5.4.0**: Use `chart.addSeries(CandlestickSeries, options, paneIndex)`, `createSeriesMarkers(series, markers)`, `+19800s` IST display shift ONLY in chart adapter (keep API bars true UTC epoch seconds), `chart.remove()` on unmount, retain `attributionLogo` (Apache-2.0).

## Feature Inventory
Every feature is assigned to a milestone (none unassigned).

| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| 1 | Project Scaffold & Frozen Contracts | `.venv`, `pyproject.toml`, `backend/config.py`, `backend/schemas.py`, `frontend/package.json`, `contracts.ts`, `start.sh` | M0 | Survey E3 |
| 2 | Verified 43-Stock Universe & Aliases | 43 liquid NSE/BSE equities w/ exact verified BSE scrip codes, sectors, `is_fno` (`TMPV`/`500570`, `TMCV`/`544569`, `ETERNAL`/`543320`, legacy alias `TATAMOTORS`→`TMPV`) | M0 | Survey E2 |
| 3 | Provenance Envelope & Honesty Invariant | Mandatory `meta` (`source`, `is_live`, `market_state`, `as_of_timestamp_ist/utc`, `latency_ms`, `stale`, `fallback_reason`, `disclaimer`); strict validator forbidding `is_live=true` on fallback/replay/sim/closed/stale | M0 | Survey E2/E3 |
| 4 | IST Market Session Clock (CAS 2.0) | `Asia/Kolkata` state machine (`PRE_OPEN` Sep 2026 sub-phases, `OPEN` `09:15–15:30`, `CLOSING` CAS 2.0 `15:30–16:00`, `CLOSED`, `HOLIDAY`, `WEEKEND`), 2025–2027 holiday calendars, Muhurat support, countdown | M1 | Survey E2 |
| 5 | Resilience Guards | Per-host `TokenBucketRateLimiter`, per-endpoint `TTLCache`, exponential-backoff `CircuitBreaker` (`CLOSED→OPEN→HALF_OPEN→CLOSED`) | M1 | Survey E3 |
| 6 | Live NSE Session Client (HTTP/1.1) | Cookie warmup + `/api/marketStatus`, `/api/allIndices`, gainers/loosers, volume gainers, most active, FII/DII flows, turnover, `chart-databyindex-dynamic` (`-19800s` fix), `NextApi` `GetQuoteApi` (5-level orderBook + VWAP + delivery %) | M1 | Survey E1 |
| 7 | BSE Circuit-Broken Client + Yahoo Fallback | `bse_client.py` (circuit-broken direct attempt) + `yahoo_client.py` (browser UA; `.NS`/`^NSEI`/`^NSEBANK` near-RT ~1s bars, `.BO`/`^BSESN` explicitly badged `15m delayed`) | M1 | Survey E1 |
| 8 | Anchored Replay & Scenario Simulation | Seeded OU/Brownian + U-curve volume replay anchored to real last-close; 4 scenarios (`TREND_UP`, `TREND_DOWN`, `VOLATILE_REVERSAL`, `RANGEBOUND_CHOP`); play/pause/reset/1x-2x-5x-10x speed | M1 | Survey E2/E3 |
| 9 | Shared MarketDataHub & Coalescer | Single `asyncio.Task` polling/tick hub, `AUTO`/`LIVE_ONLY`/`REPLAY`/`SIMULATION` modes, 250–500ms coalesced event broadcast, NSE+Yahoo hybrid merge | M1 | Survey E1/E3 |
| 10 | 13 Pure-Python Technical Indicators | VWAP+±1σ/2σ (09:15 IST reset), EMA(9/21/50/200), SMA(20), RSI(14 Wilder), MACD(12,26,9), BB(20,2)+%B+Squeeze, ATR(14 Wilder), Supertrend(10,3), ADX(14)+DI±, Floor Pivots+CPR, ORB(15m/30m), time-of-day RVOL+spikes, no-lookahead Fractal Swing S/R | M2 | Survey E2 |
| 11 | Composite Bias Score & 7 Setup Detectors | Weighted `-100..+100` score w/ 5-factor breakdown & warmup renormalization; 5 regimes; 7 setups (`VWAP_RECLAIM`/`REJECTION`, `ORB_BREAKOUT`, `EMA_9_21_CROSS`, `SUPERTREND_FLIP`, `RSI_BOUNCE_DIV`, `BB_SQUEEZE_BREAKOUT`, `CPR_BREAKOUT`); confidence, SL/T1/T2/R:R, invalidation, rationale, 20m dedup, lifecycle resolution | M2 | Survey E2 |
| 12 | Position Sizer, Indian Charges & Spread Cost | Exact Dec 2026 NSE/BSE intraday statutory charges (BSE `0.00375%`→`0.00300%` on Jan 1, 2027), brokerage cap, STT sell-only, stamp buy-only, GST 18% excl. STT/stamp, breakeven move, net P&L, R-multiple, cost-viable NSE/BSE spread check | M2 | Survey E2/E3 |
| 13 | SQLite WAL Persistence | `data/terminal.db` (9 tables: watchlists, watchlist_items, alert_rules, triggered_alerts, signals, candles, paper_orders, paper_positions, app_settings) + idempotent schema init + snapshot persistence | M3 | Survey E3 |
| 14 | Alert Rules Engine | Edge-triggered rules (`PRICE`, `PCT_CHG`, `RSI`, `RVOL`, `VWAP_CROSS`, `BIAS`, `SIGNAL`, `SPREAD`), cooldown dedup, ack, persistence | M3 | Survey E2/E3 |
| 15 | Paper Trading & Journal Engine | Simulated Buy/Sell at live LTP, live MTM P&L, server-side SL/Target auto-squareoff, realized/unrealized P&L, charges, win rate, profit factor, expectancy, drawdown, per-trade return/vol ratio, CSV export | M3 | Survey E2/E3 |
| 16 | FastAPI REST API + WebSocket `/ws/stream` | Full REST surface (market, workspace, system, health) + multiplexed `/ws/stream` (`tick_batch`, `candle_update`, `breadth`, `signals`, `alert_triggered`, `paper_update`, `status`, 15s `heartbeat`), SPA static serving | M3 | Survey E3 |
| 17 | Market Overview / Pulse View (UI) | Pinned index ribbon, honest provenance badge, IST market countdown, GIFT Nifty, FII/DII flows, Breadth A/D gauge, Sector Heatmap, Top Gainers/Losers/Volume Shockers, NSE/BSE Spread table (flags `DELAYED_COMPARISON`) | M4 | Survey E1/E2/E3 |
| 18 | Live Intraday Terminal View (UI) | `lightweight-charts` v5.4.0 candles+volume+RSI/MACD panes, overlays (VWAP+bands, EMA 9/21/50, Supertrend, BB, ORB, CPR), live signal markers, 5-level Order Book Depth panel, Delivery %, Bias Gauge + 5-Factor Bars + Setup Card + Quick Paper/Risk launch | M4 | Survey E1/E2/E3 |
| 19 | Intraday Scanner & Signals View (UI) | Sortable/filterable screener table across tracked universe, filter chips, click-to-chart navigation, Signal Feed timeline w/ outcome badges & hit-rate summary | M4 | Survey E2/E3 |
| 20 | Risk, Alerts & Paper Journal View (UI) | Alert rule CRUD + triggered log + toast notifications; Position Size & Indian Charges Calculator; Paper Trading blotter + live MTM + CSV export | M4 | Survey E2/E3 |
| 21 | Data Source / Settings & Controls View (UI) | `AUTO`/`LIVE_ONLY`/`REPLAY`/`SIMULATION` switcher, replay play/pause/reset/speed/scenario controls, Provider Health Matrix (circuit states/latencies), Universe & Watchlist CRUD, Fee Profile, SEBI disclaimer | M4 | Survey E2/E3 |
| 22 | Dual-Track E2E Test Suite (Tiers 1–4) | Requirement-driven opaque-box tests (unit, API integration, WS streaming, Playwright headless Chromium E2E + screenshot QA + zero console error assertion) | E2E Track → M5 | Survey E3 |
| 23 | Tier 5 Adversarial Coverage & Final Audit | Source-aware adversarial edge-case hardening, visual inspection (`1440×900` & `1024×768`), whole-project Forensic Audit | M5 | Project Pattern |

## Milestones
| # | Name | Scope | Dependencies | Status |
|---|------|-------|-------------|--------|
| M0 | Scaffold & Frozen Contracts | `pyproject.toml`, `.venv`, `config.py`, `schemas.py`, `frontend/` scaffold, `contracts.ts`, `start.sh` | Survey complete | PLANNED |
| M1 | Ingestion & Resilience Hub | `backend/ingestion/*` + unit tests | M0 | PLANNED |
| M2 | Quantitative Analytics & Charges | `backend/analytics/*` + unit tests | M0 | PLANNED |
| M3 | Persistence, Services, REST & WS | `backend/db.py`, `backend/services/*`, `backend/api/*`, `backend/main.py` + integration tests | M1, M2 | PLANNED |
| M4 | Trader-Grade Dark Terminal UI | `frontend/src/*` (build green, fixture-capable) | M0 | PLANNED |
| E2E | E2E Testing Track | `TEST_INFRA.md`, opaque-box Tier 1–4 suite (`tests/e2e/*`), `TEST_READY.md` | M0 contracts (runs against live server once M3+M4 ready) | PLANNED |
| M5 | Final Integration, E2E Pass & Tier 5 Hardening | Phase 1: pass 100% Tiers 1–4 + Playwright visual QA; Phase 2: Tier 5 adversarial + final whole-project audit | M3, M4, E2E | PLANNED |

## Interface Contracts

### Data Provenance (`meta` on every REST/WS response)
```json
{
  "source": "NSE_LIVE | BSE_LIVE | YAHOO_FALLBACK | HISTORICAL_REPLAY | SIMULATION",
  "exchange": "NSE | BSE | MIXED",
  "is_live": false,
  "delay_minutes": 0,
  "market_state": "PRE_OPEN | OPEN | CLOSING | CLOSED | HOLIDAY | WEEKEND",
  "market_sub_phase": "CONTINUOUS | CAS_AUCTION | ...",
  "as_of_timestamp_ist": "2026-12-29T12:00:00+05:30",
  "as_of_timestamp_utc": "2026-12-29T06:30:00Z",
  "latency_ms": 84,
  "stale": false,
  "fallback_reason": null,
  "disclaimer": "Educational & analytical insights only. Not SEBI-registered investment advice."
}
```
Invariant: `is_live == True` IFF `source in ("NSE_LIVE", "BSE_LIVE") and market_state == "OPEN" and stale == False and delay_minutes == 0`.

### Timestamps
- Candle bar `time`: **UTC epoch seconds** (`int`) on REST/WS. Frontend chart adapter adds `+19800` **only for chart axis display**.
- Envelope/event timestamps: UTC epoch milliseconds (`int`) + ISO-8601 IST string where shown.
- NSE `chart-databyindex-dynamic` emits IST-as-UTC fake epoch ms → subtract `19800`s immediately in `nse_client.py`.

### REST Endpoints
- `GET /api/health`
- `GET /api/snapshot` (bootstrap: indices, gift_nifty, fii_dii, breadth, sectors, top_gainers, top_losers, volume_shockers, most_active, quotes, spreads, signals[:30], active_alerts[:20], status, meta)
- `GET /api/quotes?exchange=NSE&symbols=...`
- `GET /api/quote-detail?symbol=RELIANCE&exchange=NSE` (includes 5-level `order_book`, VWAP, delivery %, impact cost, volatility when available)
- `GET /api/candles?symbol=RELIANCE&exchange=NSE&tf=5m&limit=300` (bars, overlays, indicators, insight, meta)
- `GET /api/scanner?exchange=NSE&filter=ALL&sort=bias_score&dir=desc`
- `GET /api/signals?status=ALL&limit=50`
- `GET /api/spreads` (includes `delay_warning`, `async_quotes`, `cost_viable`, `round_trip_cost_pct`)
- `GET /api/watchlists`, `POST /api/watchlists`, `DELETE /api/watchlists/{id}`, `POST /api/watchlists/{id}/items`, `DELETE /api/watchlists/{id}/items/{symbol}`
- `GET /api/alerts/rules`, `POST /api/alerts/rules`, `PATCH /api/alerts/rules/{id}`, `DELETE /api/alerts/rules/{id}`
- `GET /api/alerts/log?limit=50`, `POST /api/alerts/log/{id}/ack`
- `POST /api/calculator/charges` (position sizing + itemized statutory charges + breakeven + net P&L)
- `GET /api/paper/summary`, `POST /api/paper/orders`, `POST /api/paper/positions/{id}/close`, `GET /api/paper/export.csv`
- `GET /api/system/status`, `POST /api/system/mode`, `POST /api/system/replay`, `POST /api/system/refresh`
- `GET /api/system/universe`, `POST /api/system/universe`, `DELETE /api/system/universe/{symbol}`
- `GET /api/system/settings`, `PATCH /api/system/settings`
- `WS /ws/stream` (events: `tick_batch`, `candle_update`, `breadth`, `signals`, `alert_triggered`, `paper_update`, `status`, `heartbeat`; client actions: `subscribe`, `ping`)

### Backend ↔ Module Protocols
- `backend/ingestion/hub.py` exposes `MarketDataHub` with async methods: `start()`, `stop()`, `get_snapshot()`, `get_quotes(exchange, symbols)`, `get_quote_detail(symbol, exchange)`, `get_candles(symbol, exchange, tf, limit)`, `get_spreads()`, `get_status()`, `set_mode(mode)`, `control_replay(action, speed, scenario)`, `force_refresh()`, `subscribe_events(queue)`.
- `backend/analytics/indicators.py` exposes `compute_all_indicators(bars, prev_day_ohlc=None, intraday_slot_baseline=None) -> dict`.
- `backend/analytics/signals.py` exposes `compute_insight(bars, indicators, prev_day_ohlc=None, market_state="OPEN", sector_change_pct=None, index_bias=None) -> dict` and `resolve_signal_status(signal, bar_high, bar_low, bar_close, now_ist) -> tuple[str, float | None, str | None]`.
- `backend/analytics/charges.py` exposes `calculate_trade_charges(...) -> dict` and `calculate_position_size(...) -> dict`.

## Code Layout
```text
/home/antigravity/
├── PROJECT.md
├── TEST_INFRA.md                 # Created by E2E Testing Track
├── TEST_READY.md                 # Created by E2E Testing Track
├── start.sh                      # Single-command launcher (:8000)
├── pyproject.toml
├── README.md
├── backend/
│   ├── __init__.py
│   ├── main.py
│   ├── config.py
│   ├── schemas.py
│   ├── db.py
│   ├── analytics/
│   │   ├── __init__.py
│   │   ├── indicators.py
│   │   ├── signals.py
│   │   └── charges.py
│   ├── ingestion/
│   │   ├── __init__.py
│   │   ├── base.py
│   │   ├── guards.py
│   │   ├── market_clock.py
│   │   ├── nse_client.py
│   │   ├── bse_client.py
│   │   ├── yahoo_client.py
│   │   ├── replay_engine.py
│   │   └── hub.py
│   ├── services/
│   │   ├── __init__.py
│   │   ├── alert_engine.py
│   │   ├── paper_engine.py
│   │   └── ws_manager.py
│   └── api/
│       ├── __init__.py
│       ├── routes_market.py
│       ├── routes_workspace.py
│       └── routes_system.py
├── frontend/
│   ├── package.json
│   ├── vite.config.ts
│   ├── tsconfig.json
│   ├── index.html
│   └── src/
│       ├── main.tsx
│       ├── index.css
│       ├── App.tsx
│       ├── types/contracts.ts
│       ├── lib/
│       │   ├── api.ts
│       │   ├── wsClient.ts
│       │   └── format.ts
│       ├── components/
│       │   ├── Shell.tsx
│       │   ├── IndexRibbon.tsx
│       │   ├── ProvenanceBadge.tsx
│       │   ├── SearchModal.tsx
│       │   ├── ToastHost.tsx
│       │   ├── TradingChart.tsx
│       │   └── OrderBookDepth.tsx
│       └── views/
│           ├── PulseView.tsx
│           ├── TerminalView.tsx
│           ├── ScannerView.tsx
│           ├── RiskPaperView.tsx
│           └── SettingsView.tsx
├── tests/
│   ├── unit/
│   ├── integration/
│   └── e2e/
└── data/                         # Runtime SQLite DB (gitignored)
```
