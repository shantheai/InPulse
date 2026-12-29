# TEST_INFRA.md — IN-PULSE Opaque-Box E2E Testing Specification

> **Status:** DESIGN COMPLETE (pre-M0 baseline; test code authored only after M0 freezes `backend/schemas.py` & `frontend/src/types/contracts.ts`, executed once M3+M4 integrate).
> **Target System:** IN-PULSE — Real-Time NSE/BSE Intraday Trading Insights & Tracking Terminal (`http://127.0.0.1:8000` runtime; `http://127.0.0.1:8011` isolated test origin).
> **Authoritative Sources:**
> - `/home/antigravity/.agents/teamwork/ORIGINAL_REQUEST.md`
> - `/home/antigravity/PROJECT.md` (23-feature inventory, interface contracts, architecture)
> - Survey handoffs: `explorer_survey_1/handoff.md` (live probes & env), `explorer_survey_2/handoff.md` (domain rules, CAS 2.0, 43-stock universe, formulas, statutory charges), `explorer_survey_3/handoff.md` (architecture, UX, dual-track strategy)

---

## 1. Test Philosophy & Design Methodology

IN-PULSE E2E verification is strictly **opaque-box** and **requirement-driven**: tests interact exclusively through public HTTP REST endpoints, WebSocket `/ws/stream`, CLI/launcher interfaces, and the rendered browser DOM/canvas in headless Chromium. Tests **never** import private React hooks, inspect internal Python closure state, mutate SQLite directly to fabricate happy paths (except verifying persistence invariants or seeding isolated fixtures via public API/documented env controls), or hardcode expectations copied from implementation code.

### 1.1 Four Complementary Test Design Techniques
| Technique | Role | How Applied to IN-PULSE |
|---|---|---|
| **Category-Partition** | **Tier 1 (Feature Coverage)** | Partition every public feature & contract into equivalence classes across inputs (exchange `NSE`/`BSE`, timeframe `1m`/`5m`/`15m`, mode `AUTO`/`LIVE_ONLY`/`REPLAY`/`SIMULATION`, setup types, rule metrics, order sides, view tabs, viewport sizes) and verify primary happy paths. |
| **Boundary Value Analysis (BVA) & Negative Partitioning** | **Tier 2 (Boundary & Corner Cases)** | Probe exact edges: IST session cutovers (`08:59:59`/`09:00:00`/`09:15:00`/`15:29:59`/`15:30:00`/`15:40:00`/`15:45:00`/`15:50:00`/`16:00:00`), BSE charge switch (`2026-12-31` vs `2027-01-01`), zero/negative/NaN/huge inputs, warmup bar counts, empty collections, cooldown windows, async quote lags (`5.0s` vs `5.1s` vs `900s`), encoding/escaping/XSS/CSV injection, circuit breaker thresholds (`2` vs `3` errors), dishonest `is_live` combinations. |
| **Pairwise Combinatorial Testing** | **Tier 3 (Cross-Feature Combinations)** | Cover interactions across feature boundaries so state changes propagate consistently across hub → analytics → DB → REST/WS → UI (e.g., mode switch ↔ WS broadcast ↔ UI badge ↔ chart feed; scanner filter ↔ terminal nav ↔ risk calc ↔ paper trade ↔ alert trigger ↔ CSV export). |
| **Real-World Workload Testing** | **Tier 4 (Intraday Trader Scenarios)** | Execute realistic, multi-step intraday trader journeys from pre-open gameplan to trade close/export, including 10× replay stress testing and live-feed outage degradation. |

### 1.2 Authoritative Expected-Output Oracles & Anti-Facade Rules
Every test case MUST derive expected output from an authoritative source—never by running the implementation once and asserting its own output:
1. **Verified Regulatory & Exchange Math:** NSE/BSE statutory intraday charges (verified Zerodha/Accelpix benchmark: `₹82.72` on 100 sh `₹1,000 → ₹1,010` NSE; BSE `0.00375%` → `0.00300%` on `2027-01-01`), CAS 2.0 & Sep 2026 Pre-Open schedules, 2025–2027 holiday calendars, tiered equity tick sizes.
2. **Mathematical Reference Oracles:** Independent pure-Python / hand-calculated indicator checks (VWAP 09:15 reset, Wilder RSI/ATR, MACD, BB `ddof=0`, Supertrend flip, ADX, CPR/Pivots, ORB, RVOL, no-lookahead fractal pivots) and exact provenance boolean invariant.
3. **Contract & Honesty Invariants (for live variability):** Live NSE/Yahoo prices move continuously, so live tests assert schema validity, monotonic/bounded ranges, `|ts_nse - ts_bse|` spread flags, and the strict `is_live` honesty invariant—never hardcoded live stock prices.
4. **Known Variances Documented Explicitly:** Non-deterministic fields (`latency_ms`, `uptime_sec`, `as_of_timestamp_*`, generated UUIDs, live LTPs) use type/range/regex assertions rather than exact literal matching.
5. **No Facade Tests:** Every test must assert a behavior that *fails* if the underlying requirement breaks (e.g., toggling an overlay must change chart series/pixel output or API overlay visibility, not merely check the button exists; closing a paper trade must recompute realized P&L net of statutory charges, not just return HTTP 200).
6. **Contract Alignment Gate (Pre-Authoring):** Before writing E2E test files after M0 freezes `backend/schemas.py` and `frontend/src/types/contracts.ts`, reconcile minor naming differences observed across survey docs:
   - Signal terminal SL status: `STOPPED_OUT` (E2) vs `SL_HIT` (E3) → assert exact frozen enum from `schemas.py`.
   - Spread delay flag: `DELAYED_COMPARISON` (`PROJECT.md`) vs `ASYNC_QUOTES` (E2) → assert exact frozen field/enum from `schemas.py`.
   - Envelope source key: `meta.source` (`PROJECT.md`/E2) vs top-level `source` (E3) → assert exact frozen schema.
   - `CPR_BREAKOUT` vs `CPR_INSIDE` setup codes → assert exact frozen enum.
   - `BSE BANKEX`, `BSE 500`, `NIFTY MIDCAP 100` Yahoo fallback tickers → verify against M0 `config.py`.

### 1.3 Locator Strategy (Opaque-Box UI)
- Prefer accessible selectors in order: `page.get_by_role(...)`, `page.get_by_label(...)`, `page.get_by_text(...)`, `page.get_by_placeholder(...)`, and semantic `data-testid` attributes defined in frontend views/components.
- Never target generated Tailwind utility classes as primary selectors, and never inspect React fiber/internal store objects.

---

## 2. Complete Feature Inventory Coverage Matrix

Maps **all 23 features** from `PROJECT.md § Feature Inventory` plus core user requirements from `ORIGINAL_REQUEST.md` (`NSE/BSE data pull`, `analysis & intraday trading insights`, `real-time tracking`, `best-in-class app`) to Tiers 1–4 and execution tracks.

