import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import type {
  AppSettings,
  BrokerageMode,
  CandleBar,
  Exchange,
  IndexQuote,
  InstrumentInfo,
  MarketBreadth,
  MarketSnapshot,
  Quote,
  SignalRecord,
  SystemStatus,
  TradeSetup,
  TriggeredAlert,
  Watchlist,
  WSEnvelope,
} from "./types/contracts";
import { api } from "./lib/api";
import { setServerBaseUrl, setStandaloneOverride } from "./lib/serverConfig";
import { resolvePendingPredictions } from "./lib/predictionTracker";
import { MarketWSClient, type ConnectionState } from "./lib/wsClient";
import { Shell, type ViewId } from "./components/Shell";
import { SearchModal } from "./components/SearchModal";
import { MAX_VISIBLE_TOASTS, ToastHost, type ToastItem, type ToastKind } from "./components/ToastHost";
import { PulseView } from "./views/PulseView";
import { TerminalView } from "./views/TerminalView";
import { ScannerView, type ScannerMode } from "./views/ScannerView";
import { NewsView } from "./views/NewsView";
import { RiskPaperView, type RiskPrefill } from "./views/RiskPaperView";
import { SettingsView } from "./views/SettingsView";

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isQuoteLike(val: unknown): val is Quote {
  return (
    isRecord(val) &&
    typeof val.symbol === "string" &&
    typeof val.ltp === "number" &&
    Number.isFinite(val.ltp)
  );
}

function isIndexLike(val: unknown): val is IndexQuote {
  return (
    isRecord(val) &&
    typeof val.name === "string" &&
    typeof val.last === "number" &&
    Number.isFinite(val.last)
  );
}

function isCandleBarLike(val: unknown): val is CandleBar {
  return (
    isRecord(val) &&
    typeof val.time === "number" &&
    typeof val.open === "number" &&
    typeof val.high === "number" &&
    typeof val.low === "number" &&
    typeof val.close === "number"
  );
}

function isInteractiveInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return target.isContentEditable;
}

