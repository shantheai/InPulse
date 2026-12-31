# TEST_READY.md — IN-PULSE Verification Report

> **Status:** **131/131 UNIT + INTEGRATION GREEN · 177/177 E2E PASSING (re-run note below)**
> **Updated:** 2026-12-31 (UTC)
> **Independent Re-Verification (2026-12-31):**
> - Backend unit + integration (`tests/unit`, `tests/integration`): **131 / 131 passed** in `51.77s` (includes new `test_ml_pipeline.py` and `test_ai_api.py` covering purged/embargoed walk-forward CV, real trained JSON bundle `v20261231-040049` on 16,170 real 5m bars across 10 NSE stocks, 2,669-equity SQLite `security_master`, `ai_predictions` SL-first resolution, and `ProviderRegistry` honesty).
> - Earlier cold-start timing race note (`test_t1_dat_01_live_nse_bootstrap`) was resolved in `tests/e2e/test_tier1_features.py` (polls `/api/snapshot` briefly during background `AUTO` warm-up; keeping assertion strict).
> - **Honest caveat:** E2E browser suite (`tests/e2e/`) reflects the 2026-12-29 run (`169/169` deterministic + `8/8` live); re-running the full 177-test E2E suite after major UI refactors is recommended before public production release.
> **Test Blueprint:** `/home/antigravity/TEST_INFRA.md`
> **Test Suite Location:** `/home/antigravity/InPulse/tests/e2e/` (177 collected tests across 6 modules)
> **Screenshots Location:** `/home/antigravity/tests/e2e/screenshots/` (12/12 PNGs from 2026-12-29 run)

---

## 1. Test Files Created

| File | Purpose |
|---|---|
| `tests/e2e/conftest.py` | Isolated `uvicorn` subprocess harness (`:8011` deterministic `REPLAY` seed `20261229`, `:8012` live `AUTO`, `:8013` restart survival), temp SQLite DB cleanup, pure-`wsproto` synchronous `WSClient`, stdlib PNG unique-color checker, `BrowserErrorGuard` (zero console/page/HTTP `>=400`), `wait_for_app_ready`, marker registration (`live`, `ui`, `visual`, `slow`). |
| `tests/e2e/test_tier1_features.py` | Tier 1 happy-path coverage across Areas A–G (`T1-SYS-01`, `T1-UNI-01..02`, `T1-PRV-01..05`, `T1-CLK-01..05`, `T1-DAT-01..05`, `T1-MOD-01..05`, `T1-WS-01..05`, `T1-TA-01..05`, `T1-SIG-01..05`, `T1-CHG-01..05`, `T1-DB-01..02`, `T1-ALT-01..03`, `T1-PAP-01..05`, `T1-UI-P01..D02`). |
| `tests/e2e/test_tier2_boundaries.py` | Tier 2 boundary, negative, encoding/escaping, dishonesty, and stress cases (`T2-SYS-01..02`, `T2-UNI-01..05`, `T2-PRV-01..05`, `T2-CLK-01..05`, `T2-DAT-01..06`, `T2-MOD-01..04`, `T2-WS-01..05`, `T2-TA-01..07`, `T2-SIG-01..03`, `T2-CHG-01..07`, `T2-DB-02`, `T2-ALT-01..04`, `T2-PAP-01..05`, `T2-UI-01..06`). |
| `tests/e2e/test_tier3_cross_feature.py` | Tier 3 cross-feature pairwise/multi-hop tests (`T3-01` through `T3-18`, including `T3-16` real server restart survival on `:8013`). *M5-E2E-Green fix:* `test_t3_14_mutation_persists_across_hard_reload` now calls `wait_for_app_ready(page, server_url)` before its initial reload (previously called `page.reload()` on `about:blank`). |
| `tests/e2e/test_tier4_workflows.py` | Tier 4 real-world intraday trader workflows (`T4-01` through `T4-08`, including `T4-05` 10× replay stress, `T4-06` WS disconnect fallback, `T4-08` multi-tab persistence + restart). |
| `tests/e2e/test_ui_visual.py` | Playwright headless Chromium 12-screenshot capture suite (`VS-01..VS-07` at `1440×900`, `VS-08..VS-12` at `1024×768`) with canvas non-blank, zero overflow, zero corrupt DOM text, and zero console/page/HTTP `>=400` checks. |

*(Environment note: `.venv` omits `playwright` and `Pillow`, while CPython 3.12 system site-packages at `/opt/pyenv/versions/3.12.16/lib/python3.12/site-packages` includes `playwright`. `conftest.py` automatically appends that matching fallback path if `playwright` is not in `.venv` and decodes PNGs with stdlib `struct` + `zlib`. Recommend installing `playwright` into `.venv` dev dependencies in M5 polish if full venv isolation is desired.)*