| F# | Feature (`PROJECT.md`) | User Req Trace | Milestone | Tier 1 (Happy) | Tier 2 (Boundary/Neg) | Tier 3 (Cross) | Tier 4 (Scenarios) | Track | Primary Oracle |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Project Scaffold & Frozen Contracts | App Foundation | M0 | T1-SYS-01 | T2-SYS-01, T2-SYS-02 | T3-16 | T4-08 | Static / API / E2E | `PROJECT.md § Code Layout`, `schemas.py` ↔ `contracts.ts` |
| 2 | Verified 43-Stock Universe & Aliases | NSE/BSE Coverage | M0 | T1-UNI-01..02 | T2-UNI-01..05 | T3-05, T3-14, T3-18 | T4-01, T4-08 | API / UI | E2 § 2.3 (43 verified rows, `TMPV`/`500570`, `TMCV`/`544569`, `ETERNAL`/`543320`) |
| 3 | Provenance Envelope & Honesty Invariant | Real-Time Trust | M0 | T1-PRV-01..05 | T2-PRV-01..05 | T3-03, T3-08 | T4-04, T4-06 | API / WS / UI | `PROJECT.md § Provenance` boolean invariant |
| 4 | IST Market Session Clock (CAS 2.0) | NSE/BSE Timing | M1 | T1-CLK-01..05 | T2-CLK-01..05 | T3-08, T3-15 | T4-01, T4-04 | Unit / API / UI | E2 § 1.2 & § 2.1 (Sep 2026 Pre-Open, CAS 2.0, 2025–2027 holidays) |
| 5 | Resilience Guards (RateLimit/TTL/CB) | Reliable Live Pull | M1 | T1-DAT-05 | T2-DAT-03..04 | T3-09 | T4-06 | Unit / API / UI | E3 § 2.3 (TokenBucket, TTL, `CLOSED→OPEN→HALF_OPEN→CLOSED`) |
| 6 | Live NSE Session Client (HTTP/1.1) | Pull NSE Data | M1 | T1-DAT-01..03 | T2-DAT-01..02, T2-DAT-06 | T3-08, T3-10 | T4-01, T4-04, T4-06 | Live API / UI | E1 § 1.5B (HTTP/1.1 warmup, `NextApi`, `-19800s` fix) |
| 7 | BSE CB Client + Yahoo Fallback | Pull BSE Data | M1 | T1-DAT-04..05 | T2-DAT-03..06 | T3-08, T3-10 | T4-04, T4-06 | Live API / UI | E1 § 1.5C/D (`.NS` ~1s vs `.BO`/`^BSESN` 15m delayed) |
| 8 | Anchored Replay & Scenario Sim | Offline/Test Tracking | M1 | T1-MOD-01..05 | T2-MOD-01..04 | T3-03, T3-04, T3-07 | T4-02, T4-05, T4-07 | API / WS / UI | E2/E3 seeded OU + U-curve + 4 scenarios |
| 9 | Shared MarketDataHub & Coalescer | Real-Time Tracking | M1 | T1-WS-01..04 | T2-WS-01..05 | T3-03, T3-11 | T4-05, T4-06, T4-08 | API / WS / UI | E3 § 2.3 (250–500ms coalescing, single hub) |
| 10 | 13 Pure-Python Technical Indicators | Intraday Analysis | M2 | T1-TA-01..05 | T2-TA-01..07 | T3-02, T3-12 | T4-01, T4-02, T4-03 | Unit / API / UI | E2 § 2.5 exact formulas & warmup/reset rules |
| 11 | Composite Bias Score & 7 Setups | Intraday Insights | M2 | T1-SIG-01..05 | T2-SIG-01..05 | T3-01, T3-02, T3-07 | T4-01, T4-02, T4-03, T4-07 | Unit / API / UI | E2 § 2.6 (`-100..+100`, 5 factors, 7 setups, 20m dedup) |
| 12 | Position Sizer, Charges & Spread Cost | Trading Insights | M2 | T1-CHG-01..05 | T2-CHG-01..07 | T3-06, T3-10, T3-13 | T4-03, T4-04 | Unit / API / UI | E2 § 2.7 & § 5 (`₹82.72` benchmark, Jan 1 2027 BSE switch) |
| 13 | SQLite WAL Persistence (9 Tables) | Durable State | M3 | T1-DB-01..02 | T2-DB-01..02 | T3-14, T3-16, T3-18 | T4-05, T4-08 | Int / E2E | E3 § 2.4 (9 tables, WAL, restart survival) |
| 14 | Alert Rules Engine | Real-Time Tracking | M3 | T1-ALT-01..03 | T2-ALT-01..04 | T3-04, T3-07, T3-14 | T4-02, T4-05 | API / WS / UI | E2 § 2.7.5 (edge-triggered, cooldown dedup, ack) |
| 15 | Paper Trading & Journal Engine | Trading Insights | M3 | T1-PAP-01..05 | T2-PAP-01..05 | T3-01, T3-06, T3-13 | T4-02, T4-03, T4-07 | API / WS / UI | E2 § 2.7.6 (MTM, SL/Tgt auto-close, CSV export) |
| 16 | FastAPI REST API + WS `/ws/stream` | Real-Time App | M3 | T1-WS-01..05 | T2-SYS-01..02, T2-WS-01..05 | T3-03, T3-11, T3-17 | T4-05, T4-06, T4-08 | API / WS / E2E | `PROJECT.md § REST Endpoints` + WS events |
| 17 | Market Overview / Pulse View (UI) | Dashboard UX | M4 | T1-UI-P01..02 | T2-UI-03, T2-UI-04 | T3-03, T3-08, T3-10 | T4-01, T4-04 | Playwright / Visual | `PROJECT.md` F17 + E3 § 2.6 |
| 18 | Live Intraday Terminal View (UI) | Charting & Analysis | M4 | T1-UI-T01..04 | T2-UI-03, T2-UI-06 | T3-01, T3-02, T3-12, T3-15, T3-18 | T4-02, T4-03, T4-04 | Playwright / Visual | `PROJECT.md` F18 + LWC v5 `+19800s` shift |
| 19 | Intraday Scanner & Signals View (UI) | Intraday Insights | M4 | T1-UI-S01 | T2-UI-03 | T3-01, T3-05, T3-17 | T4-01, T4-02 | Playwright / Visual | `PROJECT.md` F19 + E3 § 2.6 |
| 20 | Risk, Alerts & Paper Journal View (UI) | Risk & Tracking | M4 | T1-UI-R01..02 | T2-UI-03, T2-UI-05 | T3-04, T3-06, T3-13 | T4-02, T4-03, T4-07 | Playwright / Visual | `PROJECT.md` F20 + E3 § 2.6 |
| 21 | Data Source / Settings View (UI) | Controls & Honesty | M4 | T1-UI-D01..02 | T2-UI-01..03 | T3-03, T3-05, T3-09 | T4-05, T4-06, T4-08 | Playwright / Visual | `PROJECT.md` F21 + E3 § 2.6 |
| 22 | Dual-Track E2E Suite (Tiers 1–4) | Quality Gate | E2E → M5 | Meta (all T1) | Meta (all T2) | Meta (all T3) | Meta (all T4) | `pytest` + Playwright | This document (`TEST_INFRA.md`) |
| 23 | Tier 5 Adversarial & Final Audit | Hardening | M5 | N/A | Source-aware Tier 5 | Multi-fault chaos | Visual + Forensic Audit | M5 Phase 2 | Added post-Phase-1 green gate |

> **All 23 features assigned.** Zero unassigned features. Note on `ORIGINAL_REQUEST.md`: real-time tracking is validated across F3, F6, F7, F9, F16, F17, F18; NSE/BSE pulling across F2, F6, F7, F12, F17, F18; intraday analysis & insights across F10, F11, F12, F14, F15, F18, F19, F20.

---

## 3. Test Architecture

### 3.1 Directory Layout (Strictly Outside `.agents/teamwork/`)
```text
/home/antigravity/
├── tests/
│   ├── unit/                     # M1/M2 pure unit tests (no server/browser)
│   ├── integration/              # M3 FastAPI TestClient + SQLite + WS tests
│   └── e2e/                      # Opaque-box Tier 1–4 suite (authored post-M0)
│       ├── conftest.py           # Isolated server fixture (:8011 + temp DB), Playwright hooks, error collectors
│       ├── test_tier1_api_ws.py  # Tier 1 REST/WS/provenance/universe/charges/alerts/paper happy paths
│       ├── test_tier1_ui.py      # Tier 1 all 5 views + LWC v5 + shortcuts + disclaimers
│       ├── test_tier2_boundaries.py  # Tier 2 BVA, negative, encoding/escaping, dishonesty, clock/date edges
│       ├── test_tier3_pairwise.py    # Tier 3 cross-feature state propagation & multi-hop contracts
│       ├── test_tier4_scenarios.py   # Tier 4 8 realistic trader workflows + 10x replay stress + outage
│       ├── test_live_smoke.py        # @pytest.mark.live — provenance honesty & structural checks vs live NSE/Yahoo
│       └── test_visual_qa.py         # 1440×900 & 1024×768 screenshot capture + layout/overflow assertions
└── <appDataDir>/scratch/teamwork_tmp/<run-id>/   # Ephemeral DB & Playwright screenshots during test runs
```
*(Permanent QA-reviewed screenshots may be copied to a non-metadata path specified by M5 orchestrator if retained for audit, and ephemeral scratch directories are deleted after handoff. Never write tests or screenshots inside `.agents/teamwork/`.)*

### 3.2 Runner Commands & Isolated Environment
Pre-verified environment facts (Survey E1):
- Python 3.12.16; project `.venv` created in M0 with `pytest`, `pytest-asyncio`, `httpx`, `tzdata`, `playwright` (or reuse system `playwright==1.65.2` if `.venv` uses `--system-site-packages` or installs `playwright`).
- Pre-installed Chromium binaries live at `/opt/ms-playwright` (`chromium-1255`, `chromium_headless_shell-1255`), and `PLAYWRIGHT_BROWSERS_PATH` is **unset** in the default shell — **always export it in the test runner command**.
- **Isolated port & database:** E2E runs MUST spawn a dedicated `uvicorn` instance on **`127.0.0.1:8011`** pointing at a fresh temporary SQLite DB path via environment variable (e.g., `INPULSE_DB_PATH=<tmp>/e2e_terminal.db`), **never** touching runtime `data/terminal.db` or `:8000`.
  - *M0 contract requirement:* `backend/config.py` MUST honor `INPULSE_DB_PATH` (default `data/terminal.db`), `INPULSE_DEFAULT_MODE` (default `AUTO`; test server sets `REPLAY` for deterministic suite and `AUTO` for `@pytest.mark.live` suite), `INPULSE_REPLAY_SEED` (default deterministic int for tests, e.g., `20261229`), and `INPULSE_HOST` / `INPULSE_PORT`.

Standard commands:
```bash
# 1. Deterministic E2E suite (Tiers 1–4 functional + visual captures, default REPLAY/SIMULATION seed)
PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright .venv/bin/pytest tests/e2e -m "not live" -v

# 2. Live provenance & upstream smoke suite (real NSE HTTP/1.1 + Yahoo .NS/.BO)
PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright .venv/bin/pytest tests/e2e -m "live" -v

# 3. Full E2E + targeted visual capture subset
PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright .venv/bin/pytest tests/e2e -v --tb=short

# 4. Upstream static / unit / integration prerequisites (run before E2E)
.venv/bin/pytest tests/unit tests/integration -v
(cd frontend && npx tsc --noEmit && npm run build)
```

### 3.3 Exact Pass/Fail Semantics & Browser Global Guards
Every Playwright test uses an autouse `browser_guard` fixture attached **before** `page.goto(...)`:

| Assertion Guard | Failure Condition | Exception / Allowlist Policy |
|---|---|---|
| **Zero Console Errors** | Any `console` message with `msg.type == "error"` | None in Tier 1/3/4. In Tier 2 tests that *intentionally* trigger WS disconnect or 4xx negative API call, expected error URLs/messages must be declared in an explicit per-test context manager `expect_network_error(status=..., url_pattern=...)`. |
| **Zero Uncaught Page Errors** | Any `pageerror` event (uncaught JS/TS exception, React render crash) | **Zero tolerance** across ALL tiers (even negative tests must not crash React). |
| **Zero Unexpected HTTP `>= 400`** | Any network `response` with `response.status >= 400` | Only exact `(method, url_pattern, status)` triples registered by negative-path tests are exempted. Missing favicon `/favicon.ico` 404 is a **real defect** (fail!). |
| **Zero Numeric Corruption** | Rendered DOM text or API numeric fields containing `NaN`, `Infinity`, `-Infinity`, `undefined`, or `[object Object]` | **Zero tolerance** across ALL views and endpoints. |
| **WebSocket Health** | `/ws/stream` never completes HTTP `101` handshake or emits zero frames within `5s` | Except explicit WS-blocked/offline fallback test (T2-WS-05 / T4-06). |
| **Chart Canvas Integrity** | `lightweight-charts` `<canvas>` missing, width/height `< 200px`, or sampled pixel buffer single-color (blank) | Checked via `canvas.bounding_box()` + PNG buffer entropy/unique-color count (`>= 6` distinct colors on Terminal view). |
| **Tabular Numerals & No Overflow** | Price/%/P&L cells missing `tabular-nums` computed style, or `document.documentElement.scrollWidth > window.innerWidth + 1` causing horizontal page scroll | Checked at both `1440×900` and `1024×768` (intentional inner-table horizontal scroll containers allowed only if clipped cleanly inside card bounds). |

