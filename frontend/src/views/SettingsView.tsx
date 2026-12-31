import { useCallback, useEffect, useState } from "react";
import {
  Database,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  StepForward,
  Trash2,
} from "lucide-react";
import type {
  AppSettings,
  BrokerageMode,
  FeedMode,
  InstrumentInfo,
  ReplayScenario,
  ReplaySpeed,
  SystemStatus,
  Watchlist,
} from "../types/contracts";
import { api } from "../lib/api";
import { formatIstTime } from "../lib/format";
import {
  getServerBaseUrl,
  isCapacitorNative,
  setServerBaseUrl,
  setStandaloneOverride,
  shouldUseLocalEngine,
} from "../lib/serverConfig";
import {
  getStoredHfLlmModel,
  getStoredHfToken,
  HF_CURATED_LLM_MODELS,
  HF_TOKEN_SETUP_URL,
  setStoredHfLlmModel,
  setStoredHfToken,
} from "../lib/huggingFaceAI";

export interface SettingsViewProps {
  status: SystemStatus | null;
  universe: InstrumentInfo[];
  watchlists: Watchlist[];
  onStatusUpdated: (status: SystemStatus) => void;
  onUniverseChanged: () => void;
  onWatchlistsChanged: () => void;
  onSettingsUpdated: (settings: AppSettings) => void;
  onNotify: (title: string, message: string, kind: "success" | "error" | "info") => void;
}

const FEED_MODES: Array<{ mode: FeedMode; title: string; desc: string }> = [
  { mode: "AUTO", title: "AUTO", desc: "Live NSE/BSE → Yahoo fallback → Replay if unavailable." },
  { mode: "LIVE_ONLY", title: "LIVE ONLY", desc: "Direct exchange / Yahoo quotes only (no synthetic replay)." },
  { mode: "REPLAY", title: "REPLAY", desc: "Deterministic OU + U-curve replay anchored to real closes." },
  { mode: "SIMULATION", title: "SIMULATION", desc: "Synthetic scenario engine for testing setups & alerts." },
];

const SPEEDS: ReplaySpeed[] = [1, 2, 5, 10];
const SCENARIOS: Array<{ id: ReplayScenario; label: string }> = [
  { id: "TREND_UP", label: "Trend Up" },
  { id: "TREND_DOWN", label: "Trend Down" },
  { id: "VOLATILE_REVERSAL", label: "Volatile Reversal" },
  { id: "RANGEBOUND_CHOP", label: "Rangebound Chop" },
];