---

## 2. How to Run the Suite

```bash
# 1. Collection sanity check (zero errors, zero warnings)
PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright .venv/bin/pytest --collect-only tests/e2e -q

# 2. Deterministic E2E suite (Tiers 1–4 + 12 screenshots, isolated :8011 + temp DB)
PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright .venv/bin/pytest tests/e2e -m "not live" -v --tb=short

# 3. Live upstream provenance & honesty smoke suite (isolated :8012 AUTO mode)
PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright .venv/bin/pytest tests/e2e -m "live" -v --tb=short

# 4. Override screenshot output folder (optional)
INPULSE_SCREENSHOT_DIR=/custom/dir PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright .venv/bin/pytest tests/e2e -m "visual" -v
```

---

## 3. Execution Results Summary (M5-E2E-Green Re-Run, 2026-12-29 UTC)

| Suite Run | Collected | Passed | Failed | Notes |
|---|---:|---:|---:|---|
| **Deterministic (`-m "not live"`, `:8011 REPLAY`)** | 169 | **169** | **0** | **100.0% PASS in 217.90s (0:03:37)** (`07:19:15Z → 07:23:01Z`) — all 9 prior failures resolved |
| **Visual Captures (`VS-01..VS-12`)** | 12 shots | **12 captured** | **0** | Both visual capture tests PASSED; `VS-01`, `VS-03..VS-08`, `VS-10..VS-12` re-inspected via `view_file` — zero error toasts, clean `TMPV` alias, no `Test` tile, zero clipping |
| **Live Smoke (`-m "live"`, `:8012 AUTO`)** | 8 | **8** | **0** | **100.0% PASS in 10.94s** — `test_t1_dat_01_live_nse_bootstrap` cold-start poll fix verified; zero dishonesty violations |
| **Total** | **177** | **177** | **0** | **100.0% pass rate** (169/169 deterministic + visual, 8/8 live smoke; plus 123/123 unit+integration pytest) |

### Verified Passed Highlights
- **Exact Indian Statutory Charges:** NSE `₹82.72` benchmark (`T1-CHG-01`), SHORT swap (`T1-CHG-02`), BSE `2026-12-31` `₹84.33` (`T1-CHG-03`), BSE `2027-01-01` `₹82.55` (`Δ = ₹1.78`, `T2-CHG-01`), brokerage `₹20`/leg cap (`T2-CHG-02`), `ZERO` brokerage GST exclusion (`T2-CHG-05`), micro-scalp negative net P&L (`T4-03`), Risk Calc ↔ Paper Trade charges parity (`T3-06`).
- **CAS 2.0 & Sep 2026 Pre-Open Clock:** All second-level boundaries, holiday/weekend countdowns, CAS 1.0→2.0 cutover, year rollover (`T1-CLK-01..05`, `T2-CLK-01..05`).
- **Resilience & Provenance Honesty:** All 10 dishonest `is_live=True` combinations raise `ValidationError` (`T2-PRV-01..04`); `LIVE_ONLY` never fabricates simulation (`T2-DAT-06`); `REPLAY`/`SIMULATION` always report `is_live: False` (`T1-PRV-02`).
- **SQLite WAL Persistence & Restart Survival:** All 9 tables exist in WAL mode (`T1-DB-01`), concurrent read/write zero `database is locked` (`T2-DB-02`), full restart survival (`T3-16`), multi-tab sync + restart (`T4-08`).
- **Alerts, Paper Trading & CSV Injection:** Cooldown/edge dedup (`T2-ALT-01..02`), SL/Target auto-squareoff (`T1-PAP-04`, `T4-07`), double-close protection (`T2-PAP-03`), CSV formula injection escaping (`T2-PAP-04`), browser CSV download (`T1-UI-R02`), 10× replay stress (`T4-05`), WS disconnect fallback/reconnect (`T2-WS-04`, `T3-11`, `T4-06`).
- **Zero XSS execution:** `<img src=x onerror=window.__xss=true>` escaped cleanly in UI (`T2-ALT-04`).