### 3.4 Server Isolation & Cleanup Lifecycle
1. `conftest.py` starts `uvicorn backend.main:app --host 127.0.0.1 --port 8011 --ws wsproto` as a session-scoped subprocess (or separate fixture scope for `live` vs `deterministic` mode, port `8011` and `8012` if separated) with:
   - `INPULSE_DB_PATH=<tmp>/e2e_<mode>.db`
   - `INPULSE_DEFAULT_MODE=REPLAY` (deterministic) or `AUTO` (live)
   - `INPULSE_REPLAY_SEED=20261229`
2. Poll `GET http://127.0.0.1:8011/api/health` until `200 OK` and `db_ok == true` (timeout `15s`; abort and dump stderr log on failure).
3. Test isolation: tests creating watchlists, alert rules, universe entries, or paper orders use unique prefixed names (e.g., `E2E_<test_id>`) and clean them up in `finally`/fixture teardown so tests are order-independent.
4. Teardown sends `SIGTERM` (wait `5s`, fallback `SIGKILL`), asserts process exits cleanly, and removes temporary DB files (`*.db`, `*.db-wal`, `*.db-shm`).

### 3.5 Handling Live NSE/Yahoo Variability vs Deterministic Modes
| Dimension | Deterministic Suite (`-m "not live"`, `REPLAY` / `SIMULATION`) | Live Suite (`-m "live"`, `AUTO` mode) |
|---|---|---|
| **Purpose** | 100% repeatable CI-like verification of UI, TA math, signals, alerts, paper MTM, charges, persistence, stress | Verify real NSE HTTP/1.1 + Yahoo `.NS`/`.BO` ingestion, circuit-breaker behavior on Akamai-blocked BSE, and honesty badges in real world |
| **Expected `meta.source`** | `HISTORICAL_REPLAY` or `SIMULATION` | `NSE_LIVE`, `YAHOO_FALLBACK`, or degraded `HISTORICAL_REPLAY` (never silently mislabeled) |
| **Expected `meta.is_live`** | **ALWAYS `false`** | `true` **IFF** `source in ("NSE_LIVE","BSE_LIVE") and market_state == "OPEN" and stale == false and delay_minutes == 0` |
| **Price Assertions** | Seeded reproducible drift/range; exact arithmetic for orders, charges, MTM, SL/Tgt hits | Structural/sanity bounds only (`ltp > 0`, `high >= low`, `high >= open/close`, `low <= open/close`, symbol matches) |
| **BSE Handling** | Simulated/replayed BSE quote with configurable delay timestamp (`0s` vs `900s`) | Assert direct BSE circuit-breaker gracefully degrades to `YAHOO_FALLBACK` (`*.BO` / `^BSESN`) with `delay_minutes >= 15`, `is_live == false`, and explicit `"15m delayed"` UI badge |
| **Market-Hours Tolerance** | Works identically at 2 AM Sunday or holiday | Passes during `OPEN`, `PRE_OPEN`, `CLOSING`, `CLOSED`, `HOLIDAY`, or `WEEKEND` by asserting state-appropriate provenance (`is_live == false` whenever `market_state != "OPEN"`) |
| **Flake Policy** | Zero upstream flakiness allowed; 0 retries required | Transient HTTP 403/429/timeout MUST degrade via circuit breaker/fallback (still a **PASS** if provenance is honest); only crash/500/dishonest `is_live` fails! |

### 3.6 Visual Screenshot Capture Plan
Capture full-viewport PNGs via Playwright (`full_page=False` for viewport fit + `full_page=True` where scrollable content exists), stored under the ephemeral run directory during execution and inspected via `view_file`:

| Shot ID | Viewport | View / State | Key Visual Checks |
|---|---|---|---|
| `VS-01` | `1440×900` | View 1 — **Pulse** (deterministic `REPLAY`) | Pinned index ribbon, provenance pill, IST countdown, GIFT Nifty, FII/DII, Breadth gauge, Sector heatmap, Gainers/Losers/Vol Shockers, Spread table, SEBI footer |
| `VS-02` | `1440×900` | View 2 — **Terminal** (`RELIANCE`, `5m`, VWAP+EMA+ST overlays, RSI pane) | Non-blank `lightweight-charts` v5 canvas, IST X-axis (`09:15..15:30`), TradingView attribution logo, 5-level Order Book Depth, Delivery %, Bias Gauge + 5-factor bars + Setup Card |
| `VS-03` | `1440×900` | View 3 — **Scanner & Signals** (sorted + filtered chip active) | Readable table columns, color-coded bias/RVOL/Supertrend pills, Signal Feed timeline with status badges & hit-rate summary |
| `VS-04` | `1440×900` | View 4 — **Risk, Alerts & Paper** (populated rule, calc result, open+closed paper trades) | Itemized charges breakdown, exact `₹` Indian grouping, live MTM color coding, alert log, toast notification visible |
| `VS-05` | `1440×900` | View 5 — **Data Source / Settings** | Mode selector cards, replay controls (`1x..10x`, scenario), Provider Health Matrix (circuit states), Universe/Watchlist CRUD, Fee Profile, SEBI disclaimer |
| `VS-06` | `1440×900` | Overlay: **Search Modal (`/`)** + **Provenance Popover** + **Alert Toast** | Modal focus ring, backdrop contrast, legacy `TATAMOTORS` → `TMPV` demerger hint, popover legible |
| `VS-07` | `1440×900` | State: **BSE 15m Delayed Terminal (`RELIANCE`, `BSE`)** | Unmistakable Amber/Delayed `"15m delayed"` badge & `DELAYED_COMPARISON` spread notice |
| `VS-08` | `1024×768` | View 1 — **Pulse** (tablet) | No ribbon clipping, no horizontal page overflow, readable heatmap & tables |
| `VS-09` | `1024×768` | View 2 — **Terminal** (tablet) | Chart + insights stack/reflow cleanly, controls reachable without overlap |
| `VS-10` | `1024×768` | View 3 — **Scanner & Signals** (tablet) | Table scroll contained cleanly, filter chips wrap neatly |
| `VS-11` | `1024×768` | View 4 — **Risk, Alerts & Paper** (tablet) | Forms & blotter readable without truncated buttons |
| `VS-12` | `1024×768` | View 5 — **Data Source / Settings** (tablet) | Health matrix & controls fit cleanly without text overlap |

Manual inspection rubric (`view_file`): zero overlapping text, zero clipped badges/buttons, readable contrast (`>= 4.5:1` WCAG AA on dark `#0B0E14`/`#11161F`), crisp `tabular-nums` alignment, visible active-tab highlight, consistent spacing & borders, honest badge colors, and visible regulatory disclaimer.

---

## 4. Tier 1 — Feature Coverage Catalog (Happy Paths)

Grouped into **7 Major Feature Areas (A–G)** with **`>= 5` happy-path cases per area** (**64 total Tier 1 cases**).

### Area A: Scaffold, Universe & Provenance (F1, F2, F3)
| ID | Case | Input / Action | Authoritative Expected Output |
|---|---|---|---|
| `T1-SYS-01` | Health endpoint & DB ready | `GET /api/health` | HTTP `200`; `status == "ok"`, `db_ok == true`, `uptime_sec >= 0`, `ws_clients >= 0`, valid `market_session` & `data_source`/`meta` |
| `T1-UNI-01` | Default 43-stock verified universe | `GET /api/system/universe` | HTTP `200`; `>= 43` equities present including exact BSE codes: `RELIANCE`/`500325`, `HDFCBANK`/`500180`, `TMPV`/`500570`, `TMCV`/`544569`, `ETERNAL`/`543320`, `TCS`/`532540`, `SBIN`/`500112`, `INDIGO`/`539448`; each has `sector`, `is_fno` |
| `T1-UNI-02` | Legacy alias resolution (`TATAMOTORS` → `TMPV`) | `GET /api/quote-detail?symbol=TATAMOTORS&exchange=NSE` & UI Search `/` type `TATAMOTORS` | Resolves cleanly to `TMPV` (BSE `500570`) with informational demerger notice mentioning `TMPV` & `TMCV` |
| `T1-PRV-01` | Envelope presence on every market REST endpoint | Call `/api/snapshot`, `/api/quotes`, `/api/quote-detail`, `/api/candles`, `/api/scanner`, `/api/signals`, `/api/spreads` | Every response includes `meta` with all required fields (`source`, `exchange`, `is_live`, `delay_minutes`, `market_state`, `market_sub_phase`, `as_of_timestamp_ist`, `as_of_timestamp_utc`, `latency_ms`, `stale`, `fallback_reason`, `disclaimer`) |
| `T1-PRV-02` | Provenance `is_live` invariant in Replay/Sim | Switch to `REPLAY` then `SIMULATION`; query `/api/snapshot` | `meta.source == "HISTORICAL_REPLAY"` / `"SIMULATION"`, `meta.is_live is False`, `meta.disclaimer` mentions educational/not SEBI advice |
| `T1-PRV-03` | Live provenance honesty (`@pytest.mark.live`) | `AUTO` mode `GET /api/snapshot` | `meta.is_live == (meta.source in {"NSE_LIVE","BSE_LIVE"} and meta.market_state == "OPEN" and meta.stale is False and meta.delay_minutes == 0)` |
| `T1-PRV-04` | IST & UTC timestamp parity | `GET /api/snapshot` | `as_of_timestamp_ist` ends with `+05:30`, `as_of_timestamp_utc` ends with `Z`/`+00:00`, parsed instants match within `1s` |
| `T1-PRV-05` | Regulatory disclaimer visible in UI | Open View 1 & View 5 | Persistent footer and Settings disclaimer clearly state educational/analytical only, not SEBI-registered advice, paper trading only |

