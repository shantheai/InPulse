# InPulse (`IN-PULSE`)

Real-time **NSE/BSE intraday trading insights, analytics, scanner, statutory charge calculator, and paper-trading terminal**.

- **App Name:** `InPulse` (`IN-PULSE`)
- **Android Package Name:** `com.inpulse.terminal`
- **Backend:** Python 3.12 · FastAPI · Uvicorn (`wsproto`) · SQLite WAL
- **Frontend:** React 19 · TypeScript · Vite · Tailwind CSS v4 · TradingView `lightweight-charts` v5
- **Android Shell:** Capacitor 7 (`com.inpulse.terminal`)

## Features

- **Market Pulse:** Index ribbon (`NIFTY 50`, `BANKNIFTY`, `SENSEX`, `INDIA VIX`, `NIFTY IT`, `FINNIFTY`), market breadth, GIFT Nifty, FII/DII flows, sector performance heatmap, gainers/losers/volume shockers/most active, and NSE vs BSE spread monitor with cost-viability check.
- **Intraday Chart Terminal:** Candlesticks, VWAP ±1σ, EMA 9/21/50, Supertrend, Bollinger Bands, ORB 15m, CPR/Pivots, RSI(14) & MACD panes, 5-level order book depth, and 5-factor Composite Bias gauge (`-100` to `+100`).
- **Scanner & Signal Feed:** Full-universe technical screener with 7 intraday setup detectors and outcome tracking (Active / Target Hit / Stopped Out / Expired).
- **Risk, Alerts & Paper Journal:** Exact date-aware Indian statutory charge calculator (NSE/BSE intraday schedule incl. the Jan 1, 2027 BSE rate revision), edge-triggered alert rules with cooldowns, and local paper trading blotter with CSV export.
- **Honest Data Provenance:** Hybrid ingestion combining NSE NextApi (HTTP/1.1 + cookie warmup), Yahoo `.NS` near-RT bars, and Yahoo `.BO` / `^BSESN` (explicitly badged delayed since direct BSE APIs are Akamai-blocked). Deterministic **REPLAY** & **SIMULATION** engines are always explicitly badged (`is_live: false`).

## Quick Start (Backend + Web UI)

```bash
python3 -m venv .venv
.venv/bin/pip install -e ".[dev]"
npm --prefix frontend ci
./start.sh --host 0.0.0.0 --port 8000
```

Open `http://127.0.0.1:8000` in your browser.

## Android APK (Automated via GitHub Actions)

Every push to `main` runs [`.github/workflows/build-apk.yml`](.github/workflows/build-apk.yml), which:

1. Builds the React/Vite bundle (`frontend/dist`).
2. Syncs it into the Capacitor Android project (`com.inpulse.terminal`).
3. Compiles `InPulse-debug.apk` with JDK 21 & Android SDK.
4. Uploads the APK as a GitHub Actions artifact (`InPulse-Android-APK`) and publishes it to the **`latest` GitHub Release**.

### Connecting the Android App to Your Backend

The APK wraps the React terminal UI. On first launch on your phone:

1. Run the FastAPI backend on your machine or a hosted server (`./start.sh --host 0.0.0.0 --port 8000`).
2. In the app, open **Data / Settings → Backend Server URL**.
3. Enter your backend URL (e.g. `http://192.168.1.50:8000` on the same Wi-Fi, or `https://your-host`) and tap **Save & Reload**.

### Building the APK Locally

```bash
cd frontend
npm ci
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
```

Output: `frontend/android/app/build/outputs/apk/debug/app-debug.apk`.

## Testing

```bash
# Backend unit & integration tests
.venv/bin/pytest tests/unit tests/integration -q

# Frontend typecheck & production build
cd frontend && npx tsc --noEmit && npm run build
```

See [`TEST_READY.md`](TEST_READY.md) for the full E2E verification report (177/177 E2E tests and 123/123 unit/integration tests passing).

## Disclaimer

> Educational and analytical insights only — **not SEBI-registered investment advice**. Paper trading executes locally for simulation and journaling only; no real broker orders are placed. Delayed, replayed, and simulated feeds are always explicitly badged and never presented as live exchange data.
