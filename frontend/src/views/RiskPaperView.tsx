import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bell,
  Calculator,
  Check,
  Download,
  Plus,
  ShoppingCart,
  Trash2,
} from "lucide-react";
import type {
  AlertMetric,
  AlertOperator,
  AlertRule,
  BrokerageMode,
  ChargeCalcResponse,
  Direction,
  Exchange,
  PaperSide,
  PaperSummary,
  Quote,
  TriggeredAlert,
} from "../types/contracts";
import { PreTradeChecklistCard } from "../components/PreTradeChecklistCard";
import { ScenarioMatrixCard } from "../components/ScenarioMatrixCard";
import { api, getPaperExportCsvUrl } from "../lib/api";
import {
  deltaColorClass,
  formatINR,
  formatIsoIstTime,
  formatPrice,
  formatSignedINR,
} from "../lib/format";

export type RiskSubTab = "calculator" | "alerts" | "paper";

export interface RiskPrefill {
  tab: RiskSubTab;
  symbol: string;
  exchange: Exchange;
  side: Direction;
  entry: number;
  stopLoss: number | null;
  target: number | null;
  nonce: number;
}

export interface RiskPaperViewProps {
  quotes: Quote[];
  prefill: RiskPrefill | null;
  defaultCapital: number;
  defaultRiskPct: number;
  defaultLeverage: number;
  defaultBrokerageMode: BrokerageMode;
  defaultFlatCap: number;
  defaultBrokerPct: number;
  liveTriggeredAlerts: TriggeredAlert[];
  paperRefreshToken: number;
  onOpenSymbol: (symbol: string, exchange?: Exchange) => void;
  onAlertsCountChange: (unackedCount: number) => void;
  onPaperCountChange: (openCount: number) => void;
  onNotify: (title: string, message: string, kind: "success" | "error" | "info") => void;
}

const ALERT_METRICS: AlertMetric[] = [
  "PRICE",
  "PCT_CHG",
  "RSI",
  "RVOL",
  "VWAP_CROSS",
  "BIAS",
  "SIGNAL",
  "SPREAD",
];

const ALERT_OPERATORS: AlertOperator[] = [
  "GT",
  "LT",
  "CROSS_ABOVE",
  "CROSS_BELOW",
  "EQ",
];