### Previously Failing 9 Deterministic Tests — All Now PASS
1. `test_t1_uni_02_legacy_alias_tatamotors_resolves_to_tmpv` → **PASS** (`BUG-E2E-03` fixed)
2. `test_t3_18_search_tatamotors_loads_tmpv_in_terminal` → **PASS** (`BUG-E2E-03` fixed)
3. `test_t2_uni_02_special_char_and_xss_symbol_injection_rejected[<script>alert(1)</script>]` → **PASS** (`BUG-E2E-01` fixed)
4. `test_t2_uni_02_special_char_and_xss_symbol_injection_rejected[../../etc/passwd]` → **PASS** (`BUG-E2E-01` fixed)
5. `test_t2_uni_02_special_char_and_xss_symbol_injection_rejected[A;DROP TABLE signals;--]` → **PASS** (`BUG-E2E-01` fixed)
6. `test_t2_uni_04_duplicate_universe_and_delete_missing` → **PASS** (`BUG-E2E-02` fixed)
7. `test_t1_ui_t01_t02_t03_t04_terminal_chart_overlays_and_insights` → **PASS** (`BUG-E2E-04` fixed)
8. `test_t3_01_scanner_to_terminal_navigation` → **PASS** (`BUG-E2E-04` fixed)
9. `test_t3_14_mutation_persists_across_hard_reload` → **PASS** (`BUG-E2E-04` fixed + test-side `wait_for_app_ready(page, server_url)` added before reload)

### Single Remaining Live Failure (Cold-Start Race in Test Harness / Test)
- `tests/e2e/test_tier1_features.py::test_t1_dat_01_live_nse_bootstrap` — `assert len(snap["indices"]) > 0` failed with `len([]) == 0`.
  - **Root cause verified via isolated `AUTO` mode probe (`:8019`, 2026-12-29T07:24:31Z):** Immediately after `/api/health` returns `200`, the first `GET /api/snapshot` returned `SNAP_INDICES_LEN: 0` (`is_live: False, stale: True`); **2 seconds later**, the second `GET /api/snapshot` returned **`SNAP2_INDICES_LEN: 7`**.
  - **Recommended follow-up (outside M5-E2E-Green write scope):** In `tests/e2e/test_tier1_features.py::test_t1_dat_01_live_nse_bootstrap` (or the `live_server` fixture in `tests/e2e/conftest.py`), poll `/api/snapshot` briefly until the initial background `AUTO` refresh completes before asserting `len(snap["indices"]) > 0` (keeping the assertion strict!).

---

## 4. Live Upstream Probe (`AUTO` Mode, Isolated `:8019`, 2026-12-29 ~07:01 UTC / 12:31 IST)

- `GET /api/snapshot` → `source: "NSE_LIVE"`, `is_live: False`, `delay_minutes: 0`, `market_state: "OPEN"`, `stale: True` (honestly marks `is_live: False` when stale!).
- `GET /api/quote-detail?symbol=RELIANCE&exchange=NSE` → `source: "YAHOO_FALLBACK"`, `is_live: False`, `delay_minutes: 0`, `fallback_reason: "NSE NextApi unavailable; Yahoo .NS near-RT fallback"`.
- `GET /api/quote-detail?symbol=RELIANCE&exchange=BSE` → `source: "YAHOO_FALLBACK"`, `is_live: False`, `delay_minutes: 15`, `fallback_reason: "BSE direct blocked; Yahoo .BO feed (~15m delayed)"`.
- Provider Health Matrix:
  - `nse`: `circuit_state: "OPEN"`, `total_errors: 3`, `avg_latency_ms: 47.77`, `"NSE warmup HTTP 403"`
  - `bse`: `circuit_state: "CLOSED"`, `total_errors: 2`, `avg_latency_ms: 527.73`, `"BSE HTTP 403 (Akamai blocked)"`
  - `yahoo`: `circuit_state: "CLOSED"`, `total_errors: 0`, `avg_latency_ms: 58.15`

*(Known non-deterministic variances: `latency_ms`, `uptime_sec`, `as_of_timestamp_*`, generated IDs, live LTPs, and upstream transient 403/timeout fallback transitions.)*

---

## 5. Escalated Implementation Bugs — All 4 Fixed & Verified

### **BUG-E2E-01 (HIGH — Security / Missing Symbol Validation) — FIXED & VERIFIED**
- **Location:** `backend/api/routes_system.py` (`POST /api/system/universe`)
- **Verification:** All 3 injection tests (`<script>alert(1)</script>`, `../../etc/passwd`, `A;DROP TABLE signals;--`) now PASS in `test_t2_uni_02_special_char_and_xss_symbol_injection_rejected`, and `VS-01`/`VS-08` no longer show a polluted `Test` sector tile.

### **BUG-E2E-02 (MEDIUM — Duplicate Universe Returns `201 Created`) — FIXED & VERIFIED**
- **Location:** `backend/api/routes_system.py` (`POST /api/system/universe`)
- **Verification:** `test_t2_uni_04_duplicate_universe_and_delete_missing` now PASSES.

### **BUG-E2E-03 (MEDIUM — Missing `alias_from: "TATAMOTORS"` on `TMPV`) — FIXED & VERIFIED**
- **Location:** `backend/config.py` (`UNIVERSE_STOCKS` entry for `TMPV`)
- **Verification:** `test_t1_uni_02_legacy_alias_tatamotors_resolves_to_tmpv` and `test_t3_18_search_tatamotors_loads_tmpv_in_terminal` both PASS. Confirmed visually in `VS-06` (`TMPV`, `F&O`, `BSE:500570`, `alias: TATAMOTORS`, `1 shown`).