### Area B: Market Clock, Resilience & Live/Fallback Clients (F4, F5, F6, F7)
| ID | Case | Input / Action | Authoritative Expected Output |
|---|---|---|---|
| `T1-CLK-01` | Continuous session classification | `market_clock` evaluated at `2026-12-29T11:55:00+05:30` (Tue) | `market_state == "OPEN"`, `is_continuous_open == True`, `session_regime_profile == "CAS_2_0"` |
| `T1-CLK-02` | Revised Sep 2026 Pre-Open sub-phases | Check `09:02`, `09:06`, `09:09`, `09:11`, `09:13` IST on trading day | `market_state == "PRE_OPEN"` with matching sub-phases (`ORDER_ENTRY_ALL`, `ORDER_ENTRY_LIMIT_ONLY`, `RANDOM_CLOSE`, `ORDER_MATCHING`, `BUFFER`) |
| `T1-CLK-03` | CAS 2.0 Closing sub-phases | Check `15:35`, `15:42`, `15:47`, `15:55` IST on `2026-12-29` | `market_state == "CLOSING"` (`CAS_AUCTION`, `DERIVATIVES_TAIL`, `TRANSITION`, `POST_CLOSE`) |
| `T1-CLK-04` | Exchange holiday & countdown | Check `2026-12-25` (Christmas) & `2027-01-26` (Republic Day) | `market_state == "HOLIDAY"`, `next_open_at_ist` skips weekend/holiday to next trading day `09:15 IST` |
| `T1-CLK-05` | Muhurat trading session support | Check `2026-11-08` (Sun, Diwali Laxmi Pujan) | Recognized special session metadata; normal Sunday `2026-12-27` reports `WEEKEND` |
| `T1-DAT-01` | Live NSE bootstrap (`@pytest.mark.live`) | `GET /api/snapshot` in `AUTO` | Populated indices (incl. `NIFTY 50`, `NIFTY BANK`, `INDIA VIX`), breadth (`advances+declines+unchanged > 0`), gainers/losers, FII/DII flows (numeric coerced, not raw `"1.51 L"` strings) |
| `T1-DAT-02` | Live NSE `NextApi` quote detail (`@pytest.mark.live`) | `GET /api/quote-detail?symbol=RELIANCE&exchange=NSE` | Returns `order_book` (up to 5 bid/ask levels), `vwap`, `delivery_pct`, `impact_cost`, numeric `ltp > 0` |
| `T1-DAT-03` | Live Yahoo `.NS` near-RT intraday bars (`@pytest.mark.live`) | `GET /api/candles?symbol=RELIANCE&exchange=NSE&tf=5m&limit=100` | Ascending unique UTC epoch second `time`, valid OHLC (`low <= open,close <= high`), IST clock matches session |
| `T1-DAT-04` | Live Yahoo `.BO`/`^BSESN` 15m delay badge (`@pytest.mark.live`) | `GET /api/quote-detail?symbol=RELIANCE&exchange=BSE` | `meta.source == "YAHOO_FALLBACK"`, `meta.is_live == False`, `meta.delay_minutes >= 15` (if BSE direct 403) |
| `T1-DAT-05` | Provider health telemetry | `GET /api/system/status` | Reports provider entries (`NSE`, `BSE`, `YAHOO`) with `circuit_state` (`CLOSED`/`OPEN`/`HALF_OPEN`), `latency_ms`, `cache_hit_rate` (or error counters) |

### Area C: Replay, Simulation, Hub & WebSocket Streaming (F8, F9, F16)
| ID | Case | Input / Action | Authoritative Expected Output |
|---|---|---|---|
| `T1-MOD-01` | Switch mode to `REPLAY` | `POST /api/system/mode {"mode":"REPLAY"}` | HTTP `200`; `GET /api/system/status` shows `mode == "REPLAY"`; `/api/snapshot` `meta.source == "HISTORICAL_REPLAY"` |
| `T1-MOD-02` | Switch mode to `SIMULATION` | `POST /api/system/mode {"mode":"SIMULATION"}` | HTTP `200`; `meta.source == "SIMULATION"`, `is_live == False` |
| `T1-MOD-03` | Scenario selection directional behavior | Compare `TREND_UP` vs `TREND_DOWN` over 60 replay steps | `TREND_UP` yields net positive drift / higher mean bias than `TREND_DOWN` across universe (deterministic seed) |
| `T1-MOD-04` | Play/Pause/Reset/Speed controls | `POST /api/system/replay` with `pause`, `play`, `speed: 5`, `reset` | Each returns `200`; paused mode freezes tick counter; `5x` advances faster than `1x`; `reset` restarts anchored bar sequence |
| `T1-MOD-05` | Force refresh endpoint | `POST /api/system/refresh` | HTTP `200`; updates `as_of_timestamp_utc` / triggers refresh cycle without resetting user workspace |
| `T1-WS-01` | WS connect & initial status | Connect `ws://127.0.0.1:8011/ws/stream` | Handshake `101`; receives `status` envelope with `type`, `ts`, `source`, `seq`, `payload` |
| `T1-WS-02` | Real-time `tick_batch` coalescing | Observe WS over `3s` in `REPLAY` `2x` | Receives multiple `tick_batch` frames with strictly increasing `seq` and interval consistent with `250–500ms` coalescing |
| `T1-WS-03` | Subscribe & `candle_update` routing | Send `{"action":"subscribe","symbol":"TCS","exchange":"NSE","timeframe":"5m"}` | Subsequent `candle_update` frames deliver `TCS`/`5m` bar updates with UTC epoch second `time` |
| `T1-WS-04` | Ping/Heartbeat keepalive | Send `{"action":"ping"}` & wait `16s` | Server replies/emits `heartbeat` event within heartbeat interval (`<= 16s`) |
| `T1-WS-05` | REST API surface smoke | Query `/api/quotes`, `/api/scanner`, `/api/signals`, `/api/spreads`, `/api/watchlists`, `/api/alerts/rules`, `/api/paper/summary`, `/api/system/settings` | All return HTTP `200` JSON matching documented contract keys |

### Area D: Technical Indicators & Signal/Bias Engine (F10, F11)
| ID | Case | Input / Action | Authoritative Expected Output |
|---|---|---|---|
| `T1-TA-01` | Candle payload includes overlays & indicators | `GET /api/candles?symbol=RELIANCE&exchange=NSE&tf=5m&limit=300` | Contains `bars`, `overlays` (`vwap`, bands, `ema9/21/50`, `supertrend`, `bb_*`, `orb_*`, `cpr`), `indicators` (`rsi14`, `macd`, `atr14`, `rvol`, `adx` etc.) |
| `T1-TA-02` | Indicator value range invariants | Inspect returned series | `0 <= rsi14 <= 100`, `atr14 >= 0`, `rvol >= 0`, `bb_upper >= bb_mid >= bb_lower`, `vwap_upper >= vwap >= vwap_lower`, zero `NaN`/`Infinity` |
| `T1-TA-03` | Timeframe switching (`1m`, `5m`, `15m`) | Query `/api/candles` for `1m`, `5m`, `15m` | Bar spacing matches `60s`, `300s`, `900s` (excluding session gaps) |
| `T1-TA-04` | VWAP 09:15 IST reset oracle | Two-session bar fixture | First bar of day 2 (`09:15 IST`) has `VWAP == TP_day2_bar0` exactly (no carry-over from day 1) |
| `T1-TA-05` | CPR & ORB structural accuracy | `prev_day_ohlc` (`H=1020, L=980, C=1010`) + first 3×`5m` bars | `P=1003.33`, `BC=1000.00`, `TC=1006.67`, `R1=1026.67`, `S1=986.67`, `ORB_H/L` exact max/min of `09:15–09:30` |
| `T1-SIG-01` | Composite Bias Score & 5-factor breakdown | `GET /api/candles?symbol=RELIANCE&tf=5m` | `-100 <= bias_score <= 100`, 5 factor breakdown present, discrete regime label consistent with score band (`>=60` `STRONG_BULLISH`, `20..59` `BULLISH`, `-19..19` `NEUTRAL`, etc.) |
| `T1-SIG-02` | Signal feed & outcome stats | `GET /api/signals?status=ALL&limit=50` | Returns signal array + aggregate summary stats (win rate/counts); every active/resolved signal has valid geometry (`SL < ref < T1 < T2` for `LONG`, inverse for `SHORT`) |
| `T1-SIG-03` | Scanner sort & filter correctness | `GET /api/scanner?exchange=NSE&filter=BULLISH&sort=bias_score&dir=desc` | Returned rows sorted descending by `bias_score`; all rows match `BULLISH` / `STRONG_BULLISH` filter |
| `T1-SIG-04` | Actionable setup rationale & R:R | Inspect generated signal in `TREND_UP` replay | Contains `setup_type` (one of 7), `confidence` in `[10,95]`, `rr_t1 > 0`, `rr_t2 > rr_t1`, non-empty `rationale` and `invalidation` |
| `T1-SIG-05` | Signal lifecycle resolution | Advance replay until bar hits `T1` or `SL` or `15:15 IST` | Signal status transitions from `ACTIVE` to terminal state with `resolved_at_ist` & `resolved_price` populated |

### Area E: Position Sizer, Indian Charges & Spread Monitor (F12)
| ID | Case | Input / Action | Authoritative Expected Output |
|---|---|---|---|
| `T1-CHG-01` | Exact NSE Zerodha benchmark parity | `POST /api/calculator/charges` (`side=LONG`, `exchange=NSE`, `entry=1000`, `exit=1010`, `qty=100`) | **Exact match:** `brokerage=40.00`, `stt=25.00`, `stamp_duty=3.00`, `exchange_txn=6.17`, `sebi=0.20`, `gst=8.35`, **`total_charges=82.72`**, `gross_pnl=1000.00`, `net_pnl=917.28`, `breakeven_move ≈ 0.83` |
| `T1-CHG-02` | SHORT leg STT & Stamp side swap | `side=SHORT`, `entry=1010`, `exit=1000`, `qty=100` (NSE) | Sell leg is `entry` (`₹1,01,000` → STT `₹25.00`), buy leg is `exit` (`₹1,00,000` → Stamp `₹3.00`), `total_charges=82.72`, `gross_pnl=1000.00` |
| `T1-CHG-03` | BSE pre-cutover charge (`2026-12-31`) | `exchange=BSE`, `entry=1000`, `exit=1010`, `qty=100`, trade date `2026-12-31` | `exchange_txn=7.54` (`0.00375%`), `gst=8.59`, **`total_charges=84.33`** |
| `T1-CHG-04` | Position sizer risk-capped vs margin-capped | Capital `₹1,00,000`, Risk `1%` (`₹1,000`), Entry `₹1,000`, SL `₹980`, Lev `1x` | `recommended_qty == 50` (risk-capped); with SL `₹995` & Lev `1x` → `100` (margin-capped); with SL `₹995` & Lev `5x` → `200` (risk-capped) |
| `T1-CHG-05` | Dual-listed spreads table contract | `GET /api/spreads` | Returns rows with `nse_ltp`, `bse_ltp`, `spread_abs`, `spread_pct`, `round_trip_cost_pct`, `cost_viable`, `delay_warning`/`async_quotes` |