function parsePositiveNum(raw: string): number | null {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

export function RiskPaperView({
  quotes,
  prefill,
  defaultCapital,
  defaultRiskPct,
  defaultLeverage,
  defaultBrokerageMode,
  defaultFlatCap,
  defaultBrokerPct,
  liveTriggeredAlerts,
  paperRefreshToken,
  onOpenSymbol,
  onAlertsCountChange,
  onPaperCountChange,
  onNotify,
}: RiskPaperViewProps) {
  const [activeTab, setActiveTab] = useState<RiskSubTab>("calculator");

  // --- Calculator State ---
  const [calcSide, setCalcSide] = useState<Direction>("LONG");
  const [calcExchange, setCalcExchange] = useState<Exchange>("NSE");
  const [calcCapital, setCalcCapital] = useState(String(defaultCapital));
  const [calcRiskPct, setCalcRiskPct] = useState(String(defaultRiskPct));
  const [calcEntry, setCalcEntry] = useState("2500");
  const [calcSl, setCalcSl] = useState("2475");
  const [calcTarget, setCalcTarget] = useState("2550");
  const [calcLeverage, setCalcLeverage] = useState(String(defaultLeverage));
  const [calcQtyOverride, setCalcQtyOverride] = useState("");
  const [calcBrokerMode, setCalcBrokerMode] = useState<BrokerageMode>(defaultBrokerageMode);
  const [calcFlatCap, setCalcFlatCap] = useState(String(defaultFlatCap));
  const [calcBrokerPct, setCalcBrokerPct] = useState(String(defaultBrokerPct));
  const [calcResult, setCalcResult] = useState<ChargeCalcResponse | null>(null);
  const [calcBusy, setCalcBusy] = useState(false);

  // --- Alerts State ---
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [alertLog, setAlertLog] = useState<TriggeredAlert[]>([]);
  const [ruleSymbol, setRuleSymbol] = useState("RELIANCE");
  const [ruleExchange, setRuleExchange] = useState<Exchange>("NSE");
  const [ruleMetric, setRuleMetric] = useState<AlertMetric>("PRICE");
  const [ruleOp, setRuleOp] = useState<AlertOperator>("GT");
  const [ruleThreshold, setRuleThreshold] = useState("2500");
  const [ruleCooldown, setRuleCooldown] = useState("300");
  const [ruleNotes, setRuleNotes] = useState("");

  // --- Paper Trading State ---
  const [paper, setPaper] = useState<PaperSummary | null>(null);
  const [orderSymbol, setOrderSymbol] = useState("RELIANCE");
  const [orderExchange, setOrderExchange] = useState<Exchange>("NSE");
  const [orderSide, setOrderSide] = useState<PaperSide>("BUY");
  const [orderQty, setOrderQty] = useState("10");
  const [orderSl, setOrderSl] = useState("");
  const [orderTarget, setOrderTarget] = useState("");
  const [orderNotes, setOrderNotes] = useState("");
  const [orderBusy, setOrderBusy] = useState(false);

  // Handle prefill handoff from TerminalView setup card
  useEffect(() => {
    if (!prefill) return;
    setActiveTab(prefill.tab);
    if (prefill.tab === "calculator") {
      setCalcSide(prefill.side);
      setCalcExchange(prefill.exchange);
      setCalcEntry(prefill.entry.toFixed(2));
      setCalcSl(prefill.stopLoss ? prefill.stopLoss.toFixed(2) : "");
      setCalcTarget(prefill.target ? prefill.target.toFixed(2) : "");
      setCalcQtyOverride("");
    } else if (prefill.tab === "paper") {
      setOrderSymbol(prefill.symbol);
      setOrderExchange(prefill.exchange);
      setOrderSide(prefill.side === "SHORT" ? "SELL" : "BUY");
      setOrderSl(prefill.stopLoss ? prefill.stopLoss.toFixed(2) : "");
      setOrderTarget(prefill.target ? prefill.target.toFixed(2) : "");
    }
  }, [prefill]);

  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const runCalculation = useCallback(
    (signal?: AbortSignal): void => {
      const entry = parsePositiveNum(calcEntry);
      if (entry === null) {
        onNotifyRef.current("Invalid Entry Price", "Enter a positive entry price to calculate charges.", "error");
        return;
      }
      setCalcBusy(true);
      api
        .calculateCharges(
          {
            side: calcSide,
            exchange: calcExchange,
            entry,
            stop_loss: parsePositiveNum(calcSl),
            target: parsePositiveNum(calcTarget),
            exit: parsePositiveNum(calcTarget),
            qty: parsePositiveNum(calcQtyOverride),
            capital: parsePositiveNum(calcCapital),
            risk_pct: parsePositiveNum(calcRiskPct) ?? 1,
            leverage: parsePositiveNum(calcLeverage) ?? 1,
            brokerage_mode: calcBrokerMode,
            broker_flat_cap: Number(calcFlatCap) || 20,
            broker_pct: Number(calcBrokerPct) || 0.0003,
          },
          signal,
        )
        .then((res) => {
          if (signal?.aborted) return;
          setCalcResult(res);
          setCalcBusy(false);
        })
        .catch((err: unknown) => {
          if (signal?.aborted || isAbortError(err)) return;
          setCalcBusy(false);
          onNotifyRef.current("Calculator error", err instanceof Error ? err.message : "Failed to calculate", "error");
        });
    },
    [
      calcSide,
      calcExchange,
      calcEntry,
      calcSl,
      calcTarget,
      calcQtyOverride,
      calcCapital,
      calcRiskPct,
      calcLeverage,
      calcBrokerMode,
      calcFlatCap,
      calcBrokerPct,
    ],
  );

  // Run initial calculation once mounted
  useEffect(() => {
    const controller = new AbortController();
    runCalculation(controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadAlerts = useCallback(
    (signal?: AbortSignal): void => {
      Promise.all([api.getAlertRules(signal), api.getAlertLog(50, signal)])
        .then(([r, l]) => {
          if (signal?.aborted) return;
          setRules(r);
          setAlertLog(l);
          onAlertsCountChange(l.filter((a) => !a.acknowledged).length);
        })
        .catch((err: unknown) => {
          if (signal?.aborted || isAbortError(err)) return;
          onNotifyRef.current("Alerts load failed", err instanceof Error ? err.message : "Network error", "error");
        });
    },
    [onAlertsCountChange],
  );

  const loadPaper = useCallback(
    (signal?: AbortSignal): void => {
      api
        .getPaperSummary(signal)
        .then((summary) => {
          if (signal?.aborted) return;
          setPaper(summary);
          onPaperCountChange(summary.open_positions.length);
        })
        .catch((err: unknown) => {
          if (signal?.aborted || isAbortError(err)) return;
          onNotifyRef.current("Paper summary failed", err instanceof Error ? err.message : "Network error", "error");
        });
    },
    [onPaperCountChange],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadAlerts(controller.signal);
    loadPaper(controller.signal);
    return () => controller.abort();
  }, [loadAlerts, loadPaper, paperRefreshToken]);

  useEffect(() => {
    if (liveTriggeredAlerts.length === 0) return;
    setAlertLog((prev) => {
      const byId = new Map<number, TriggeredAlert>();
      for (const a of liveTriggeredAlerts) byId.set(a.id, a);
      for (const a of prev) {
        if (!byId.has(a.id)) byId.set(a.id, a);
      }
      const merged = Array.from(byId.values()).sort((a, b) => b.triggered_at_ms - a.triggered_at_ms);
      onAlertsCountChange(merged.filter((a) => !a.acknowledged).length);
      return merged;
    });
  }, [liveTriggeredAlerts, onAlertsCountChange]);

  const handleCreateRule = (e: React.FormEvent): void => {
    e.preventDefault();
    const thr = Number(ruleThreshold);
    if (!ruleSymbol.trim() || !Number.isFinite(thr)) {
      onNotify("Invalid alert rule", "Symbol and numeric threshold are required.", "error");
      return;
    }
    api
      .createAlertRule({
        symbol: ruleSymbol.trim().toUpperCase(),
        exchange: ruleExchange,
        metric: ruleMetric,
        operator: ruleOp,
        threshold: thr,
        cooldown_sec: Math.max(10, Number(ruleCooldown) || 300),
        enabled: true,
        notes: ruleNotes.trim() || null,
      })
      .then((created) => {
        setRules((prev) => [created, ...prev]);
        setRuleNotes("");
        onNotify("Alert rule created", `${created.symbol} ${created.metric} ${created.operator} ${created.threshold}`, "success");
      })
      .catch((err: unknown) => {
        onNotify("Create rule failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleToggleRule = (rule: AlertRule): void => {
    if (rule.id === null) return;
    api
      .updateAlertRule(rule.id, { enabled: !rule.enabled })
      .then((updated) => {
        setRules((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      })
      .catch((err: unknown) => {
        onNotify("Toggle rule failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleDeleteRule = (id: number | null): void => {
    if (id === null) return;
    api
      .deleteAlertRule(id)
      .then(() => {
        setRules((prev) => prev.filter((r) => r.id !== id));
        onNotify("Alert rule deleted", `Rule #${id} removed.`, "info");
      })
      .catch((err: unknown) => {
        onNotify("Delete rule failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleAckAlert = (id: number): void => {
    api
      .ackAlert(id)
      .then((updated) => {
        setAlertLog((prev) => {
          const next = prev.map((a) => (a.id === updated.id ? updated : a));
          onAlertsCountChange(next.filter((a) => !a.acknowledged).length);
          return next;
        });
      })
      .catch((err: unknown) => {
        onNotify("Acknowledge failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleEnableBrowserNotifications = (): void => {
    if (!("Notification" in window)) {
      onNotify("Unsupported", "Browser Notification API is not available here.", "info");
      return;
    }
    Notification.requestPermission()
      .then((perm) => {
        onNotify("Notifications", `Browser notification permission: ${perm}`, "info");
      })
      .catch(() => {
        onNotify("Notifications", "Could not request notification permission.", "error");
      });
  };

  const handlePlacePaperOrder = (e: React.FormEvent): void => {
    e.preventDefault();
    const qty = Math.floor(Number(orderQty));
    if (!orderSymbol.trim() || !Number.isFinite(qty) || qty <= 0) {
      onNotify("Invalid paper order", "Enter a valid symbol and positive integer quantity.", "error");
      return;
    }
    setOrderBusy(true);
    api
      .placePaperOrder({
        symbol: orderSymbol.trim().toUpperCase(),
        exchange: orderExchange,
        side: orderSide,
        qty,
        stop_loss: parsePositiveNum(orderSl),
        target: parsePositiveNum(orderTarget),
        notes: orderNotes.trim() || null,
      })
      .then((pos) => {
        setOrderBusy(false);
        setOrderNotes("");
        loadPaper();
        onNotify(
          "Paper order filled",
          `${orderSide} ${pos.qty} ${pos.symbol} @ ₹${formatPrice(pos.entry_price)} (simulated)`,
          "success",
        );
      })
      .catch((err: unknown) => {
        setOrderBusy(false);
        onNotify("Paper order failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const handleSquareOff = (id: number, sym: string): void => {
    api
      .closePaperPosition(id)
      .then((closed) => {
        loadPaper();
        onNotify(
          "Position squared off",
          `${sym} closed @ ₹${formatPrice(closed.exit_price)} · Net ${formatSignedINR(closed.net_pnl)}`,
          "info",
        );
      })
      .catch((err: unknown) => {
        onNotify("Square-off failed", err instanceof Error ? err.message : "Error", "error");
      });
  };

  const unackedCount = alertLog.filter((a) => !a.acknowledged).length;
  const openPosCount = paper?.open_positions.length ?? 0;
  const liveOrderQuote = quotes.find(
    (q) => q.symbol === orderSymbol.trim().toUpperCase() && q.exchange === orderExchange,
  ) ?? quotes.find((q) => q.symbol === orderSymbol.trim().toUpperCase());

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-[#e6ebf2]">
            Risk, Alerts &amp; Paper Journal
          </h1>
          <p className="text-xs text-[#94a3b8]">
            Indian statutory charge calculator (Jan 2027 schedule), edge-triggered alert rules &amp; simulated paper blotter.
          </p>
        </div>

        {/* Sub-tab Strip */}
        <div role="tablist" aria-label="Risk and paper trading sections" className="inline-flex rounded-lg border border-[#1e2736] bg-[#0b0f16] p-1 gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "calculator"}
            onClick={() => setActiveTab("calculator")}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
              activeTab === "calculator"
                ? "bg-[#151b26] text-[#e6ebf2] border border-[#2c384a]"
                : "text-[#94a3b8] border border-transparent hover:text-[#e6ebf2]"
            }`}
          >
            <Calculator className="w-3.5 h-3.5" aria-hidden="true" />
            Size &amp; Charges
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "alerts"}
            onClick={() => setActiveTab("alerts")}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
              activeTab === "alerts"
                ? "bg-[#151b26] text-[#e6ebf2] border border-[#2c384a]"
                : "text-[#94a3b8] border border-transparent hover:text-[#e6ebf2]"
            }`}
          >
            <Bell className="w-3.5 h-3.5" aria-hidden="true" />
            Alerts
            {unackedCount > 0 && (
              <span className="num px-1.5 rounded-full bg-amber-500 text-[#090c12] text-[10px] font-bold">
                {unackedCount}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "paper"}
            onClick={() => setActiveTab("paper")}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
              activeTab === "paper"
                ? "bg-[#151b26] text-[#e6ebf2] border border-[#2c384a]"
                : "text-[#94a3b8] border border-transparent hover:text-[#e6ebf2]"
            }`}
          >
            <ShoppingCart className="w-3.5 h-3.5" aria-hidden="true" />
            Paper Blotter
            {openPosCount > 0 && (
              <span className="num px-1.5 rounded-full bg-emerald-500 text-[#090c12] text-[10px] font-bold">
                {openPosCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* TAB 1: Position Size & Indian Statutory Charges Calculator */}
      {activeTab === "calculator" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              runCalculation();
            }}
            className="terminal-panel p-4 lg:col-span-5 space-y-3"
          >
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
              Trade Parameters
            </h2>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-[#94a3b8] mb-1">Side</label>
                <div className="grid grid-cols-2 rounded-md border border-[#2c384b] bg-[#0b0e14] p-0.5 text-xs font-semibold">
                  {(["LONG", "SHORT"] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setCalcSide(s)}
                      className={`py-1.5 rounded transition-colors cursor-pointer ${
                        calcSide === s
                          ? s === "LONG"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : "bg-rose-500/20 text-rose-300"
                          : "text-[#94a3b8]"
                      }`}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-[11px] text-[#94a3b8] mb-1">Exchange</label>
                <div className="grid grid-cols-2 rounded-md border border-[#2c384b] bg-[#0b0e14] p-0.5 text-xs font-semibold">
                  {(["NSE", "BSE"] as const).map((ex) => (
                    <button
                      key={ex}
                      type="button"
                      onClick={() => setCalcExchange(ex)}
                      className={`py-1.5 rounded transition-colors cursor-pointer ${
                        calcExchange === ex ? "bg-sky-500/20 text-sky-300" : "text-[#94a3b8]"
                      }`}
                    >
                      {ex}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Capital (₹)</span>
                <input
                  type="number"
                  step="any"
                  value={calcCapital}
                  onChange={(e) => setCalcCapital(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Risk % per Trade</span>
                <input
                  type="number"
                  step="0.1"
                  value={calcRiskPct}
                  onChange={(e) => setCalcRiskPct(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Entry Price (₹)</span>
                <input
                  type="number"
                  step="0.05"
                  value={calcEntry}
                  onChange={(e) => setCalcEntry(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Stop Loss (₹)</span>
                <input
                  type="number"
                  step="0.05"
                  value={calcSl}
                  onChange={(e) => setCalcSl(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Target Price (₹)</span>
                <input
                  type="number"
                  step="0.05"
                  value={calcTarget}
                  onChange={(e) => setCalcTarget(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Leverage (MIS x)</span>
                <input
                  type="number"
                  step="0.5"
                  min="1"
                  max="10"
                  value={calcLeverage}
                  onChange={(e) => setCalcLeverage(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Qty Override (optional)</span>
                <input
                  type="number"
                  step="1"
                  min="1"
                  placeholder="Auto"
                  value={calcQtyOverride}
                  onChange={(e) => setCalcQtyOverride(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
                />
              </label>
              <label className="block min-w-0">
                <span className="text-[11px] text-[#94a3b8]">Broker Fee Profile</span>
                <select
                  value={calcBrokerMode}
                  onChange={(e) => setCalcBrokerMode(e.target.value as BrokerageMode)}
                  className="mt-1 w-full min-w-0 pl-2 pr-6 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] text-[11px] xl:text-xs"
                >
                  <option value="DISCOUNT_FLAT_20">Discount ₹20 / 0.03%</option>
                  <option value="ZERO">Zero Brokerage</option>
                  <option value="CUSTOM_PCT">Custom %</option>
                </select>
              </label>
            </div>

            {calcBrokerMode !== "ZERO" && (
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <label className="block">
                  <span className="text-[11px] text-[#94a3b8]">Flat Cap / Order (₹)</span>
                  <input
                    type="number"
                    step="1"
                    value={calcFlatCap}
                    onChange={(e) => setCalcFlatCap(e.target.value)}
                    className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                  />
                </label>
                <label className="block">
                  <span className="text-[11px] text-[#94a3b8]">Rate (decimal, e.g. 0.0003)</span>
                  <input
                    type="number"
                    step="0.0001"
                    value={calcBrokerPct}
                    onChange={(e) => setCalcBrokerPct(e.target.value)}
                    className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                  />
                </label>
              </div>
            )}

            <button
              type="submit"
              disabled={calcBusy}
              className="w-full py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-[#0b0e14] font-bold text-xs transition-colors cursor-pointer disabled:opacity-60"
            >
              {calcBusy ? "Calculating…" : "Calculate Position Size & Charges"}
            </button>
          </form>

          {/* Breakdown Output */}
          <section className="terminal-panel p-4 lg:col-span-7 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                Sizing &amp; Itemized Statutory Charges
              </h2>
              {calcResult && (
                <span className="num text-[11px] text-[#94a3b8]">
                  {calcResult.exchange} · Date {calcResult.trade_date}
                </span>
              )}
            </div>

            {calcResult ? (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Recommended Qty</div>
                    <div className="num text-xl font-bold text-sky-300 mt-0.5">
                      {calcResult.recommended_qty ?? calcResult.qty}
                    </div>
                  </div>
                  <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Risk Amount</div>
                    <div className="num text-lg font-bold text-rose-400 mt-0.5">
                      {formatINR(calcResult.risk_amount)}
                    </div>
                  </div>
                  <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Expected Reward</div>
                    <div className="num text-lg font-bold text-emerald-400 mt-0.5">
                      {formatINR(calcResult.expected_reward)}
                    </div>
                  </div>
                  <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">R:R Multiple</div>
                    <div className="num text-lg font-bold text-[#e5e7eb] mt-0.5">
                      {calcResult.r_multiple !== null ? `${calcResult.r_multiple.toFixed(2)}R` : "—"}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="rounded-lg border border-[#1f2937] bg-[#0b0e14] p-3 space-y-1.5">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8] font-semibold mb-2">
                      Statutory Breakdown (Qty: {calcResult.qty})
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#94a3b8]">Turnover</span>
                      <span className="num text-[#e5e7eb]">{formatINR(calcResult.turnover)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#94a3b8]">Brokerage (Buy + Sell)</span>
                      <span className="num text-[#e5e7eb]">{formatINR(calcResult.brokerage)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#94a3b8]">STT (0.025% sell-only)</span>
                      <span className="num text-[#e5e7eb]">{formatINR(calcResult.stt)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#94a3b8]">
                        Exchange Txn ({(calcResult.exchange_txn_rate * 100).toFixed(5)}%)
                      </span>
                      <span className="num text-[#e5e7eb]">{formatINR(calcResult.exchange_txn)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#94a3b8]">SEBI Turnover Fee</span>
                      <span className="num text-[#e5e7eb]">{formatINR(calcResult.sebi_charges)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#94a3b8]">Stamp Duty (0.003% buy-only)</span>
                      <span className="num text-[#e5e7eb]">{formatINR(calcResult.stamp_duty)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#94a3b8]">GST (18% excl. STT/Stamp)</span>
                      <span className="num text-[#e5e7eb]">{formatINR(calcResult.gst)}</span>
                    </div>
                    <div className="flex justify-between pt-2 mt-2 border-t border-[#1f2937] font-bold">
                      <span className="text-[#e5e7eb]">Total Charges</span>
                      <span className="num text-amber-300">{formatINR(calcResult.total_charges)}</span>
                    </div>
                  </div>

                  <div className="rounded-lg border border-[#1f2937] bg-[#0b0e14] p-3 flex flex-col justify-between gap-3">
                    <div className="space-y-2">
                      <div className="text-[10px] uppercase tracking-wider text-[#94a3b8] font-semibold mb-2">
                        Breakeven &amp; Net Post-Charges P&amp;L
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#94a3b8]">Breakeven Move</span>
                        <span className="num text-[#e5e7eb] font-semibold">
                          ₹{formatPrice(calcResult.breakeven_move)} / sh
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#94a3b8]">Breakeven Exit</span>
                        <span className="num text-sky-300 font-semibold">
                          ₹{formatPrice(calcResult.breakeven_price)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#94a3b8]">Round-Trip Cost %</span>
                        <span className="num text-[#e5e7eb]">
                          {calcResult.round_trip_cost_pct.toFixed(4)}%
                        </span>
                      </div>
                      <div className="flex justify-between items-baseline gap-2 pt-2 border-t border-[#1f2937]">
                        <span className="text-[#94a3b8]">Gross P&amp;L at Target</span>
                        <span className={`num whitespace-nowrap font-semibold ${deltaColorClass(calcResult.gross_pnl)}`}>
                          {formatSignedINR(calcResult.gross_pnl)}
                        </span>
                      </div>
                      <div className="flex justify-between items-baseline gap-2">
                        <span className="font-semibold text-[#e5e7eb]">Net P&amp;L (after charges)</span>
                        <span className={`num whitespace-nowrap text-base font-bold ${deltaColorClass(calcResult.net_pnl)}`}>
                          {formatSignedINR(calcResult.net_pnl)}
                        </span>
                      </div>
                    </div>

                    <p className="text-[10px] text-[#94a3b8] leading-snug pt-2 border-t border-[#1f2937]">
                      Note: BSE equity intraday transaction charge is 0.00375% through Dec 31, 2026
                      and revises to 0.00300% effective Jan 1, 2027 (date-aware on server).
                    </p>
                  </div>
                </div>
              </>
            ) : (
              <div className="py-10 text-center text-xs text-[#94a3b8]">
                Enter trade parameters and calculate to view exact charges.
              </div>
            )}
          </section>

          <div className="lg:col-span-12 space-y-4">
            {calcResult && (
              <ScenarioMatrixCard
                side={calcSide}
                exchange={calcExchange}
                entry={calcResult.entry}
                stopLoss={parsePositiveNum(calcSl) ?? calcResult.entry * 0.99}
                qty={calcResult.qty}
                capital={parsePositiveNum(calcCapital) ?? defaultCapital}
              />
            )}
            <PreTradeChecklistCard
              capital={parsePositiveNum(calcCapital) ?? defaultCapital}
              riskPct={parsePositiveNum(calcRiskPct) ?? defaultRiskPct}
              rrRatio={calcResult?.r_multiple ?? null}
            />
          </div>
        </div>
      )}

      {/* TAB 2: Alert Rules & Triggered Log */}
      {activeTab === "alerts" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-5 space-y-3">
            <form onSubmit={handleCreateRule} className="terminal-panel p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                  Create Alert Rule
                </h2>
                <button
                  type="button"
                  onClick={handleEnableBrowserNotifications}
                  className="text-[10px] text-sky-400 hover:text-sky-300 underline cursor-pointer"
                >
                  Enable desktop alerts
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <label className="block">
                  <span className="text-[11px] text-[#94a3b8]">Symbol</span>
                  <input
                    type="text"
                    value={ruleSymbol}
                    onChange={(e) => setRuleSymbol(e.target.value.toUpperCase())}
                    className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                  />
                </label>
                <label className="block">
                  <span className="text-[11px] text-[#94a3b8]">Exchange</span>
                  <select
                    value={ruleExchange}
                    onChange={(e) => setRuleExchange(e.target.value as Exchange)}
                    className="mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                  >
                    <option value="NSE">NSE</option>
                    <option value="BSE">BSE</option>
                  </select>
                </label>
                <label className="block">
                  <span className="text-[11px] text-[#94a3b8]">Metric</span>
                  <select
                    value={ruleMetric}
                    onChange={(e) => setRuleMetric(e.target.value as AlertMetric)}
                    className="mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                  >
                    {ALERT_METRICS.map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[11px] text-[#94a3b8]">Operator</span>
                  <select
                    value={ruleOp}
                    onChange={(e) => setRuleOp(e.target.value as AlertOperator)}
                    className="mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                  >
                    {ALERT_OPERATORS.map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[11px] text-[#94a3b8]">Threshold</span>
                  <input
                    type="number"
                    step="any"
                    value={ruleThreshold}
                    onChange={(e) => setRuleThreshold(e.target.value)}
                    className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                  />
                </label>
                <label className="block">
                  <span className="text-[11px] text-[#94a3b8]">Cooldown (sec)</span>
                  <input
                    type="number"
                    min="10"
                    value={ruleCooldown}
                    onChange={(e) => setRuleCooldown(e.target.value)}
                    className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                  />
                </label>
              </div>
              <label className="block text-xs">
                <span className="text-[11px] text-[#94a3b8]">Notes (optional)</span>
                <input
                  type="text"
                  value={ruleNotes}
                  onChange={(e) => setRuleNotes(e.target.value)}
                  placeholder="Breakout above day high…"
                  className="mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
                />
              </label>
              <button
                type="submit"
                className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-[#0b0e14] font-bold text-xs cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                Add Alert Rule
              </button>
            </form>

            <section className="terminal-panel">
              <div className="px-3.5 py-2.5 border-b border-[#1f2937] flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                  Active Rules ({rules.length})
                </h3>
              </div>
              <div className="divide-y divide-[#1f2937]/70 max-h-[360px] overflow-y-auto">
                {rules.length === 0 ? (
                  <div className="p-6 text-center text-xs text-[#94a3b8]">
                    No alert rules configured yet.
                  </div>
                ) : (
                  rules.map((r) => (
                    <div key={r.id ?? `${r.symbol}-${r.metric}`} className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="num font-bold text-[#e5e7eb]">{r.symbol}</span>
                          <span className="text-[10px] text-[#94a3b8]">{r.exchange}</span>
                          <span className="num text-[11px] text-sky-300">
                            {r.metric} {r.operator} {r.threshold}
                          </span>
                        </div>
                        {r.notes && <div className="text-[10px] text-[#94a3b8] truncate mt-0.5">{r.notes}</div>}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleToggleRule(r)}
                          className={`px-2 py-0.5 rounded border text-[10px] font-semibold cursor-pointer ${
                            r.enabled
                              ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                              : "bg-slate-800 text-slate-300 border-slate-600"
                          }`}
                        >
                          {r.enabled ? "ON" : "OFF"}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteRule(r.id)}
                          aria-label={`Delete alert rule for ${r.symbol}`}
                          className="p-1 rounded text-[#94a3b8] hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>

          <section className="terminal-panel lg:col-span-7">
            <div className="px-3.5 py-2.5 border-b border-[#1f2937] flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                Triggered Alert Log ({alertLog.length})
              </h2>
              <span className="num text-[11px] text-amber-300">{unackedCount} unacknowledged</span>
            </div>
            <div className="divide-y divide-[#1f2937]/70 max-h-[540px] overflow-y-auto">
              {alertLog.length === 0 ? (
                <div className="p-8 text-center text-xs text-[#94a3b8]">
                  No triggered alerts logged yet. Rules evaluate live on every incoming tick.
                </div>
              ) : (
                alertLog.map((alert) => (
                  <div
                    key={alert.id}
                    className={`px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs ${
                      alert.acknowledged ? "opacity-70" : "bg-amber-500/6"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onOpenSymbol(alert.symbol, alert.exchange)}
                          className="num font-bold text-sky-300 hover:underline cursor-pointer"
                        >
                          {alert.symbol}
                        </button>
                        <span className="num text-[10px] text-[#94a3b8]">
                          {formatIsoIstTime(alert.triggered_at_ist)}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-[#161d2a] border border-[#2c384b] text-[9px] font-semibold text-[#94a3b8]">
                          {alert.severity}
                        </span>
                      </div>
                      <p className="text-[#e5e7eb] mt-0.5 leading-snug">{alert.message}</p>
                    </div>
                    {!alert.acknowledged ? (
                      <button
                        type="button"
                        onClick={() => handleAckAlert(alert.id)}
                        className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 text-[11px] font-semibold cursor-pointer"
                      >
                        <Check className="w-3 h-3" aria-hidden="true" />
                        Ack
                      </button>
                    ) : (
                      <span className="text-[10px] text-[#94a3b8] shrink-0">Acked</span>
                    )}
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: Paper Trading Blotter */}
      {activeTab === "paper" && (
        <div className="space-y-4">
          {/* KPI Summary Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            <div className="terminal-panel p-3">
              <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Net P&amp;L</div>
              <div className={`num text-base font-bold mt-0.5 ${deltaColorClass(paper?.net_pnl)}`}>
                {formatSignedINR(paper?.net_pnl)}
              </div>
            </div>
            <div className="terminal-panel p-3">
              <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Unrealized MTM</div>
              <div className={`num text-base font-bold mt-0.5 ${deltaColorClass(paper?.unrealized_mtm_pnl)}`}>
                {formatSignedINR(paper?.unrealized_mtm_pnl)}
              </div>
            </div>
            <div className="terminal-panel p-3">
              <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Realized P&amp;L</div>
              <div className={`num text-base font-bold mt-0.5 ${deltaColorClass(paper?.realized_pnl)}`}>
                {formatSignedINR(paper?.realized_pnl)}
              </div>
            </div>
            <div className="terminal-panel p-3">
              <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Est. Charges</div>
              <div className="num text-base font-bold text-amber-300 mt-0.5">
                {formatINR(paper?.total_est_charges)}
              </div>
            </div>
            <div className="terminal-panel p-3">
              <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Win Rate / PF</div>
              <div className="num text-base font-bold text-[#e5e7eb] mt-0.5">
                {paper?.win_rate_pct !== null && paper?.win_rate_pct !== undefined
                  ? `${paper.win_rate_pct.toFixed(0)}%`
                  : "—"}{" "}
                /{" "}
                {paper?.profit_factor !== null && paper?.profit_factor !== undefined
                  ? paper.profit_factor.toFixed(2)
                  : "—"}
              </div>
            </div>
            <div className="terminal-panel p-3">
              <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Max Drawdown</div>
              <div className="num text-base font-bold text-rose-400 mt-0.5">
                {formatINR(paper?.max_intraday_drawdown)}
              </div>
            </div>
          </div>

          {/* Quick Order Form */}
          <form onSubmit={handlePlacePaperOrder} className="terminal-panel p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                Quick Simulated Paper Order (Executes at Live LTP)
              </h2>
              {liveOrderQuote && (
                <span className="num text-xs text-sky-300">
                  {liveOrderQuote.symbol} LTP: ₹{formatPrice(liveOrderQuote.ltp)}
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2.5 text-xs items-end">
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Symbol</span>
                <input
                  type="text"
                  value={orderSymbol}
                  onChange={(e) => setOrderSymbol(e.target.value.toUpperCase())}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Exchange</span>
                <select
                  value={orderExchange}
                  onChange={(e) => setOrderExchange(e.target.value as Exchange)}
                  className="mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                >
                  <option value="NSE">NSE</option>
                  <option value="BSE">BSE</option>
                </select>
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Side</span>
                <select
                  value={orderSide}
                  onChange={(e) => setOrderSide(e.target.value as PaperSide)}
                  className="mt-1 w-full px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                >
                  <option value="BUY">BUY (Long)</option>
                  <option value="SELL">SELL (Short)</option>
                </select>
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Qty</span>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={orderQty}
                  onChange={(e) => setOrderQty(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Stop Loss (opt)</span>
                <input
                  type="number"
                  step="0.05"
                  placeholder="None"
                  value={orderSl}
                  onChange={(e) => setOrderSl(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#94a3b8]">Target (opt)</span>
                <input
                  type="number"
                  step="0.05"
                  placeholder="None"
                  value={orderTarget}
                  onChange={(e) => setOrderTarget(e.target.value)}
                  className="num mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
                />
              </label>
              <button
                type="submit"
                disabled={orderBusy}
                className={`py-2 px-3 rounded-lg font-bold text-xs transition-colors cursor-pointer disabled:opacity-50 ${
                  orderSide === "BUY"
                    ? "bg-emerald-500 hover:bg-emerald-400 text-[#0b0e14]"
                    : "bg-rose-500 hover:bg-rose-400 text-[#0b0e14]"
                }`}
              >
                {orderBusy ? "Placing…" : `Paper ${orderSide}`}
              </button>
            </div>
            <label className="block mt-2.5 text-xs">
              <span className="text-[11px] text-[#94a3b8]">Journal Note (optional)</span>
              <input
                type="text"
                value={orderNotes}
                onChange={(e) => setOrderNotes(e.target.value)}
                placeholder="e.g. VWAP reclaim with 2.1x RVOL on 5m"
                className="mt-1 w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#e5e7eb] placeholder:text-[#8494ab]"
              />
            </label>
          </form>

          {/* Open Positions */}
          <section className="terminal-panel">
            <div className="px-3.5 py-2.5 border-b border-[#1f2937] flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                Open Positions ({paper?.open_positions.length ?? 0})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse min-w-[700px]">
                <thead>
                  <tr className="border-b border-[#1f2937] text-[10px] uppercase tracking-wider text-[#94a3b8]">
                    <th scope="col" className="text-left px-3 py-2 font-medium">Symbol</th>
                    <th scope="col" className="text-center px-2 py-2 font-medium">Side</th>
                    <th scope="col" className="text-right px-2 py-2 font-medium">Qty</th>
                    <th scope="col" className="text-right px-2 py-2 font-medium">Entry</th>
                    <th scope="col" className="text-right px-2 py-2 font-medium">LTP</th>
                    <th scope="col" className="text-right px-2 py-2 font-medium">SL / Target</th>
                    <th scope="col" className="text-right px-2 py-2 font-medium">MTM P&amp;L</th>
                    <th scope="col" className="text-right px-3 py-2 font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1f2937]/60">
                  {!paper || paper.open_positions.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-3 py-6 text-center text-[#94a3b8]">
                        No open paper positions.
                      </td>
                    </tr>
                  ) : (
                    paper.open_positions.map((pos) => (
                      <tr key={pos.id} className="hover:bg-[#161d2a]">
                        <td className="px-3 py-2 num font-semibold text-[#e5e7eb]">
                          {pos.symbol} <span className="text-[10px] text-[#94a3b8]">{pos.exchange}</span>
                        </td>
                        <td className="px-2 py-2 text-center">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              pos.side === "LONG"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-rose-500/15 text-rose-300"
                            }`}
                          >
                            {pos.side}
                          </span>
                        </td>
                        <td className="num text-right px-2 py-2 text-[#e5e7eb]">{pos.qty}</td>
                        <td className="num text-right px-2 py-2 text-[#e5e7eb]">₹{formatPrice(pos.entry_price)}</td>
                        <td className="num text-right px-2 py-2 text-[#e5e7eb]">₹{formatPrice(pos.current_ltp)}</td>
                        <td className="num text-right px-2 py-2 text-[#94a3b8]">
                          {pos.stop_loss ? `₹${formatPrice(pos.stop_loss)}` : "—"} /{" "}
                          {pos.target ? `₹${formatPrice(pos.target)}` : "—"}
                        </td>
                        <td className={`num text-right px-2 py-2 font-bold ${deltaColorClass(pos.unrealized_pnl)}`}>
                          {formatSignedINR(pos.unrealized_pnl)}
                        </td>
                        <td className="text-right px-3 py-2">
                          <button
                            type="button"
                            onClick={() => handleSquareOff(pos.id, pos.symbol)}
                            className="px-2.5 py-1 rounded border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 text-[11px] font-semibold cursor-pointer"
                          >
                            Square Off
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Closed Journal & CSV Export */}
          <section className="terminal-panel">
            <div className="px-3.5 py-2.5 border-b border-[#1f2937] flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                Closed Trade Journal ({paper?.closed_positions.length ?? 0})
              </h2>
              <a
                href={getPaperExportCsvUrl()}
                download="in-pulse-paper-journal.csv"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[#2c384b] bg-[#0b0e14] hover:border-sky-400/50 text-xs font-medium text-sky-300"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Export CSV
              </a>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-collapse min-w-[700px]">
                <thead>
                  <tr className="border-b border-[#1f2937] text-[10px] uppercase tracking-wider text-[#94a3b8]">
                    <th scope="col" className="text-left px-3 py-2 font-medium">Symbol</th>
                    <th scope="col" className="text-center px-2 py-2 font-medium">Side</th>
                    <th scope="col" className="text-right px-2 py-2 font-medium">Qty</th>
                    <th scope="col" className="text-right px-2 py-2 font-medium">Entry → Exit</th>
                    <th scope="col" className="text-center px-2 py-2 font-medium">Reason</th>
                    <th scope="col" className="text-right px-2 py-2 font-medium">Charges</th>
                    <th scope="col" className="text-right px-3 py-2 font-medium">Net P&amp;L</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1f2937]/60">
                  {!paper || paper.closed_positions.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-3 py-6 text-center text-[#94a3b8]">
                        No closed paper trades yet.
                      </td>
                    </tr>
                  ) : (
                    paper.closed_positions.map((pos) => (
                      <tr key={pos.id} className="hover:bg-[#161d2a]">
                        <td className="px-3 py-2 num font-semibold text-[#e5e7eb]">{pos.symbol}</td>
                        <td className="px-2 py-2 text-center text-[#94a3b8]">{pos.side}</td>
                        <td className="num text-right px-2 py-2 text-[#e5e7eb]">{pos.qty}</td>
                        <td className="num text-right px-2 py-2 text-[#e5e7eb]">
                          ₹{formatPrice(pos.entry_price)} → ₹{formatPrice(pos.exit_price)}
                        </td>
                        <td className="px-2 py-2 text-center">
                          <span className="px-1.5 py-0.5 rounded bg-[#161d2a] border border-[#2c384b] text-[10px] text-[#94a3b8]">
                            {pos.exit_reason ?? "MANUAL"}
                          </span>
                        </td>
                        <td className="num text-right px-2 py-2 text-amber-300">
                          {formatINR(pos.entry_charges + pos.exit_charges)}
                        </td>
                        <td className={`num text-right px-3 py-2 font-bold ${deltaColorClass(pos.net_pnl)}`}>
                          {formatSignedINR(pos.net_pnl)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