export function SettingsView({
  status,
  universe,
  watchlists,
  onStatusUpdated,
  onUniverseChanged,
  onWatchlistsChanged,
  onSettingsUpdated,
  onNotify,
}: SettingsViewProps) {
  const [busyMode, setBusyMode] = useState(false);
  const [busyRefresh, setBusyRefresh] = useState(false);

  // Add universe symbol form
  const [newSym, setNewSym] = useState("");
  const [newBseCode, setNewBseCode] = useState("");
  const [newCompany, setNewCompany] = useState("");
  const [newSector, setNewSector] = useState("IT");
  const [newIsFno, setNewIsFno] = useState(false);

  // Watchlist manager
  const [newWlName, setNewWlName] = useState("");
  const [wlItemInputs, setWlItemInputs] = useState<Record<number, string>>({});

  // App Settings form
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [serverUrl, setServerUrl] = useState<string>(() => getServerBaseUrl());
  const [hfTokenInput, setHfTokenInput] = useState<string>("");
  const [hfTokenSaved, setHfTokenSaved] = useState<boolean>(() => getStoredHfToken().length > 0);
  const [hfLlmModel, setHfLlmModel] = useState<string>(() => getStoredHfLlmModel());

  const loadSettings = useCallback((): void => {
    api
      .getSettings()
      .then(setSettings)
      .catch(() => {
        // Leave null if backend not yet serving settings
      });
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleSetMode = (mode: FeedMode): void => {
    setBusyMode(true);
    api
      .setFeedMode(mode)
      .then((next) => {
        setBusyMode(false);
        onStatusUpdated(next);
        onNotify("Feed mode updated", `Active feed mode set to ${mode}`, "success");
      })
      .catch((err: unknown) => {
        setBusyMode(false);
        onNotify("Mode switch failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleReplay = (
    action: "play" | "pause" | "reset" | "step",
    speed?: ReplaySpeed,
    scenario?: ReplayScenario,
  ): void => {
    api
      .controlReplay({ action, speed: speed ?? null, scenario: scenario ?? null })
      .then((next) => {
        onStatusUpdated(next);
      })
      .catch((err: unknown) => {
        onNotify("Replay control failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleForceRefresh = (): void => {
    setBusyRefresh(true);
    api
      .forceRefresh()
      .then((next) => {
        setBusyRefresh(false);
        onStatusUpdated(next);
        onNotify("Refresh complete", "Market data hub caches bypassed and refreshed.", "success");
      })
      .catch((err: unknown) => {
        setBusyRefresh(false);
        onNotify("Refresh failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleAddUniverse = (e: React.FormEvent): void => {
    e.preventDefault();
    const sym = newSym.trim().toUpperCase();
    if (!sym) return;
    api
      .addUniverseSymbol({
        symbol: sym,
        bse_code: newBseCode.trim() || null,
        company_name: newCompany.trim() || null,
        sector: newSector.trim() || "Equity",
        is_fno: newIsFno,
      })
      .then(() => {
        setNewSym("");
        setNewBseCode("");
        setNewCompany("");
        onUniverseChanged();
        onNotify("Symbol added", `${sym} added to tracked universe.`, "success");
      })
      .catch((err: unknown) => {
        onNotify("Add symbol failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleRemoveUniverse = (sym: string): void => {
    api
      .removeUniverseSymbol(sym)
      .then(() => {
        onUniverseChanged();
        onNotify("Symbol removed", `${sym} removed from universe.`, "info");
      })
      .catch((err: unknown) => {
        onNotify("Remove symbol failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleCreateWatchlist = (e: React.FormEvent): void => {
    e.preventDefault();
    const name = newWlName.trim();
    if (!name) return;
    api
      .createWatchlist(name)
      .then(() => {
        setNewWlName("");
        onWatchlistsChanged();
        onNotify("Watchlist created", `"${name}" created.`, "success");
      })
      .catch((err: unknown) => {
        onNotify("Watchlist failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleDeleteWatchlist = (id: number, name: string): void => {
    api
      .deleteWatchlist(id)
      .then(() => {
        onWatchlistsChanged();
        onNotify("Watchlist deleted", `"${name}" deleted.`, "info");
      })
      .catch((err: unknown) => {
        onNotify("Delete failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleAddWlItem = (wlId: number): void => {
    const sym = (wlItemInputs[wlId] ?? "").trim().toUpperCase();
    if (!sym) return;
    api
      .addWatchlistItem(wlId, sym, "NSE")
      .then(() => {
        setWlItemInputs((prev) => ({ ...prev, [wlId]: "" }));
        onWatchlistsChanged();
      })
      .catch((err: unknown) => {
        onNotify("Add item failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleRemoveWlItem = (wlId: number, sym: string): void => {
    api
      .removeWatchlistItem(wlId, sym)
      .then(() => onWatchlistsChanged())
      .catch((err: unknown) => {
        onNotify("Remove item failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleSaveSettings = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!settings) return;
    setSavingSettings(true);
    api
      .updateSettings(settings)
      .then((saved) => {
        setSettings(saved);
        setSavingSettings(false);
        onSettingsUpdated(saved);
        onNotify("Settings saved", "Broker fee profile and terminal defaults persisted.", "success");
      })
      .catch((err: unknown) => {
        setSavingSettings(false);
        onNotify("Save failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const currentMode = status?.mode ?? "AUTO";
  const isPlaying = status?.replay_playing ?? false;
  const currentSpeed = status?.replay_speed ?? 1;
  const currentScenario = status?.replay_scenario ?? "TREND_UP";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-[#e5e7eb] flex items-center gap-2">
            <Database className="w-5 h-5 text-sky-400" aria-hidden="true" />
            Data Sources, Replay &amp; Settings
          </h1>
          <p className="text-xs text-[#94a3b8]">
            Manage live/fallback/replay data modes, inspect circuit breakers, edit universe &amp; watchlists, and configure fee profiles.
          </p>
        </div>

        <button
          type="button"
          onClick={handleForceRefresh}
          disabled={busyRefresh}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-sky-400/45 bg-sky-500/15 hover:bg-sky-500/25 text-xs font-semibold text-sky-200 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${busyRefresh ? "animate-spin" : ""}`} aria-hidden="true" />
          Force Refresh
        </button>
      </div>

      {/* Feed Mode + Replay Controls */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <section className="terminal-panel p-4 lg:col-span-6 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
              Active Feed Mode
            </h2>
            {status && (
              <span className="num text-[11px] text-amber-300">
                Source: {status.active_source}
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            {FEED_MODES.map((item) => {
              const active = currentMode === item.mode;
              return (
                <button
                  key={item.mode}
                  type="button"
                  disabled={busyMode}
                  onClick={() => handleSetMode(item.mode)}
                  aria-pressed={active}
                  className={`rounded-lg border p-3 text-left transition-colors cursor-pointer ${
                    active
                      ? "bg-sky-500/15 border-sky-400/55 text-[#e5e7eb]"
                      : "bg-[#0b0e14] border-[#1f2937] text-[#94a3b8] hover:border-[#2c384b] hover:text-[#e5e7eb]"
                  }`}
                >
                  <div className="text-xs font-bold">{item.title}</div>
                  <div className="text-[11px] opacity-85 mt-1 leading-snug">{item.desc}</div>
                </button>
              );
            })}
          </div>
        </section>

        <section className="terminal-panel p-4 lg:col-span-6 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
              Replay &amp; Simulation Controls
            </h2>
            {status?.replay_progress_pct !== null && status?.replay_progress_pct !== undefined && (
              <span className="num text-[11px] text-[#94a3b8]">
                Progress {status.replay_progress_pct.toFixed(0)}%
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleReplay(isPlaying ? "pause" : "play")}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-semibold text-xs cursor-pointer ${
                isPlaying
                  ? "bg-amber-500/20 border border-amber-400/50 text-amber-200"
                  : "bg-emerald-500/20 border border-emerald-400/50 text-emerald-200"
              }`}
            >
              {isPlaying ? <Pause className="w-3.5 h-3.5" aria-hidden="true" /> : <Play className="w-3.5 h-3.5" aria-hidden="true" />}
              {isPlaying ? "Pause" : "Play"}
            </button>
            <button
              type="button"
              onClick={() => handleReplay("step")}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#2c384b] bg-[#0b0e14] hover:bg-[#161d2a] text-xs font-medium text-[#e5e7eb] cursor-pointer"
            >
              <StepForward className="w-3.5 h-3.5" aria-hidden="true" />
              Step
            </button>
            <button
              type="button"
              onClick={() => handleReplay("reset")}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#2c384b] bg-[#0b0e14] hover:bg-[#161d2a] text-xs font-medium text-[#e5e7eb] cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              Reset
            </button>

            <div className="ml-auto inline-flex rounded-lg border border-[#2c384b] bg-[#0b0e14] p-0.5 text-xs font-semibold">
              {SPEEDS.map((spd) => (
                <button
                  key={spd}
                  type="button"
                  onClick={() => handleReplay(isPlaying ? "play" : "pause", spd)}
                  className={`num px-2.5 py-1 rounded cursor-pointer ${
                    currentSpeed === spd ? "bg-sky-500/20 text-sky-300" : "text-[#94a3b8] hover:text-[#e5e7eb]"
                  }`}
                >
                  {spd}x
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="text-[11px] text-[#94a3b8] mb-1.5">Scenario Preset</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {SCENARIOS.map((sc) => (
                <button
                  key={sc.id}
                  type="button"
                  onClick={() => handleReplay(isPlaying ? "play" : "pause", currentSpeed as ReplaySpeed, sc.id)}
                  className={`px-2 py-1.5 rounded-md border text-[11px] font-semibold transition-colors cursor-pointer ${
                    currentScenario === sc.id
                      ? "bg-amber-500/20 border-amber-400/50 text-amber-200"
                      : "bg-[#0b0e14] border-[#1f2937] text-[#94a3b8] hover:text-[#e5e7eb]"
                  }`}
                >
                  {sc.label}
                </button>
              ))}
            </div>
          </div>

          <div className="h-1.5 w-full rounded-full bg-[#1f2937] overflow-hidden">
            <div
              className="h-full bg-amber-400 transition-[width] duration-300"
              style={{ width: `${Math.max(0, Math.min(100, status?.replay_progress_pct ?? 0))}%` }}
            />
          </div>
        </section>
      </div>

      {/* Provider Health Matrix */}
      <section className="terminal-panel">
        <div className="px-4 py-2.5 border-b border-[#1f2937] flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
            Provider Health Matrix &amp; Circuit Breakers
          </h2>
          {status && (
            <span className="num text-[11px] text-[#94a3b8]">
              WS Clients: {status.ws_clients} · Uptime: {Math.floor(status.uptime_sec)}s · DB: {status.db_ok ? "OK" : "ERR"}
            </span>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse min-w-[700px]">
            <thead>
              <tr className="border-b border-[#1f2937] text-[10px] uppercase tracking-wider text-[#94a3b8]">
                <th scope="col" className="text-left px-4 py-2 font-medium">Provider</th>
                <th scope="col" className="text-center px-2 py-2 font-medium">Circuit</th>
                <th scope="col" className="text-right px-2 py-2 font-medium">Avg Latency</th>
                <th scope="col" className="text-right px-2 py-2 font-medium">Requests</th>
                <th scope="col" className="text-right px-2 py-2 font-medium">Errors</th>
                <th scope="col" className="text-right px-2 py-2 font-medium">Cache Hit</th>
                <th scope="col" className="text-right px-4 py-2 font-medium">Last Success</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1f2937]/60">
              {!status || status.providers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-[#94a3b8]">
                    No provider telemetry reported yet.
                  </td>
                </tr>
              ) : (
                status.providers.map((p) => (
                  <tr key={p.provider} className="hover:bg-[#161d2a]">
                    <td className="px-4 py-2">
                      <div className="num font-semibold text-[#e5e7eb]">{p.provider}</div>
                      {p.last_error_message && (
                        <div className="text-[10px] text-rose-300 truncate max-w-[260px]">
                          {p.last_error_message}
                        </div>
                      )}
                    </td>
                    <td className="px-2 py-2 text-center">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          p.circuit_state === "CLOSED"
                            ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                            : p.circuit_state === "HALF_OPEN"
                              ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
                              : "bg-rose-500/15 text-rose-300 border-rose-500/40"
                        }`}
                      >
                        {p.circuit_state}
                        {p.cooldown_remaining_sec > 0 ? ` (${Math.ceil(p.cooldown_remaining_sec)}s)` : ""}
                      </span>
                    </td>
                    <td className="num text-right px-2 py-2 text-[#e5e7eb]">
                      {Math.round(p.avg_latency_ms)} ms
                    </td>
                    <td className="num text-right px-2 py-2 text-[#e5e7eb]">{p.total_requests}</td>
                    <td className={`num text-right px-2 py-2 ${p.total_errors > 0 ? "text-rose-400" : "text-[#94a3b8]"}`}>
                      {p.total_errors}
                    </td>
                    <td className="num text-right px-2 py-2 text-[#94a3b8]">
                      {p.cache_hit_rate_pct !== null ? `${p.cache_hit_rate_pct.toFixed(0)}%` : "—"}
                    </td>
                    <td className="num text-right px-4 py-2 text-[#94a3b8]">
                      {formatIstTime(p.last_success_ms)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Tracked Universe & Watchlist CRUD */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <section className="terminal-panel p-4 lg:col-span-6 space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
            Tracked Universe ({universe.length})
          </h2>
          <form onSubmit={handleAddUniverse} className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
            <input
              type="text"
              placeholder="Symbol"
              value={newSym}
              onChange={(e) => setNewSym(e.target.value.toUpperCase())}
              className="num px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
            />
            <input
              type="text"
              placeholder="BSE code"
              value={newBseCode}
              onChange={(e) => setNewBseCode(e.target.value)}
              className="num px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
            />
            <input
              type="text"
              placeholder="Company"
              value={newCompany}
              onChange={(e) => setNewCompany(e.target.value)}
              className="px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
            />
            <input
              type="text"
              placeholder="Sector"
              value={newSector}
              onChange={(e) => setNewSector(e.target.value)}
              className="px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
            />
            <div className="flex items-center gap-1.5">
              <label className="inline-flex items-center gap-1 text-[10px] text-[#94a3b8] shrink-0">
                <input
                  type="checkbox"
                  checked={newIsFno}
                  onChange={(e) => setNewIsFno(e.target.checked)}
                />
                F&amp;O
              </label>
              <button
                type="submit"
                aria-label="Add symbol to universe"
                className="flex-1 inline-flex items-center justify-center py-1.5 px-2 rounded-md bg-sky-500 hover:bg-sky-400 text-[#0b0e14] font-bold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </form>

          <div className="max-h-[260px] overflow-y-auto divide-y divide-[#1f2937]/60 border border-[#1f2937] rounded-md bg-[#0b0e14]">
            {universe.map((inst) => (
              <div key={inst.symbol} className="flex items-center justify-between px-3 py-1.5 text-xs">
                <div className="min-w-0">
                  <span className="num font-semibold text-[#e5e7eb]">{inst.symbol}</span>
                  <span className="ml-2 text-[10px] text-[#94a3b8]">{inst.sector}</span>
                  {inst.bse_code && (
                    <span className="ml-2 num text-[10px] text-[#8494ab]">BSE:{inst.bse_code}</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => handleRemoveUniverse(inst.symbol)}
                  aria-label={`Remove ${inst.symbol} from universe`}
                  className="p-1 text-[#94a3b8] hover:text-rose-400 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        </section>

        <section className="terminal-panel p-4 lg:col-span-6 space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
            Watchlists ({watchlists.length})
          </h2>
          <form onSubmit={handleCreateWatchlist} className="flex gap-2 text-xs">
            <input
              type="text"
              placeholder="New watchlist name…"
              value={newWlName}
              onChange={(e) => setNewWlName(e.target.value)}
              className="flex-1 px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-sky-500 hover:bg-sky-400 text-[#0b0e14] font-bold cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              Create
            </button>
          </form>

          <div className="space-y-2.5 max-h-[260px] overflow-y-auto">
            {watchlists.map((wl) => (
              <div key={wl.id} className="rounded-md border border-[#1f2937] bg-[#0b0e14] p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-bold text-[#e5e7eb]">
                    {wl.name}
                    {wl.is_default && (
                      <span className="ml-2 px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 text-[9px]">
                        Default
                      </span>
                    )}
                  </div>
                  {!wl.is_default && (
                    <button
                      type="button"
                      onClick={() => handleDeleteWatchlist(wl.id, wl.name)}
                      aria-label={`Delete watchlist ${wl.name}`}
                      className="p-1 text-[#94a3b8] hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {wl.items.map((item) => (
                    <span
                      key={`${wl.id}-${item.symbol}-${item.exchange}`}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#161d2a] border border-[#2c384b] text-[11px]"
                    >
                      <span className="num text-[#e5e7eb]">{item.symbol}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveWlItem(wl.id, item.symbol)}
                        aria-label={`Remove ${item.symbol} from ${wl.name}`}
                        className="text-[#94a3b8] hover:text-rose-400 cursor-pointer"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    placeholder="Add symbol (e.g. TCS)"
                    value={wlItemInputs[wl.id] ?? ""}
                    onChange={(e) =>
                      setWlItemInputs((prev) => ({ ...prev, [wl.id]: e.target.value.toUpperCase() }))
                    }
                    className="num flex-1 px-2 py-1 rounded border border-[#2c384b] bg-[#11161f] text-[11px] text-[#e5e7eb] placeholder:text-[#8494ab]"
                  />
                  <button
                    type="button"
                    onClick={() => handleAddWlItem(wl.id)}
                    className="px-2.5 py-1 rounded border border-[#2c384b] bg-[#161d2a] hover:border-sky-400/50 text-[11px] font-semibold text-sky-300 cursor-pointer"
                  >
                    Add
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Broker Fee Profile & Defaults */}
      {settings && (
        <form onSubmit={handleSaveSettings} className="terminal-panel p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
              Broker Fee Profile &amp; Defaults
            </h2>
            <button
              type="submit"
              disabled={savingSettings}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-[#0b0e14] font-bold text-xs cursor-pointer disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" aria-hidden="true" />
              {savingSettings ? "Saving…" : "Save Defaults"}
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
            <label className="block">
              <span className="text-[11px] text-[#94a3b8]">Brokerage Mode</span>
              <select
                value={settings.brokerage_mode}
                onChange={(e) =>
                  setSettings({ ...settings, brokerage_mode: e.target.value as BrokerageMode })
                }
                className="mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
              >
                <option value="DISCOUNT_FLAT_20">Discount ₹20 / 0.03%</option>
                <option value="ZERO">Zero</option>
                <option value="CUSTOM_PCT">Custom %</option>
              </select>
            </label>
            <label className="block">
              <span className="text-[11px] text-[#94a3b8]">Flat Cap (₹)</span>
              <input
                type="number"
                value={settings.broker_flat_cap}
                onChange={(e) =>
                  setSettings({ ...settings, broker_flat_cap: Number(e.target.value) || 0 })
                }
                className="num mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-[#94a3b8]">Default Capital (₹)</span>
              <input
                type="number"
                value={settings.default_capital}
                onChange={(e) =>
                  setSettings({ ...settings, default_capital: Number(e.target.value) || 100000 })
                }
                className="num mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-[#94a3b8]">Default Risk %</span>
              <input
                type="number"
                step="0.1"
                value={settings.default_risk_pct}
                onChange={(e) =>
                  setSettings({ ...settings, default_risk_pct: Number(e.target.value) || 1 })
                }
                className="num mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-[#94a3b8]">Default Leverage</span>
              <input
                type="number"
                step="0.5"
                value={settings.default_leverage}
                onChange={(e) =>
                  setSettings({ ...settings, default_leverage: Number(e.target.value) || 1 })
                }
                className="num mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-[#94a3b8]">BSE Date Override</span>
              <input
                type="date"
                value={settings.bse_date_override ?? ""}
                onChange={(e) =>
                  setSettings({ ...settings, bse_date_override: e.target.value || null })
                }
                className="num mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
              />
            </label>
          </div>
          <p className="text-[11px] text-[#94a3b8]">
            BSE equity intraday transaction charge schedule: <span className="num text-[#e5e7eb]">0.00375%</span> through
            2026-12-31, revising to <span className="num text-emerald-300">0.00300%</span> effective 2027-01-01.
          </p>
        </form>
      )}

      {/* Mobile / Remote Backend Server Connection */}
      <section className="terminal-panel p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <h2 className="text-sm font-semibold text-[#e5e7eb]">
              Execution Mode &amp; Backend Server URL {isCapacitorNative() ? "(Android App)" : ""}
            </h2>
            <p className="text-[11px] text-[#94a3b8]">
              {shouldUseLocalEngine()
                ? "Running On-Device Standalone Engine (live Yahoo .NS/.BO via native CapacitorHttp + on-device TA/signals/charges — no server required). Optionally enter a FastAPI backend URL below for full NSE depth & FII/DII."
                : "Connected to backend server. Leave blank on Android to use the built-in On-Device Standalone Engine automatically."}
            </p>
          </div>
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
              shouldUseLocalEngine()
                ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-300"
                : "bg-sky-500/15 border-sky-400/40 text-sky-300"
            }`}
          >
            {shouldUseLocalEngine() ? "ON-DEVICE STANDALONE" : "BACKEND SERVER"}
          </span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <input
            type="url"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="Blank = On-Device Standalone (APK) / Same-Origin (Web)"
            className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb]"
          />
          <button
            type="button"
            onClick={() => {
              const saved = setServerBaseUrl(serverUrl);
              setStandaloneOverride(saved ? false : null);
              setServerUrl(saved);
              onNotify(
                "Connection updated",
                saved ? `Reloading against ${saved}` : "Reset to default mode. Reloading…",
                "success",
              );
              window.setTimeout(() => window.location.reload(), 350);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-sky-500/20 border border-sky-400/40 text-xs font-medium text-sky-200 hover:bg-sky-500/30"
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            Save &amp; Reload
          </button>
          <button
            type="button"
            onClick={() => {
              setServerBaseUrl("");
              setServerUrl("");
              setStandaloneOverride(true);
              onNotify("On-Device Mode enabled", "Switching to standalone engine…", "info");
              window.setTimeout(() => window.location.reload(), 350);
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 text-xs text-emerald-300 hover:bg-emerald-500/20"
          >
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            Use On-Device Mode
          </button>
        </div>

        {/* Researched 2026 Broker API Comparison */}
        <div className="pt-2 border-t border-[#1f2937] space-y-2">
          <div className="text-[11px] font-semibold text-[#e5e7eb]">
            Researched Real-Time NSE/BSE Data APIs (Dec 2026) — Upgrade Path for Tick-by-Tick Feeds
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[11px] border-collapse">
              <thead>
                <tr className="text-left text-[#94a3b8] border-b border-[#1f2937]">
                  <th className="py-1.5 pr-3 font-medium">Provider</th>
                  <th className="py-1.5 pr-3 font-medium">Data API Cost</th>
                  <th className="py-1.5 pr-3 font-medium">Highlights</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f2937]/60 text-[#e5e7eb]">
                <tr>
                  <td className="py-1.5 pr-3 font-medium text-emerald-300">Angel One SmartAPI</td>
                  <td className="py-1.5 pr-3 num text-emerald-300">Free</td>
                  <td className="py-1.5 pr-3 text-[#94a3b8]">Live WebSocket + historical NSE equity/NFO candles (account required)</td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 font-medium text-emerald-300">Upstox Developer API</td>
                  <td className="py-1.5 pr-3 num text-emerald-300">Free</td>
                  <td className="py-1.5 pr-3 text-[#94a3b8]">Real-time market data WebSocket + order APIs with zero subscription</td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 font-medium text-emerald-300">FYERS API (Standard)</td>
                  <td className="py-1.5 pr-3 num text-emerald-300">Free</td>
                  <td className="py-1.5 pr-3 text-[#94a3b8]">1y intraday &amp; 5y daily history, 50 symbols/quote for clients</td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 font-medium">DhanHQ Data API</td>
                  <td className="py-1.5 pr-3 num">₹499 + GST/mo</td>
                  <td className="py-1.5 pr-3 text-[#94a3b8]">20-level depth, option chain &amp; 5y intraday history</td>
                </tr>
                <tr>
                  <td className="py-1.5 pr-3 font-medium">Zerodha Kite Connect</td>
                  <td className="py-1.5 pr-3 num">₹500/mo</td>
                  <td className="py-1.5 pr-3 text-[#94a3b8]">Mature WebSocket + historical candle ecosystem</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="text-[10px] text-[#94a3b8]">
            NSE does not publish a free developer API; under SEBI&apos;s 2026 retail algo rules, API order placement requires daily login and a registered static IP.
          </p>
        </div>
      </section>

      {/* Hugging Face AI Configuration */}
      <section className="terminal-panel p-4 space-y-3" aria-label="Hugging Face AI Settings">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-[#e5e7eb]">Hugging Face AI (FinBERT + LLM Analyst)</h2>
            <p className="text-xs text-[#94a3b8]">
              Powers live <code className="text-[#cbd5e1]">ProsusAI/finbert</code> news sentiment &amp; LLM stock analysis via{" "}
              <code className="text-[#cbd5e1]">@huggingface/inference</code> / <code className="text-[#cbd5e1]">huggingface_hub</code>.
            </p>
          </div>
          <span
            className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${
              hfTokenSaved
                ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-200"
                : "bg-amber-500/15 border-amber-400/40 text-amber-200"
            }`}
          >
            {hfTokenSaved ? "Token Configured" : "No Token Saved"}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="space-y-1 text-xs text-[#94a3b8]">
            <span>Default LLM Model (Router v1)</span>
            <select
              value={hfLlmModel}
              onChange={(e) => {
                setHfLlmModel(e.target.value);
                setStoredHfLlmModel(e.target.value);
                onNotify("HF model updated", `Default LLM set to ${e.target.value}`, "success");
              }}
              className="w-full px-3 py-2 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb]"
            >
              {HF_CURATED_LLM_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>

          <div className="space-y-1 text-xs text-[#94a3b8]">
            <div className="flex items-center justify-between">
              <span>Free HF Access Token</span>
              <a
                href={HF_TOKEN_SETUP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sky-300 underline text-[11px]"
              >
                Create free token
              </a>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={hfTokenInput}
                onChange={(e) => setHfTokenInput(e.target.value)}
                placeholder={hfTokenSaved ? "•••••••• (replace saved token)" : "hf_xxxxxxxx"}
                className="flex-1 min-w-0 px-3 py-2 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb]"
              />
              <button
                type="button"
                onClick={() => {
                  const clean = hfTokenInput.trim();
                  if (!clean) return;
                  setStoredHfToken(clean);
                  setHfTokenSaved(true);
                  setHfTokenInput("");
                  onNotify("Hugging Face token saved", "Stored locally on this device only.", "success");
                }}
                className="px-3 py-2 rounded-md bg-sky-500/20 border border-sky-400/45 text-sky-200 text-xs font-semibold cursor-pointer"
              >
                Save
              </button>
              {hfTokenSaved && (
                <button
                  type="button"
                  onClick={() => {
                    setStoredHfToken("");
                    setHfTokenSaved(false);
                    onNotify("Hugging Face token cleared", "Removed from local storage.", "info");
                  }}
                  className="px-3 py-2 rounded-md bg-rose-500/15 border border-rose-500/40 text-rose-200 text-xs font-semibold cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>
        <p className="text-[10px] text-[#8494ab]">
          Stored solely in device localStorage (or pass <code className="text-[#cbd5e1]">HF_TOKEN</code> env var on your FastAPI server). Free tokens require the <strong>Make calls to Inference Providers</strong> permission.
        </p>
      </section>

      {/* SEBI Educational Disclaimer */}
      <section className="terminal-panel p-4 border-amber-500/30 bg-amber-500/6 flex items-start gap-3">
        <ShieldCheck className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="text-xs text-[#e5e7eb] leading-relaxed">
          <strong className="text-amber-300">Regulatory &amp; Data Honesty Notice:</strong>{" "}
          IN-PULSE provides educational and analytical intraday market insights only and is{" "}
          <strong>not SEBI-registered investment advice</strong>. Paper trading executes locally for
          simulation and journaling only — no real broker orders are placed. Delayed (e.g. Yahoo
          BSE 15m delayed), replayed, and simulated feeds are always explicitly badged and never
          presented as live exchange data.
        </div>
      </section>
    </div>
  );
}