### Area F: Persistence, Watchlists, Alerts & Paper Trading (F13, F14, F15)
| ID | Case | Input / Action | Authoritative Expected Output |
|---|---|---|---|
| `T1-DB-01` | SQLite WAL schema & seeded watchlists | Fresh start → `GET /api/watchlists` & verify DB `PRAGMA journal_mode` | `journal_mode == "wal"`; default watchlists seeded (with core symbols); all 9 tables exist |
| `T1-DB-02` | Watchlist CRUD round-trip | `POST /api/watchlists` → add `INFY` → `GET` → remove `INFY` → `DELETE` | Full lifecycle returns `200/201`, persists across fresh GETs |
| `T1-ALT-01` | Alert rule CRUD lifecycle | Create `PRICE`/`CROSS_ABOVE` rule → `PATCH` toggle off/on → `GET` → `DELETE` | Clean CRUD round-trip, `enabled` reflects PATCH |
| `T1-ALT-02` | Alert trigger & log persistence | Create rule guaranteed to cross on next replay tick (e.g., `PRICE > ltp - 1` or `RVOL >= 0.1`) | Trigger appears in `GET /api/alerts/log` and WS `alert_triggered` event |
| `T1-ALT-03` | Alert acknowledge | `POST /api/alerts/log/{id}/ack` | `acknowledged == true` persists on subsequent `GET /api/alerts/log` |
| `T1-PAP-01` | Place paper BUY order at live LTP | `POST /api/paper/orders` (`RELIANCE`, `BUY`, `qty=10`, SL/Tgt) | HTTP `200/201`; open position appears in `/api/paper/summary` with `entry_charges > 0`, `fill_price ≈ LTP` |
| `T1-PAP-02` | Live MTM P&L updates with ticks | Wait 2+ replay tick cycles; re-fetch `/api/paper/summary` | `unrealized_mtm_pnl` updates consistent with `(current_ltp - entry_price) * qty` (long) |
| `T1-PAP-03` | Manual close & journal metrics | `POST /api/paper/positions/{id}/close` | Moves to closed trades, computes `exit_charges`, `realized_pnl`, `net_pnl`, updates `win_rate` / `profit_factor` / `expectancy` |
| `T1-PAP-04` | Server-side SL / Target auto-squareoff | Place paper order with very tight target/SL in `REPLAY` | Auto-closes server-side with `exit_reason` matching `TARGET_HIT` or `SL_HIT` and emits WS `paper_update` |
| `T1-PAP-05` | Paper journal CSV export | `GET /api/paper/export.csv` | HTTP `200`, `Content-Type` `text/csv`, valid header row + closed trade rows matching summary P&L/charges |

### Area G: Browser UI — All 5 Views (F17, F18, F19, F20, F21)
| ID | Case | View / Action | Authoritative Expected Output |
|---|---|---|---|
| `T1-UI-P01` | Pulse renders pinned ribbon, badge, clock, breadth | Open `/` (View `1`) | Index ribbon shows NIFTY 50, BANKNIFTY, SENSEX, INDIA VIX, IT, FIN; honest provenance badge + IST countdown + A/D breadth bar rendered |
| `T1-UI-P02` | Pulse sector heatmap, movers, GIFT Nifty, FII/DII, spreads | Inspect View `1` | All sections populated with `tabular-nums`, zero `NaN`/`undefined`, clickable mover rows |
| `T1-UI-T01` | Terminal chart renders non-blank LWC v5 canvas | Switch to View `2` (click or key `2`) | `<canvas>` dimensions `>= 400×250`, pixel check `>= 6` distinct colors, TradingView attribution logo visible |
| `T1-UI-T02` | Terminal overlays, sub-pane & timeframe toggles | Toggle `VWAP`, `EMA`, `Supertrend`, `BB`, `ORB`, `CPR`; switch `RSI`/`MACD`; switch `1m`/`5m`/`15m` | Controls toggle active state; canvas redraws without console errors; `/api/candles` queried for new TF |
| `T1-UI-T03` | Terminal order book depth, delivery %, bias & setup card | Inspect right panel on `RELIANCE` | Bias gauge (`-100..+100`), 5 factor bars, setup card (or explicit no-setup state), order book depth panel (or honest unavailable state in Replay), delivery % |
| `T1-UI-T04` | Terminal IST X-axis shift verification | Inspect chart time axis ticks / candle adapter | Displayed intraday bars align to IST session window (`09:15–15:30`), never shifted `-05:30` to `03:45` |
| `T1-UI-S01` | Scanner table sort, filter chips & Signal Feed | Switch to View `3` (key `3`); sort by `% Chg` / `Bias`; click `Bullish` chip | Row ordering reverses cleanly on sort toggle; filter narrows visible row count; Signal Feed displays outcome badges & hit-rate |
| `T1-UI-R01` | Risk calc UI exact parity & Alert builder CRUD | Switch to View `4` (key `4`); enter `1000`/`1010`/`100` NSE; create & delete alert | UI displays `₹82.72` total charges & itemized GST/STT/Stamp; alert appears then disappears on delete |
| `T1-UI-R02` | Paper blotter trade, live MTM & CSV download | View `4`: submit Buy order, verify open MTM, click Close, click Export CSV | Open row → Closed journal row; browser download event fires with non-empty `.csv` |
| `T1-UI-D01` | Settings mode/replay/health/universe/fee/disclaimer | Switch to View `5` (key `5`) | Mode switcher, Play/Pause/Reset/Speed/Scenario controls, Provider Health Matrix, Universe/Watchlist CRUD, Fee Profile, SEBI disclaimer all visible & interactive |
| `T1-UI-D02` | Keyboard shortcuts (`/`, `1`–`5`, `Space`, `R`, `Esc`) | Press keys outside inputs | `/` opens Search modal; `Esc` closes it; `1`–`5` navigate views; `Space` toggles replay play/pause; `R` triggers refresh |

---

## 5. Tier 2 — Boundary, Negative & Corner Case Catalog

Grouped by major feature area (Areas A–G) with **`>= 5` boundary/corner cases per area** (**68 total Tier 2 cases**). Every case includes explicit negative/edge handling, encoding/escaping, or security integrity checks.

### Area A: Scaffold, Universe & Provenance Boundaries (F1, F2, F3)
| ID | Case | Boundary / Adversarial Input | Expected Behavior |
|---|---|---|---|
| `T2-SYS-01` | Unknown REST route returns JSON 404 (not SPA HTML) | `GET /api/does-not-exist` | HTTP `404` JSON error body (never `200 index.html` SPA fallback swallowing `/api/*`) |
| `T2-SYS-02` | Malformed JSON / wrong Content-Type | `POST /api/calculator/charges` body `{bad json` | HTTP `422` or `400`, zero 500 stack trace leak |
| `T2-UNI-01` | Invalid / nonexistent symbol | `GET /api/quote-detail?symbol=ZZZZINVALID&exchange=NSE` | HTTP `404` with descriptive message, no server crash |
| `T2-UNI-02` | Special-character & XSS symbol injection | `POST /api/system/universe` symbol `<script>alert(1)</script>`, `../../etc/passwd`, `A;DROP TABLE signals;--` | Rejected `400`/`422` validation error; no script execution or SQL injection |
| `T2-UNI-03` | Valid ampersand / hyphen Indian symbols (`M&M`, `BAJAJ-AUTO`) | Query `/api/quote-detail?symbol=M%26M&exchange=NSE` and `BAJAJ-AUTO` | Handled cleanly (URL-encoded `&` not mangled into extra query param) |
| `T2-UNI-04` | Duplicate universe add / delete non-existent | `POST /api/system/universe` existing `RELIANCE`; `DELETE /api/system/universe/NOPE` | Conflict `409`/`400` or idempotent documented response; `DELETE` non-existent returns `404` |
| `T2-UNI-05` | Empty watchlist edge case | Create watchlist with 0 items, select it in UI | Renders clean empty-state prompt (no crash, no broken table) |
| `T2-PRV-01` | Dishonest `is_live=true` with `YAHOO_FALLBACK` rejected | Validate schema with `source="YAHOO_FALLBACK", is_live=True` | Rejected (`ValidationError`) — honesty invariant strictly enforced |
| `T2-PRV-02` | Dishonest `is_live=true` with `REPLAY` / `SIMULATION` rejected | Validate schema with `source="HISTORICAL_REPLAY"|"SIMULATION", is_live=True` | Rejected (`ValidationError`) |
| `T2-PRV-03` | Dishonest `is_live=true` when `market_state != "OPEN"` | Validate `source="NSE_LIVE", market_state="CLOSED"|"PRE_OPEN"|"CLOSING"|"HOLIDAY"|"WEEKEND", is_live=True` | Rejected (`ValidationError`) |
| `T2-PRV-04` | Dishonest `is_live=true` when `stale=True` or `delay_minutes > 0` | Validate `source="NSE_LIVE", market_state="OPEN", stale=True` or `delay_minutes=15` with `is_live=True` | Rejected (`ValidationError`) |
| `T2-PRV-05` | Stale threshold boundary (`15,000ms` NSE / `60,000ms` Yahoo) | Quote age `14,999ms` vs `15,001ms` (NSE); `59,999ms` vs `60,001ms` (Yahoo) | `stale` flips `False → True` cleanly across threshold and badge updates |