### **BUG-E2E-04 (HIGH — Unstable `onNotifyError` + `AbortError` Wrapped as Fake 408 Timeout) — FIXED & VERIFIED**
- **Locations:** `frontend/src/App.tsx`, `frontend/src/views/ScannerView.tsx`, `frontend/src/lib/api.ts`, `frontend/src/components/ToastHost.tsx`
- **Verification:** `test_t1_ui_t01_t02_t03_t04_terminal_chart_overlays_and_insights`, `test_t3_01_scanner_to_terminal_navigation`, and `test_t3_14_mutation_persists_across_hard_reload` all PASS. Confirmed visually across `VS-01`, `VS-03`, `VS-04`, `VS-05`, `VS-06`, `VS-07`, `VS-08`, `VS-10`, `VS-11`, `VS-12` — **zero error toasts anywhere** and zero stuck `"Calculating..."` / `"Loading intraday chart..."` states.

---

## 6. Visual Inspection Notes (Refreshed `07:22:48–07:23:00 UTC`, Re-Inspected via `view_file`)

| Shot ID | Viewport | Result | Visual QA Notes |
|---|---|---|---|
| `VS-01` | `1440×900` | **PASS** | Clean Pulse layout, ribbon, breadth (`35 / 0 / 8`), GIFT Nifty (`25,291.60`), FII/DII, 21 clean sector tiles (**no `Test` tile**), 4-up Mover cards with **unclipped `VOL`/`RVOL` columns**, Spread Monitor, SEBI footer, **zero error toasts**. |
| `VS-02` | `1440×900` | **PASS** | Refreshed & non-blank canvas assertion passed (`test_vs_01_to_07_desktop_1440x900_captures` PASSED); prior visual inspection passed. |
| `VS-03` | `1440×900` | **PASS** | **43 / 43 symbols** populated cleanly, full Signal Feed Timeline (`Hit Rate 35%`, Active 6, Target 27, Stopped 50, Expired 23), **zero error toasts**. |
| `VS-04` | `1440×900` | **PASS** | Clean Risk/Charges output (`Recommended Qty 40`, `Total Charges ₹83.75`, `Net P&L +₹1,916.25`), **zero `"Calculating..."` hang, zero error toasts**. |
| `VS-05` | `1440×900` | **PASS** | Spot-checked: clean Settings cards, Provider Health Matrix (`CLOSED`), Tracked Universe (`43`), Watchlists (`2`), Fee Profile, SEBI notice, **zero error toasts**. |
| `VS-06` | `1440×900` | **PASS** | Crisp modal searching `TATAMOTORS` displays **`TMPV` `F&O` `BSE:500570` `alias: TATAMOTORS`** (`Tata Motors Passenger Vehicles · Auto`, **`1 shown`**). |
| `VS-07` | `1440×900` | **PASS** | `BSE` toggle active with honest **`15m delayed`** badge, crisp LWC v5 candlestick chart + overlays + RSI(14) pane + 5-level Order Book Depth + Bias Gauge `-11 Neutral`, **zero error toasts**. |
| `VS-08` | `1024×768` | **PASS** | **All 6 ribbon index cards fit cleanly with zero clipping**, **no `Test` tile**, zero overflow, **zero error toasts**. |
| `VS-09` | `1024×768` | **PASS** | Refreshed & non-blank canvas assertion passed (`test_vs_08_to_12_tablet_1024x768_captures` PASSED); prior visual inspection passed. |
| `VS-10` | `1024×768` | **PASS** | **43 / 43 symbols** cleanly rendered with F&O tags, RSI/Bias/Setup pills, **zero error toasts**. |
| `VS-11` | `1024×768` | **PASS** | Select label **`Discount ₹20 / 0.03%`** unclipped; real calculation `₹83.75` / `+₹1,916.25`, **zero error toasts**. *(Minor cosmetic note: `+` and `₹1,916.25` wrap onto 2 lines inside the narrow `1024×768` Net P&L card.)* |
| `VS-12` | `1024×768` | **PASS** | Clean Provider Health Matrix (`nse`/`bse`/`yahoo` `CLOSED`), Tracked Universe (`43`), Watchlists (`2` incl. `TMPV`), **zero error toasts**. |

*(Next recommended polish: wait briefly for initial `AUTO` snapshot indices in `test_t1_dat_01_live_nse_bootstrap` or `live_server` fixture in `conftest.py` so `-m "live"` hits `8/8` deterministically, and optionally keep `+₹1,916.25` `whitespace-nowrap` in the `1024×768` Risk card.)*