export function App() {
  const [snapshot, setSnapshot] = useState<MarketSnapshot | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<ViewId>("pulse");
  const [scannerInitialMode, setScannerInitialMode] = useState<ScannerMode>("LIVE");
  const [selectedSymbol, setSelectedSymbol] = useState("RELIANCE");
  const [selectedExchange, setSelectedExchange] = useState<Exchange>("NSE");
  const [selectedTf, setSelectedTf] = useState("5m");
  const [searchOpen, setSearchOpen] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const [isRefreshing, setIsRefreshing] = useState(false);

  const [universe, setUniverse] = useState<InstrumentInfo[]>([]);
  const [watchlists, setWatchlists] = useState<Watchlist[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [flashMap, setFlashMap] = useState<Record<string, "up" | "down">>({});
  const [liveBarUpdate, setLiveBarUpdate] = useState<{
    symbol: string;
    exchange: Exchange;
    timeframe: string;
    bar: CandleBar;
  } | null>(null);
  const [riskPrefill, setRiskPrefill] = useState<RiskPrefill | null>(null);
  const [unackedAlertCount, setUnackedAlertCount] = useState(0);
  const [openPositionCount, setOpenPositionCount] = useState(0);
  const [paperRefreshToken, setPaperRefreshToken] = useState(0);

  // Configurable calculator defaults synced with SettingsView
  const [calcDefaults, setCalcDefaults] = useState<{
    capital: number;
    riskPct: number;
    leverage: number;
    brokerageMode: BrokerageMode;
    flatCap: number;
    brokerPct: number;
  }>({
    capital: 100000,
    riskPct: 1,
    leverage: 5,
    brokerageMode: "DISCOUNT_FLAT_20",
    flatCap: 20,
    brokerPct: 0.0003,
  });

  const wsRef = useRef<MarketWSClient | null>(null);
  const flashTimersRef = useRef<Map<string, number>>(new Map());
  const toastCounterRef = useRef(0);
  const statusRef = useRef<SystemStatus | null>(null);
  const searchOpenRef = useRef(false);

  statusRef.current = snapshot?.status ?? null;
  searchOpenRef.current = searchOpen;

  const pushToast = useCallback(
    (
      title: string,
      message: string,
      kind: ToastKind = "info",
      opts?: { actionLabel?: string; onAction?: () => void; durationMs?: number },
    ): void => {
      const now = Date.now();
      toastCounterRef.current += 1;
      const nextId = `toast-${toastCounterRef.current}-${now}`;
      const dedupeKey = `${kind}::${title}::${message}`;
      setToasts((prev) => {
        const existingIndex = prev.findIndex(
          (t) => `${t.kind}::${t.title}::${t.message}` === dedupeKey,
        );
        if (existingIndex !== -1) {
          const existing = prev[existingIndex];
          if (existing) {
            const updated: ToastItem = {
              ...existing,
              count: (existing.count ?? 1) + 1,
              updatedAt: now,
              actionLabel: opts?.actionLabel ?? existing.actionLabel,
              onAction: opts?.onAction ?? existing.onAction,
              durationMs: opts?.durationMs ?? existing.durationMs,
            };
            const rest = prev.filter((_, idx) => idx !== existingIndex);
            return [...rest, updated].slice(-MAX_VISIBLE_TOASTS);
          }
        }
        return [
          ...prev,
          {
            id: nextId,
            title,
            message,
            kind,
            count: 1,
            updatedAt: now,
            actionLabel: opts?.actionLabel,
            onAction: opts?.onAction,
            durationMs: opts?.durationMs,
          },
        ].slice(-MAX_VISIBLE_TOASTS);
      });
    },
    [],
  );

  const handleNotifyError = useCallback(
    (title: string, message: string): void => {
      pushToast(title, message, "error");
    },
    [pushToast],
  );

  const handleNotify = useCallback(
    (title: string, message: string, kind: ToastKind): void => {
      pushToast(title, message, kind);
    },
    [pushToast],
  );

  const handleOpenSearch = useCallback((): void => {
    setSearchOpen(true);
  }, []);

  const handleCloseSearch = useCallback((): void => {
    setSearchOpen(false);
  }, []);

  const handleStatusUpdated = useCallback((nextStatus: SystemStatus): void => {
    setSnapshot((prev) =>
      prev ? { ...prev, status: nextStatus, meta: nextStatus.meta } : prev,
    );
  }, []);

  const handleUniverseChanged = useCallback((): void => {
    api.getUniverse().then(setUniverse).catch(() => {
      // non-fatal
    });
  }, []);

  const handleWatchlistsChanged = useCallback((): void => {
    api.getWatchlists().then(setWatchlists).catch(() => {
      // non-fatal
    });
  }, []);

  const dismissToast = useCallback((id: string): void => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const triggerFlash = useCallback((key: string, dir: "up" | "down"): void => {
    setFlashMap((prev) => ({ ...prev, [key]: dir }));
    const prevTimer = flashTimersRef.current.get(key);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
    }
    const timer = window.setTimeout(() => {
      flashTimersRef.current.delete(key);
      setFlashMap((prev) => {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      });
    }, 650);
    flashTimersRef.current.set(key, timer);
  }, []);

  const loadBootstrap = useCallback((): void => {
    setBootError(null);
    api
      .getSnapshot()
      .then((snap) => {
        setSnapshot(snap);
        setUnackedAlertCount(snap.active_alerts.filter((a) => !a.acknowledged).length);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : "Unable to connect to IN-PULSE API";
        setBootError(msg);
      });

    api.getUniverse().then(setUniverse).catch(() => {
      // Non-fatal; SearchModal also indexes quotes from snapshot
    });
    api.getWatchlists().then(setWatchlists).catch(() => {
      // Non-fatal during bootstrap
    });
    api
      .getSettings()
      .then((s) => {
        setCalcDefaults({
          capital: s.default_capital,
          riskPct: s.default_risk_pct,
          leverage: s.default_leverage,
          brokerageMode: s.brokerage_mode,
          flatCap: s.broker_flat_cap,
          brokerPct: s.broker_pct,
        });
      })
      .catch(() => {
        // Use standard defaults if endpoint unavailable
      });
    api
      .getPaperSummary()
      .then((summary) => setOpenPositionCount(summary.open_positions.length))
      .catch(() => {
        // Non-fatal during bootstrap
      });
  }, []);

  const handleForceRefresh = useCallback((): void => {
    setIsRefreshing(true);
    api
      .forceRefresh()
      .then((nextStatus) => {
        setSnapshot((prev) => (prev ? { ...prev, status: nextStatus, meta: nextStatus.meta } : prev));
        return api.getSnapshot();
      })
      .then((fresh) => {
        setSnapshot(fresh);
        setIsRefreshing(false);
        pushToast("Data refreshed", "Live snapshot updated from hub.", "success", { durationMs: 3000 });
      })
      .catch((err: unknown) => {
        setIsRefreshing(false);
        pushToast("Refresh failed", err instanceof Error ? err.message : "Error", "error");
      });
  }, [pushToast]);

  const handleWSEvent = useCallback(
    (env: WSEnvelope): void => {
      const payload = env.payload;

      if (env.type === "tick_batch") {
        const rawQuotes = Array.isArray(payload.quotes) ? payload.quotes : [];
        const rawIndices = Array.isArray(payload.indices) ? payload.indices : [];
        const incomingQuotes = rawQuotes.filter(isQuoteLike);
        const incomingIndices = rawIndices.filter(isIndexLike);

        if (incomingQuotes.length === 0 && incomingIndices.length === 0) return;

        setSnapshot((prev) => {
          if (!prev) return prev;

          const qMap = new Map<string, Quote>();
          for (const q of prev.quotes) qMap.set(`${q.exchange}:${q.symbol}`, q);
          for (const q of incomingQuotes) {
            const key = `${q.exchange}:${q.symbol}`;
            const old = qMap.get(key);
            if (old && old.ltp !== q.ltp) {
              triggerFlash(key, q.ltp > old.ltp ? "up" : "down");
            }
            qMap.set(key, q);
          }

          const iMap = new Map<string, IndexQuote>();
          for (const idx of prev.indices) iMap.set(idx.name, idx);
          for (const idx of incomingIndices) {
            const old = iMap.get(idx.name);
            if (old && old.last !== idx.last) {
              triggerFlash(`IDX:${idx.name}`, idx.last > old.last ? "up" : "down");
            }
            iMap.set(idx.name, idx);
          }

          return {
            ...prev,
            quotes: Array.from(qMap.values()),
            indices: Array.from(iMap.values()),
          };
        });
        return;
      }

      if (env.type === "candle_update") {
        const sym = typeof payload.symbol === "string" ? payload.symbol : null;
        const ex =
          payload.exchange === "NSE" || payload.exchange === "BSE" || payload.exchange === "MIXED"
            ? payload.exchange
            : "NSE";
        const tf = typeof payload.tf === "string" ? payload.tf : typeof payload.timeframe === "string" ? payload.timeframe : "5m";
        const bar = isCandleBarLike(payload.bar) ? payload.bar : isCandleBarLike(payload) ? payload : null;
        if (sym && bar) {
          setLiveBarUpdate({ symbol: sym, exchange: ex, timeframe: tf, bar });
        }
        return;
      }

      if (env.type === "breadth" && isRecord(payload)) {
        const b = isRecord(payload.breadth) ? payload.breadth : payload;
        if (typeof b.advances === "number" && typeof b.declines === "number") {
          setSnapshot((prev) => (prev ? { ...prev, breadth: b as unknown as MarketBreadth } : prev));
        }
        return;
      }

      if (env.type === "signals") {
        const list = Array.isArray(payload.signals) ? (payload.signals as SignalRecord[]) : [];
        if (list.length > 0) {
          setSnapshot((prev) => {
            if (!prev) return prev;
            const byId = new Map<string, SignalRecord>();
            for (const s of list) byId.set(s.id, s);
            for (const s of prev.signals) {
              if (!byId.has(s.id)) byId.set(s.id, s);
            }
            return {
              ...prev,
              signals: Array.from(byId.values())
                .sort((a, b) => b.created_at_ms - a.created_at_ms)
                .slice(0, 40),
            };
          });
        }
        return;
      }

      if (env.type === "alert_triggered") {
        const alertObj = (isRecord(payload.alert) ? payload.alert : payload) as unknown as TriggeredAlert;
        if (alertObj && typeof alertObj.symbol === "string" && typeof alertObj.message === "string") {
          setSnapshot((prev) => {
            if (!prev) return prev;
            const nextAlerts = [
              alertObj,
              ...prev.active_alerts.filter((a) => a.id !== alertObj.id),
            ].slice(0, 30);
            setUnackedAlertCount(nextAlerts.filter((a) => !a.acknowledged).length);
            return { ...prev, active_alerts: nextAlerts };
          });
          // Avoid surfacing background toast while native modal dialog is open (MWG toast guide)
          if (!searchOpenRef.current) {
            pushToast(`Alert: ${alertObj.symbol}`, alertObj.message, "alert", {
              actionLabel: "Open Terminal",
              onAction: () => {
                setSelectedSymbol(alertObj.symbol);
                setSelectedExchange(alertObj.exchange);
                setActiveView("terminal");
              },
            });
          }
        }
        return;
      }

      if (env.type === "paper_update") {
        setPaperRefreshToken((n) => n + 1);
        return;
      }

      if (env.type === "status" && isRecord(payload)) {
        const nextStatus = (isRecord(payload.status) ? payload.status : payload) as unknown as SystemStatus;
        if (nextStatus && typeof nextStatus.mode === "string") {
          setSnapshot((prev) => (prev ? { ...prev, status: nextStatus, meta: nextStatus.meta ?? prev.meta } : prev));
        }
      }
    },
    [pushToast, triggerFlash],
  );

  // Bootstrap + WebSocket connection lifecycle
  useEffect(() => {
    loadBootstrap();

    const client = new MarketWSClient({
      onEvent: handleWSEvent,
      onSnapshotFallback: (snap) => {
        setSnapshot(snap);
        setUnackedAlertCount(snap.active_alerts.filter((a) => !a.acknowledged).length);
      },
      onStateChange: setConnectionState,
      onError: () => {
        // Fallback polling banner already reflects degraded state
      },
    });
    wsRef.current = client;
    client.start();

    const flashTimers = flashTimersRef.current;
    return () => {
      client.destroy();
      wsRef.current = null;
      for (const timer of flashTimers.values()) {
        window.clearTimeout(timer);
      }
      flashTimers.clear();
    };
  }, [handleWSEvent, loadBootstrap]);

  // Keep WS subscription synced to active Terminal symbol/exchange/timeframe
  useEffect(() => {
    wsRef.current?.subscribe(selectedSymbol, selectedExchange, selectedTf);
  }, [selectedSymbol, selectedExchange, selectedTf]);

  // Auto-resolve pending AI Prediction Journal entries whenever quotes update
  useEffect(() => {
    if (!snapshot?.quotes || snapshot.quotes.length === 0) return;
    resolvePendingPredictions(snapshot.quotes);
  }, [snapshot?.quotes]);

  // Global keyboard shortcuts: / search, 1-5 views, Space replay play/pause, R refresh, Esc close
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "Escape") {
        if (searchOpenRef.current) setSearchOpen(false);
        return;
      }

      if (isInteractiveInput(e.target)) return;

      if (e.key === "/") {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }

      if (e.key === "1") {
        setActiveView("pulse");
      } else if (e.key === "2") {
        setActiveView("terminal");
      } else if (e.key === "3") {
        setActiveView("scanner");
      } else if (e.key === "4") {
        setActiveView("news");
      } else if (e.key === "5") {
        setActiveView("risk");
      } else if (e.key === "6") {
        setActiveView("settings");
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        handleForceRefresh();
      } else if (e.key === " ") {
        // Do not hijack Space when a button or link is focused
        if (e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement) return;
        e.preventDefault();
        const curStatus = statusRef.current;
        if (curStatus) {
          const action = curStatus.replay_playing ? "pause" : "play";
          api
            .controlReplay({ action })
            .then((next) => {
              setSnapshot((prev) => (prev ? { ...prev, status: next, meta: next.meta } : prev));
              pushToast(
                action === "play" ? "Replay resumed" : "Replay paused",
                `Mode: ${next.mode} · Speed ${next.replay_speed}x`,
                "info",
                { durationMs: 2500 },
              );
            })
            .catch((err: unknown) => {
              pushToast("Replay toggle failed", err instanceof Error ? err.message : "Error", "error");
            });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleForceRefresh, pushToast]);

  const handleOpenSymbol = useCallback((symbol: string, exchange: Exchange = "NSE"): void => {
    setSelectedSymbol(symbol.toUpperCase());
    setSelectedExchange(exchange);
    setActiveView("terminal");
  }, []);

  const defaultWatchlist = useMemo(
    () => watchlists.find((w) => w.is_default) ?? watchlists[0] ?? null,
    [watchlists],
  );

  const isSelectedStarred = useMemo(() => {
    if (!defaultWatchlist) return false;
    return defaultWatchlist.items.some((item) => item.symbol === selectedSymbol);
  }, [defaultWatchlist, selectedSymbol]);

  const handleToggleStar = useCallback(
    (symbol: string, exchange: Exchange): void => {
      if (!defaultWatchlist) {
        api
          .createWatchlist("Core Watchlist")
          .then((wl) => api.addWatchlistItem(wl.id, symbol, exchange))
          .then(() => api.getWatchlists())
          .then((all) => {
            setWatchlists(all);
            pushToast("Watchlist updated", `Added ${symbol} to watchlist.`, "success");
          })
          .catch((err: unknown) => {
            pushToast("Watchlist error", err instanceof Error ? err.message : "Error", "error");
          });
        return;
      }

      if (defaultWatchlist.items.some((i) => i.symbol === symbol)) {
        api
          .removeWatchlistItem(defaultWatchlist.id, symbol)
          .then(() => api.getWatchlists())
          .then((all) => {
            setWatchlists(all);
            pushToast("Watchlist updated", `Removed ${symbol} from ${defaultWatchlist.name}.`, "info");
          })
          .catch((err: unknown) => {
            pushToast("Watchlist error", err instanceof Error ? err.message : "Error", "error");
          });
      } else {
        api
          .addWatchlistItem(defaultWatchlist.id, symbol, exchange)
          .then(() => api.getWatchlists())
          .then((all) => {
            setWatchlists(all);
            pushToast("Watchlist updated", `Added ${symbol} to ${defaultWatchlist.name}.`, "success");
          })
          .catch((err: unknown) => {
            pushToast("Watchlist error", err instanceof Error ? err.message : "Error", "error");
          });
      }
    },
    [defaultWatchlist, pushToast],
  );

  const handleLoadInRiskCalc = useCallback(
    (symbol: string, exchange: Exchange, setup: TradeSetup, ltp: number): void => {
      setRiskPrefill({
        tab: "calculator",
        symbol,
        exchange,
        side: setup.direction,
        entry: setup.entry_zone.ref || ltp,
        stopLoss: setup.stop_loss,
        target: setup.target_1,
        nonce: Date.now(),
      });
      setActiveView("risk");
    },
    [],
  );

  const handleQuickPaperTrade = useCallback(
    (symbol: string, exchange: Exchange, setup: TradeSetup | null, ltp: number): void => {
      setRiskPrefill({
        tab: "paper",
        symbol,
        exchange,
        side: setup?.direction ?? "LONG",
        entry: ltp,
        stopLoss: setup?.stop_loss ?? null,
        target: setup?.target_1 ?? null,
        nonce: Date.now(),
      });
      setActiveView("risk");
    },
    [],
  );

  const handleSettingsUpdated = useCallback((s: AppSettings): void => {
    setCalcDefaults({
      capital: s.default_capital,
      riskPct: s.default_risk_pct,
      leverage: s.default_leverage,
      brokerageMode: s.brokerage_mode,
      flatCap: s.broker_flat_cap,
      brokerPct: s.broker_pct,
    });
  }, []);

  const selectedSpread = useMemo(
    () => snapshot?.spreads.find((s) => s.symbol === selectedSymbol) ?? null,
    [snapshot?.spreads, selectedSymbol],
  );

  return (
    <>
      <Shell
        activeView={activeView}
        onSelectView={setActiveView}
        indices={snapshot?.indices ?? []}
        meta={snapshot?.meta ?? null}
        marketClock={snapshot?.status.market_clock ?? null}
        connectionState={connectionState}
        flashMap={flashMap}
        isRefreshing={isRefreshing}
        unackedAlertCount={unackedAlertCount}
        openPositionCount={openPositionCount}
        onOpenSearch={handleOpenSearch}
        onForceRefresh={handleForceRefresh}
      >
        {!snapshot && bootError ? (
          <div className="terminal-panel p-8 max-w-lg mx-auto mt-12 text-center space-y-3">
            <AlertTriangle className="w-8 h-8 text-amber-400 mx-auto" aria-hidden="true" />
            <h1 className="text-base font-bold text-[#e5e7eb]">Backend Connection Unavailable</h1>
            <p className="text-xs text-[#94a3b8] leading-relaxed">{bootError}</p>
            <div className="flex items-center justify-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={loadBootstrap}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-[#0b0e14] font-bold text-xs cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                Retry Connection
              </button>
              <button
                type="button"
                onClick={() => {
                  setServerBaseUrl("");
                  setStandaloneOverride(true);
                  window.location.reload();
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-500/20 border border-emerald-400/40 hover:bg-emerald-500/30 text-emerald-200 font-bold text-xs cursor-pointer"
              >
                Use On-Device Mode
              </button>
            </div>
          </div>
        ) : !snapshot ? (
          <div className="terminal-panel p-10 text-center space-y-2 mt-6">
            <RefreshCw className="w-6 h-6 text-sky-400 animate-spin mx-auto" aria-hidden="true" />
            <div className="text-sm font-semibold text-[#e5e7eb]">Initializing IN-PULSE Terminal…</div>
            <div className="text-xs text-[#94a3b8]">Connecting to NSE/BSE market data hub</div>
          </div>
        ) : activeView === "pulse" ? (
          <PulseView
            snapshot={snapshot}
            flashMap={flashMap}
            onOpenSymbol={handleOpenSymbol}
            onOpenValueAI={() => {
              setScannerInitialMode("VALUE");
              setActiveView("scanner");
            }}
          />
        ) : activeView === "terminal" ? (
          <TerminalView
            symbol={selectedSymbol}
            exchange={selectedExchange}
            timeframe={selectedTf}
            liveBarUpdate={liveBarUpdate}
            spreadRow={selectedSpread}
            flashDirection={flashMap[`${selectedExchange}:${selectedSymbol}`]}
            isStarred={isSelectedStarred}
            onToggleStar={handleToggleStar}
            onChangeExchange={setSelectedExchange}
            onChangeTimeframe={setSelectedTf}
            onOpenSearch={handleOpenSearch}
            onLoadInRiskCalc={handleLoadInRiskCalc}
            onQuickPaperTrade={handleQuickPaperTrade}
            onNotifyError={handleNotifyError}
            capital={calcDefaults.capital}
            riskPct={calcDefaults.riskPct}
          />
        ) : activeView === "scanner" ? (
          <ScannerView
            liveSignals={snapshot.signals}
            quotes={snapshot.quotes}
            universe={universe}
            initialMode={scannerInitialMode}
            onOpenSymbol={handleOpenSymbol}
            onNotifyError={handleNotifyError}
          />
        ) : activeView === "news" ? (
          <NewsView
            universe={universe}
            watchlists={watchlists}
            onOpenSymbol={handleOpenSymbol}
          />
        ) : activeView === "risk" ? (
          <RiskPaperView
            quotes={snapshot.quotes}
            prefill={riskPrefill}
            defaultCapital={calcDefaults.capital}
            defaultRiskPct={calcDefaults.riskPct}
            defaultLeverage={calcDefaults.leverage}
            defaultBrokerageMode={calcDefaults.brokerageMode}
            defaultFlatCap={calcDefaults.flatCap}
            defaultBrokerPct={calcDefaults.brokerPct}
            liveTriggeredAlerts={snapshot.active_alerts}
            paperRefreshToken={paperRefreshToken}
            onOpenSymbol={handleOpenSymbol}
            onAlertsCountChange={setUnackedAlertCount}
            onPaperCountChange={setOpenPositionCount}
            onNotify={handleNotify}
          />
        ) : (
          <SettingsView
            status={snapshot.status}
            universe={universe}
            watchlists={watchlists}
            onStatusUpdated={handleStatusUpdated}
            onUniverseChanged={handleUniverseChanged}
            onWatchlistsChanged={handleWatchlistsChanged}
            onSettingsUpdated={handleSettingsUpdated}
            onNotify={handleNotify}
          />
        )}
      </Shell>

      <SearchModal
        open={searchOpen}
        onClose={handleCloseSearch}
        universe={universe}
        quotes={snapshot?.quotes ?? []}
        onSelect={handleOpenSymbol}
      />

      <ToastHost toasts={toasts} onDismiss={dismissToast} />
    </>
  );
}

export default App;