### Area B: Market Clock & Resilience Guards Boundaries (F4, F5, F6, F7)
| ID | Case | Boundary / Adversarial Input | Expected Behavior |
|---|---|---|---|
| `T2-CLK-01` | Exact second boundaries around Pre-Open & Open | `08:59:59`, `09:00:00`, `09:05:00`, `09:14:59`, `09:15:00` IST | `CLOSED`, `PRE_OPEN (ORDER_ENTRY_ALL)`, `PRE_OPEN (ORDER_ENTRY_LIMIT_ONLY)`, `PRE_OPEN (BUFFER)`, `OPEN` |
| `T2-CLK-02` | Exact second boundaries around CAS 2.0 Closing | `15:29:59`, `15:30:00`, `15:39:59`, `15:40:00`, `15:45:00`, `15:50:00`, `15:59:59`, `16:00:00` IST | `OPEN`, `CLOSING (CAS_AUCTION)`, `CLOSING (CAS_AUCTION)`, `CLOSING (DERIVATIVES_TAIL)`, `CLOSING (TRANSITION)`, `CLOSING (POST_CLOSE)`, `CLOSING (POST_CLOSE)`, `CLOSED` |
| `T2-CLK-03` | Historical CAS 1.0 vs CAS 2.0 date cutover | `2026-12-04` vs `2026-12-07` | `session_regime_profile`: `"CAS_1_0"` vs `"CAS_2_0"` |
| `T2-CLK-04` | Year rollover & non-DST `Asia/Kolkata` | `2026-12-31T23:59:59+05:30` → `2027-01-01T00:00:00+05:30`; US DST transition date | Offset strictly `+05:30` year-round; holiday list switches cleanly to 2027 calendar |
| `T2-CLK-05` | Multi-day holiday/weekend gap `next_open_at_ist` | `2026-12-24T16:30:00+05:30` (Thu before Christmas Fri Dec 25 + Sat/Sun) | `next_open_at_ist` resolves to Mon `2026-12-28T09:15:00+05:30` (skips Fri holiday + weekend!) |
| `T2-DAT-01` | NSE `chart-databyindex-dynamic` `-19800s` timestamp quirk | Sample raw fake-UTC epoch `1798534800000` (NSE `09:00 IST` encoded as `09:00 UTC`) | Normalized output bar equals `09:00 IST` (`03:30 UTC`), NOT `14:30 IST` |
| `T2-DAT-02` | NSE string-encoded & Indian-formatted numerics | `"1.51 L"`, `"157.98 Cr"`, `"-441.85"`, `"-"` / `""` | Parsed cleanly to floats or `None`; zero `ValueError` |
| `T2-DAT-03` | Circuit breaker trip threshold (`2` vs `3` failures) | Trigger 2 consecutive errors → state stays `CLOSED`; 3rd error → `OPEN` | Cooldown progression `30s → 60s → 120s → 300s` capped; single `HALF_OPEN` probe recovers to `CLOSED` |
| `T2-DAT-04` | Rate-limiter burst exhaustion | Burst beyond token capacity | Throttles gracefully without throwing unhandled exceptions |
| `T2-DAT-05` | Yahoo bare UA `429` vs browser UA `200` (`@pytest.mark.live`) | Live fetch via `/api/candles` | Backend sends browser UA and succeeds; never exposes raw `429` crash |
| `T2-DAT-06` | `AUTO` vs `LIVE_ONLY` when upstream fails | Force upstream failure in `LIVE_ONLY` | Does NOT silently substitute `SIMULATION`/`REPLAY`; surfaces honest error/stale status with `is_live: false` |

### Area C: Replay, Simulation & WebSocket Boundaries (F8, F9, F16)
| ID | Case | Boundary / Adversarial Input | Expected Behavior |
|---|---|---|---|
| `T2-MOD-01` | Invalid mode / speed / scenario | `POST /api/system/mode {"mode":"MAGIC"}`; `POST /api/system/replay {"speed":99}` / `{"scenario":"MOON"}` | HTTP `422` validation error |
| `T2-MOD-02` | Replay deterministic seed reproducibility | Reset twice with same seed and advance 20 steps | Produces identical OHLC/tick trajectory |
| `T2-MOD-03` | Replay anchored to real positive last-close | Inspect generated bars across all 4 scenarios | All prices stay finite & strictly `> 0`, U-curve volume non-negative |
| `T2-MOD-04` | Rapid mode thrashing | Toggle `REPLAY → SIMULATION → REPLAY → AUTO` rapidly (4× in `< 1s`) | No race-condition crash, no orphan background tasks, final `/api/system/status` matches last accepted request |
| `T2-WS-01` | Malformed WS client message | Send `"not-json"`, `{}`, `{"action":"destroy"}` on `/ws/stream` | Server does not crash or kill other clients; emits error frame or ignores safely |
| `T2-WS-02` | Subscribe to invalid symbol/tf | `{"action":"subscribe","symbol":"NOPE","timeframe":"999m"}` | Clean rejection frame; connection stays usable for valid resubscribe |
| `T2-WS-03` | Abrupt WS disconnect & reconnect | Close socket without close frame; open new socket | Server cleans client count (`ws_clients` drops back); new client receives full stream |
| `T2-WS-04` | Client WS auto-reconnect & REST polling fallback | Playwright `page.route_web_socket` aborts `/ws/stream` for `> 12s`, then restores | UI shows `POLLING` badge, continues updating via `GET /api/snapshot` (~3s), reconnects WS cleanly on restore without page reload |
| `T2-WS-05` | Multi-client slow consumer isolation | Connect 2 WS clients; stall reading on Client A | Client B continues receiving coalesced `tick_batch` frames without head-of-line blocking |

### Area D: Technical Indicators & Signal Engine Boundaries (F10, F11)
| ID | Case | Boundary / Adversarial Input | Expected Behavior |
|---|---|---|---|
| `T2-TA-01` | Empty & single-bar series | `bars = []` and `bars = [bar0]` | Returns safe `null`/empty indicator values, zero `NaN`/`Inf`/`ZeroDivisionError` |
| `T2-TA-02` | Zero-volume index series | All bars `volume == 0` | `VWAP` & bands return `null`; `RVOL` returns `null` (no div-by-zero) |
| `T2-TA-03` | Constant flat-price series (`O=H=L=C=100`) | 60 identical bars | `ATR == 0`, `RSI == 50`, `BB_Upper == BB_Mid == BB_Lower == 100`, `%B` safe (`null` or finite, never `NaN`) |
| `T2-TA-04` | Monotonic strictly rising / falling series | 40 rising bars, then 40 falling bars | `RSI → 100.0` (all gains, `avg_loss == 0`) / `RSI → 0.0` (all losses) |
| `T2-TA-05` | Warmup boundary (`EMA50`, `RSI14`, `MACD`, `ADX28`) | Exact `N-1` vs `N` bars | Returns `null` at `N-1`, finite float at `N` (warmup renormalization keeps `bias_score` in `[-100, +100]` with `data_completeness_pct < 100`) |
| `T2-TA-06` | No-lookahead fractal swing pivots | Feed `N` bars, record confirmed pivots; append extreme future bar `N+1` | Pivots confirmed on bars `<= N - k - 1` never retroactively appear/disappear using bar `N+1` |
| `T2-TA-07` | Invalid `limit` & `tf` on `/api/candles` | `limit=0`, `limit=-5`, `limit=999999`, `tf=3h` | HTTP `422` (or safe documented clamp for large `limit` with zero OOM) |
| `T2-SIG-01` | Signal trigger time-window guard | Bars at `09:15`, `09:19`, `15:06`, `15:25` IST | Setups do NOT fire outside `09:20–15:05 IST` window |
| `T2-SIG-02` | 20-minute deduplication cooldown | Identical `(symbol, setup_type, direction)` trigger condition on 4 consecutive `5m` bars (`10:00`, `10:05`, `10:10`, `10:15`) | Only 1 signal emitted while prior active within `20m` window |
| `T2-SIG-03` | Signal expiry cutoff at `15:15 IST` | Active signal carried past `15:15 IST` without hitting SL/T1 | Transitions to `EXPIRED` |
| `T2-SIG-04` | Confidence clamping | Extreme confluence & extreme penalty fixtures | Always clamped strictly within `[10, 95]` |
| `T2-SIG-05` | `ORB_Range% > 1.8%` & `RVOL < threshold` suppression | Wide chaotic opening range (`2.5%`) breakout | `ORB_BREAKOUT` suppressed per rule |

### Area E: Charges, Position Sizing & Spread Boundaries (F12)
| ID | Case | Boundary / Adversarial Input | Expected Behavior |
|---|---|---|---|
| `T2-CHG-01` | **BSE Jan 1, 2027 transaction charge cutover** | Identical trade (`100 sh`, `1000 → 1010`, BSE) dated `2026-12-31` vs `2027-01-01` | `2026-12-31`: `0.00375%` → `txn=7.54`, `gst=8.59`, **`total=84.33`**; `2027-01-01`: `0.00300%` → `txn=6.03`, `gst=8.32`, **`total=82.55`** (`Δ = ₹1.78`) |
| `T2-CHG-02` | Brokerage ₹20 cap boundary | Order value `₹66,666` (`0.03% = ₹20.00`) vs `₹50,000` (`0.03% = ₹15.00`) vs `₹5,00,000` (capped at `₹20.00`) | Small order charges `₹15.00`/leg; large order caps at `₹20.00`/leg (never `₹150`) |
| `T2-CHG-03` | Zero / negative capital, qty, entry, or SL | `capital=0`, `capital=-10000`, `qty=0`, `qty=-5`, `entry=0`, `risk_pct=150` | HTTP `422` (or `recommended_qty == 0` with explicit validation message); never negative qty or div-by-zero |
| `T2-CHG-04` | `entry == stop_loss` (`risk_per_share == 0`) | `entry=1000, stop_loss=1000` | Rejected `422` or explicit safe error (zero `ZeroDivisionError`/`Infinity`) |
| `T2-CHG-05` | `ZERO` brokerage profile & GST exclusion check | `brokerage_mode=ZERO`, large trade | `brokerage == 0`, GST applies **only** to `exchange_txn + sebi` (NOT `stt` or `stamp_duty`) |
| `T2-CHG-06` | **15m-delayed BSE spread warning (`DELAYED_COMPARISON`)** | `|ts_nse - ts_bse| = 5.0s` vs `5.1s` vs `900s` (15m Yahoo `.BO` lag) | `5.0s`: synchronous comparison OK; `5.1s` & `900s`: flagged `DELAYED_COMPARISON` / `async_quotes == true`, `cost_viable == false` |
| `T2-CHG-07` | Sub-cost spread marked not viable | `|spread_pct| = 0.06%`, `round_trip_cost_pct = 0.08%` | `cost_viable == false` (must exceed `round_trip_cost_pct + 0.05%`) |

### Area F: Persistence, Alerts & Paper Trading Boundaries (F13, F14, F15)
| ID | Case | Boundary / Adversarial Input | Expected Behavior |
|---|---|---|---|
| `T2-DB-01` | Idempotent DB initialization | Run schema init / server restart twice against same DB | Existing watchlists, rules, signals, paper trades preserved; zero duplicate seeded rows |
| `T2-DB-02` | SQLite WAL concurrent read/write | Fire 10 parallel REST writes + reads during active replay tick writes | Zero `database is locked` 500s (`busy_timeout=5000` + WAL) |
| `T2-ALT-01` | **Cooldown deduplication** | Rule triggers at `t=0` with `cooldown_sec=300`; price oscillates across threshold 5 times inside `30s` | **Exactly 1** triggered alert logged during cooldown window |
| `T2-ALT-02` | Edge-triggered (no level-spam) | Price remains strictly above `CROSS_ABOVE` threshold for 10 consecutive ticks | Fires **once** on crossing edge, NOT 10 times |
| `T2-ALT-03` | Invalid alert threshold / operator | `metric="PRICE"`, `threshold=-10`, `cooldown_sec=-1`, `operator="BOGUS"` | HTTP `422` |
| `T2-ALT-04` | XSS payload in alert / watchlist / paper notes | Note/name `<img src=x onerror=alert(1)>` | Rendered escaped as literal text; zero script execution, zero `pageerror` |
| `T2-PAP-01` | Zero / negative / extreme qty paper order | `qty=0`, `qty=-10`, `qty=10**9` | HTTP `422` validation error |
| `T2-PAP-02` | Illogical SL/Target warning or validation | `BUY` with `stop_loss > current_ltp` or `target < current_ltp` | Rejected `422` with clear message (prevents bogus instant fill anomaly) |
| `T2-PAP-03` | Double-close already closed position | `POST /api/paper/positions/{id}/close` twice | Second call returns `409`/`400`/`404` cleanly; does NOT double-credit `realized_pnl` |
| `T2-PAP-04` | CSV formula injection escaping | Paper trade note `=CMD|' /C calc'!A0` or `+1+1` → export CSV | Safely neutralized (leading `'` or RFC-4180 escaped) and proper CSV quoting for commas/quotes/newlines |
| `T2-PAP-05` | Empty paper journal metrics & ratio guard | Fresh DB with 0 closed trades; then 1–5 closed trades (all wins, 0 losses) | `win_rate == 0`/`100`, `profit_factor` safe (never `NaN`/`Infinity`!), return/vol ratio explicitly labeled *"Per-Trade Return/Volatility Ratio"* when `< 20` trades |

### Area G: Browser UI Boundaries (F17–F21)
| ID | Case | Boundary / Adversarial Input | Expected Behavior |
|---|---|---|---|
| `T2-UI-01` | Shortcuts suppressed inside text inputs | Focus Search or Calculator input; press `1`, `2`, `3`, `Space`, `r` | Characters type into input; view does NOT switch & replay does NOT pause |
| `T2-UI-02` | Search modal zero-results & rapid close | Type `ZZZ_NO_MATCH` in `/`, then press `Esc` | Shows clean empty state; `Esc` closes modal cleanly |
| `T2-UI-03` | Dark terminal horizontal overflow at `1024×768` | Load all 5 views at `1024×768` | `scrollWidth <= innerWidth + 1` on every view |
| `T2-UI-04` | `prefers-reduced-motion: reduce` respected | Emulate reduced motion in Playwright | Price-flash animations suppressed / instant; app remains crisp |
| `T2-UI-05` | Invalid numeric entries in Risk Calc UI | Clear inputs or enter `-50`, `abc`, `0` | Inline validation message shown; zero `NaN`/`Infinity` rendered |
| `T2-UI-06` | `lightweight-charts` unmount cleanup on rapid tab spam | Switch `2 → 1 → 2 → 3 → 2 → 5 → 2` rapidly (10×) | Zero leaked duplicate `<canvas>` nodes inside chart container; zero console warnings/errors |

---

## 6. Tier 3 — Cross-Feature Combinations (Pairwise & Multi-Hop)

**18 high-value cross-feature tests** verifying contracts across module boundaries:

| ID | Combined Features | Scenario Flow | Cross-Feature Assertion |
|---|---|---|---|
| `T3-01` | Scanner → Terminal → Paper Trade (F19→F18→F15) | Click a symbol row in Scanner → loads in Terminal → click "Quick Paper Trade" from Setup Card | Terminal symbol matches clicked row; paper order prefills symbol/side/SL/T1 & executes at Terminal LTP |
| `T3-02` | Terminal Timeframe ↔ Indicators ↔ Chart Canvas (F10→F11→F18) | Switch `1m → 5m → 15m` while `VWAP+EMA+Supertrend` active | `/api/candles` bar spacing, indicator values, Bias Score, and canvas redraw stay synchronized |
| `T3-03` | Mode Switch → Hub → WS Broadcast → UI Badge (F8→F9→F16→F17/21) | Switch `REPLAY → SIMULATION` in Settings (View 5) | WS emits `status` event; Pulse/global top-bar badge flips `REPLAY → SIMULATION` (`is_live: false`) without page reload |
| `T3-04` | Replay Scenario + Speed → Alert Engine → UI Toast + Log (F8→F14→F16→F20) | Create tight alert rule, switch to `TREND_UP` `5x` | Replay tick crosses threshold → WS `alert_triggered` fires → non-blocking toast appears across ANY active view → logged in View 4 |
| `T3-05` | Universe CRUD → Scanner & Search & Watchlist (F2→F19→F21) | Add/remove a valid custom symbol in Settings Universe Manager | Immediately appears/disappears in Scanner table and `/` Search modal; graceful handling if referenced in a watchlist |
| `T3-06` | Risk Calculator ↔ Paper Trade ↔ Charges Parity (F12→F15→F20) | Compute charges in Risk Calc for `(qty, entry, exit, NSE)` → execute matching Paper Trade & close | Paper journal `entry_charges + exit_charges` matches Risk Calculator `total_charges` within `₹0.02` |
| `T3-07` | Signal Engine ↔ Terminal Chart Markers ↔ Signal Feed (F11→F18→F19) | Run `TREND_UP` replay until a setup triggers | Signal appears identically in Terminal chart markers (`createSeriesMarkers`), `/api/signals`, and View 3 Signal Feed with matching `id`, `direction`, `SL`, `T1` |
| `T3-08` | Live Exchange Toggle NSE↔BSE → Provenance Badge → Delay Notice (F3→F6→F7→F18) | On Terminal (`RELIANCE`), toggle `NSE` → `BSE` (`@pytest.mark.live` & simulated lag) | Chart & quote refetch `exchange=BSE`; badge honestly flips to `15m delayed` / `YAHOO_FALLBACK` (`is_live: false`) when BSE direct unavailable |
| `T3-09` | Provider Failure → Circuit Breaker → Health Matrix (F5→F7→F21) | Trip BSE (or simulated failing host) circuit breaker | Settings Provider Health Matrix reflects `OPEN` state + incremented error count + cooldown timer |
| `T3-10` | Spread Monitor ↔ Cost Calculator ↔ Pulse UI (F12→F17) | Dual-listed quotes with `spread_pct` both below and above cost threshold & async lag | Pulse Spread table flags `DELAYED_COMPARISON` when `|ts_nse - ts_bse| > 5s`, and `COST_VIABLE` strictly matches calculator cost formula |
| `T3-11` | WS Disconnect → REST Polling Fallback → Auto-Reconnect (F9→F16→F17) | Sever WS mid-session on Pulse while `REPLAY` plays | UI transitions to `POLLING` badge, quotes keep updating every ~3s via `/api/snapshot`, then resumes `WS` seamlessly |
| `T3-12` | Setup Card → "Load in Risk Calc" Prefill (F11→F12→F18→F20) | From Terminal Setup Card click "Load in Risk Calc" | Navigates to View 4 with `symbol`, `side`, `entry`, `stop_loss`, `target` pre-populated verbatim |
| `T3-13` | Fee Profile Change (Settings) → Risk Calc + Paper Engine (F12→F15→F21) | Change brokerage profile from `DISCOUNT_FLAT_20` to `ZERO` in Settings | Subsequent Risk Calc calls and new Paper orders compute `brokerage == 0.00` (and GST recomputes excluding brokerage) |
| `T3-14` | Watchlist/Alert/Universe Mutation → SQLite WAL → Hard Reload (F13→F14→F19→F21) | Create watchlist + add symbol + create alert rule → `page.reload()` | All state persists identically from SQLite after full SPA reload |
| `T3-15` | Market Clock State → Provenance → Signal Trigger Gate (F3→F4→F11) | Evaluate outside `09:20–15:05 IST` vs inside `OPEN` | Signal engine suppresses live setups outside window; provenance forces `is_live: false` whenever `market_state != "OPEN"` |
| `T3-16` | Server Restart → Full State Survival (F13→F15→F16) | Create rule, place paper order, close another, restart isolated `:8011` server pointing to same temp DB | Health returns `ok`; all rules, alerts, closed trades, open positions, and settings intact |
| `T3-17` | Scanner Filter + Active Symbol + Replay Step Update (F8→F9→F19) | Open Scanner filtered to `Vol Shock` while `REPLAY 5x` ticks | Row values (`LTP`, `% Chg`, `RVOL`) update live without losing user's active sort column or scroll position |
| `T3-18` | Search `/` Legacy Alias `TATAMOTORS` → Terminal `TMPV` → Watchlist Star (F2→F18→F13) | Press `/`, search `TATAMOTORS`, select result | Loads `TMPV` in Terminal with demerger banner; starring adds `TMPV` (not stale `TATAMOTORS`) to watchlist |

---

## 7. Tier 4 — Real-World Intraday Trader Scenarios

**8 realistic end-to-end workflows** executed in headless Chromium against the isolated `:8011` server (with `T4-04` also running in `@pytest.mark.live` mode where network permits).

| ID | Scenario Title | Mode & Setup | End-to-End Steps & Trader Success Criteria |
|---|---|---|---|
| `T4-01` | **Morning Pre-Open Scan & Gameplan** | `REPLAY` (anchored to real last close) + clock test fixture (`09:05 IST` Pre-Open) | 1. Open Pulse (View 1): inspect provenance badge, `PRE_OPEN` countdown, GIFT Nifty, FII/DII flows, Sector Heatmap, Breadth.<br>2. Jump to Scanner (View 3): sort by `RVOL` / `Bias Score`, filter `Bullish`.<br>3. Open top 2 candidates in Terminal (View 2): inspect CPR width (`NARROW`/`WIDE`) & PDH/PDL levels.<br>4. Star both into a custom `"Morning Plan"` watchlist & confirm persistence across reload. |
| `T4-02` | **ORB Breakout Trade Lifecycle** | `REPLAY` — `TREND_UP` scenario, speed `5x` | 1. Start replay, monitor Scanner until `ORB_BREAKOUT` (or active `LONG` setup) fires.<br>2. Click symbol → verify chart renders `createSeriesMarkers` arrow + Entry/SL/T1/T2 lines.<br>3. Launch Risk Calc from Setup Card → confirm qty respects `1%` risk cap.<br>4. Execute Paper `BUY` order with SL/T1 → verify live MTM ticks upward in View 4.<br>5. Advance replay until Target/SL hits (or manual close) → verify auto-close / close moves trade to journal, computes net P&L after charges, updates win rate & exports valid CSV. |
| `T4-03` | **VWAP Reclaim + Risk Sizing + Charges Check** | `REPLAY` — deterministic seed | 1. Verify exact `₹82.72` NSE benchmark in Risk Calc UI (100 sh `₹1,000 → ₹1,010`, breakeven `₹1,000.83`).<br>2. Compare against BSE `2026-12-31` (`₹84.33`) and `2027-01-01` (`₹82.55`) via API/fee-date toggle.<br>3. On Terminal, toggle `VWAP+Bands` & verify intraday `09:15 IST` anchor.<br>4. Execute micro-scalp trade (`+₹0.50/sh` gross on `₹1,000`) → confirm **negative net P&L** after statutory charges (prevents naive gross-P&L illusion!). |
| `T4-04` | **NSE/BSE Spread Delay Honesty Check** | `AUTO` (`@pytest.mark.live`) + deterministic async-quote fixture | 1. Open Pulse Spread table & Terminal for `RELIANCE` and `INFY`.<br>2. Toggle `NSE → BSE`: verify BSE quote clearly displays `"15m delayed"` / `YAHOO_FALLBACK`, `is_live: false`, and exact IST quote timestamp.<br>3. Verify NSE/BSE spread flags `DELAYED_COMPARISON` / `async_quotes` whenever `|ts_nse - ts_bse| > 5s`, and NEVER flags a delayed quote as `COST_VIABLE` arbitrage.<br>4. Capture `VS-07` screenshot and verify warning clarity. |
| `T4-05` | **Replay Stress Test at 10× Speed** | `REPLAY` — `VOLATILE_REVERSAL`, speed `10x`, active for `20s` | 1. Register 3 tight alert rules (with `cooldown_sec=10`) + open 2 paper positions.<br>2. Run `10x` speed while switching Views `1 → 2 → 3 → 4 → 2` and keeping WS open.<br>3. Assert: zero console/page/HTTP errors, zero `database is locked`, strictly increasing WS `seq`, coalescing keeps UI responsive (click latency `< 1s`), alert cooldown prevents spam flood, paper MTM & canvas stay finite and non-blank, zero horizontal overflow. |
| `T4-06` | **Outage / Fallback Graceful Degradation** | Simulated upstream failure + Playwright WS abort | 1. Simulate NSE/BSE blocked (circuit trips `CLOSED → OPEN` after 3 errors).<br>2. Confirm app degrades cleanly with zero HTTP 500s (`NSE_LIVE → YAHOO_FALLBACK → REPLAY`), honest badge + `fallback_reason` visible in popover, Health Matrix shows `OPEN` circuit.<br>3. Abort browser WS `/ws/stream` → verify UI enters `POLLING` badge and updates via 3s REST polling.<br>4. Restore WS → verify clean reconnection without page reload. |
| `T4-07` | **Intraday Short Reversal & SL Auto-Squareoff** | `SIMULATION` — `TREND_DOWN` scenario, speed `5x` | 1. Navigate to Terminal, observe bearish Bias Score (`< 0`) & red Supertrend.<br>2. Place Paper `SHORT` order with tight `stop_loss` above LTP.<br>3. Advance replay until SL triggers server-side → verify auto-close, `exit_reason`, negative realized P&L **plus** full statutory charges deducted (STT on entry sell leg, Stamp on exit buy leg).<br>4. Confirm journal drawdown/loss stats & profit factor remain finite (no `NaN`/`Infinity`). |
| `T4-08` | **Multi-Tab Persistence & Workspace Hygiene** | Two concurrent Playwright browser contexts (`Tab A`, `Tab B`) against shared `:8011` hub | 1. Both tabs connect WS simultaneously (`ws_clients >= 2`); verify single-hub broadcasting updates both.<br>2. Tab A creates watchlist `"Desk Alpha"`, adds `TMPV` (via `TATAMOTORS` alias), adds alert rule, changes fee profile.<br>3. Reload Tab B → assert Tab B reflects every persisted change.<br>4. Hard-restart `:8011` server (same temp DB) → verify survival; clean up temp DB cleanly on teardown. |

---

## 8. Coverage Thresholds & `TEST_READY.md` Gate Criteria

### 8.1 Quantitative Pass Thresholds
| Gate Metric | M5 Phase 1 Target (`TEST_READY.md`) | Notes |
|---|---|---|
| **Feature Inventory Mapped** | **23 / 23 (100%)** | Zero unassigned features |
| **Tier 1 (Happy Path)** | **100% PASS** (`>= 5` cases per major area; 64 planned) | Zero skips in deterministic mode |
| **Tier 2 (Boundary & Negative)** | **100% PASS** (`>= 5` cases per major area; 68 planned) | Includes dishonesty, BVA, XSS/CSV escaping |
| **Tier 3 (Cross-Feature)** | **100% PASS** (18 planned) | Multi-hop contract verification |
| **Tier 4 (Trader Scenarios)** | **100% PASS** (8 planned, min 6) | Includes 10× stress & outage degradation |
| **Live Smoke Suite (`-m live`)** | **100% honest provenance PASS** | Real NSE/Yahoo checked; degraded fallback still passes *if* honestly labeled |
| **Console / Page / HTTP >=400 Errors** | **0** unexpected across entire browser suite | Negative tests must explicitly declare expected 4xx |
| **Visual Screenshot QA** | **12 / 12 shots captured & inspected** (`1440×900` + `1024×768`) | Zero clipping, overlap, blank canvases, or horizontal overflow |
| **Data Honesty Audit** | **0 violations** | `is_live == true` NEVER observed on fallback/replay/sim/closed/stale/delayed |
| **Statutory Charge Parity** | **Exact to ₹0.02** | `₹82.72` NSE benchmark, `₹84.33 → ₹82.55` BSE Jan 1, 2027 switch |

### 8.2 `TEST_READY.md` Publication Criteria
The E2E Testing Track publishes `/home/antigravity/TEST_READY.md` ONLY when all conditions hold:
1. All Tier 1–4 test files exist under `/home/antigravity/tests/e2e/` (none in `.agents/teamwork/`), collect cleanly with `.venv/bin/pytest --collect-only tests/e2e`, and conform to frozen M0 contracts (`backend/schemas.py` & `frontend/src/types/contracts.ts`).
2. Prerequisite unit (`tests/unit/`), integration (`tests/integration/`), and frontend build (`npx tsc --noEmit && npm run build`) are green.
3. Deterministic E2E suite (`-m "not live"`) runs end-to-end against isolated `:8011` + temp DB with **100% pass rate** and leaves `data/terminal.db` untouched.
4. Live smoke suite (`-m "live"`) executes and documents exact observed upstream status (NSE HTTP/1.1, BSE circuit-breaker fallback, Yahoo `.NS` ~1s vs `.BO` 15m delayed) with **0 dishonesty violations**.
5. All 12 desktop/tablet screenshots are inspected via `view_file` with visual notes recorded (no unresolved P0/P1 layout/contrast/chart defects).
6. Any implementation bugs discovered during execution are **escalated** (never silently patched inside test code or worked around by weakening assertions).
7. `TEST_READY.md` lists exact commands, total pass/fail counts by tier, known non-deterministic variances, live-probe timestamp, and links to any escalated defects.

### 8.3 Defect Triage & Escalation Protocol
- **Test Defect** (selector typo, timing race before explicit WS readiness, wrong expected value vs `PROJECT.md`/E2 oracle): fix in test code and re-run affected test + tier.
- **Implementation Bug** (wrong charge math, dishonest `is_live`, unhandled 500, JS `pageerror`, blank canvas, broken overflow, missing feature): keep the strict failing assertion intact, capture minimal repro command + traceback/screenshot, escalate to the owning milestone implementer via orchestrator, and re-verify once fixed.
- **Tier 5 Transition:** Only after `TEST_READY.md` is green does M5 Phase 2 execute source-aware Tier 5 adversarial edge-case hardening and the final whole-project Forensic Audit (Feature 23).

---

*End of `TEST_INFRA.md`. Next step: Wait for M0 contract freeze (`backend/schemas.py`, `frontend/src/types/contracts.ts`, `.venv`, `INPULSE_DB_PATH` config) before authoring `tests/e2e/*`.*
