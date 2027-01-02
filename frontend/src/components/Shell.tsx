import type { ReactNode } from "react";
import {
  Activity,
  CandlestickChart,
  Newspaper,
  Radar,
  Settings2,
  ShieldAlert,
} from "lucide-react";
import type { IndexQuote, MarketClockInfo, ProvenanceMeta } from "../types/contracts";
import type { ConnectionState } from "../lib/wsClient";
import { IndexRibbon } from "./IndexRibbon";

export type ViewId = "pulse" | "terminal" | "scanner" | "news" | "risk" | "settings";

export interface ShellProps {
  activeView: ViewId;
  onSelectView: (view: ViewId) => void;
  indices: IndexQuote[];
  meta: ProvenanceMeta | null;
  marketClock: MarketClockInfo | null;
  connectionState: ConnectionState;
  flashMap: Record<string, "up" | "down">;
  isRefreshing: boolean;
  unackedAlertCount: number;
  openPositionCount: number;
  onOpenSearch: () => void;
  onForceRefresh: () => void;
  children: ReactNode;
}

interface NavItem {
  id: ViewId;
  keyHint: string;
  label: string;
  shortLabel: string;
  icon: typeof Activity;
}

const NAV_ITEMS: NavItem[] = [
  { id: "pulse", keyHint: "1", label: "Market Pulse", shortLabel: "Pulse", icon: Activity },
  { id: "terminal", keyHint: "2", label: "Live Terminal", shortLabel: "Chart", icon: CandlestickChart },
  { id: "scanner", keyHint: "3", label: "Scanner & Signals", shortLabel: "Scan", icon: Radar },
  { id: "news", keyHint: "4", label: "High-Value News", shortLabel: "News", icon: Newspaper },
  { id: "risk", keyHint: "5", label: "Risk, Alerts & Paper", shortLabel: "Risk", icon: ShieldAlert },
  { id: "settings", keyHint: "6", label: "Data & Settings", shortLabel: "Data", icon: Settings2 },
];

export function Shell({
  activeView,
  onSelectView,
  indices,
  meta,
  marketClock,
  connectionState,
  flashMap,
  isRefreshing,
  unackedAlertCount,
  openPositionCount,
  onOpenSearch,
  onForceRefresh,
  children,
}: ShellProps) {
  return (
    <div className="min-h-screen flex flex-col bg-[#0b0e14] text-[#e5e7eb]">
      <IndexRibbon
        indices={indices}
        meta={meta}
        marketClock={marketClock}
        connectionState={connectionState}
        flashMap={flashMap}
        isRefreshing={isRefreshing}
        onOpenSearch={onOpenSearch}
        onForceRefresh={onForceRefresh}
        onGoHome={() => onSelectView("pulse")}
      />

      <div className="flex-1 flex min-w-0">
        {/* Desktop / Tablet Left Navigation Rail */}
        <aside
          aria-label="Primary terminal navigation"
          className="hidden md:flex w-[60px] lg:w-[68px] shrink-0 border-r border-[#1e2736] bg-[#0b0f16] flex-col items-center py-2.5 gap-1"
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            const badge =
              item.id === "risk" ? unackedAlertCount + openPositionCount : 0;

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectView(item.id)}
                aria-current={active ? "page" : undefined}
                aria-label={`${item.label} (shortcut ${item.keyHint})`}
                title={`${item.label} [${item.keyHint}]`}
                className={`relative w-12 lg:w-14 py-2 rounded-lg flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer ${
                  active
                    ? "bg-[#151b26] text-[#f1f5f9]"
                    : "text-[#8494ab] hover:text-[#e6ebf2] hover:bg-[#11161f]"
                }`}
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute left-0 top-2 bottom-2 w-0.5 rounded-r bg-sky-400"
                  />
                )}
                <Icon className={`w-4 h-4 shrink-0 ${active ? "text-sky-400" : ""}`} aria-hidden="true" />
                <span className="text-[10px] font-medium leading-none">{item.shortLabel}</span>
                {badge > 0 && (
                  <span className="num absolute -top-0.5 right-0.5 min-w-[15px] h-[15px] px-1 rounded-full bg-amber-500 text-[#090c12] text-[9px] font-bold flex items-center justify-center">
                    {badge > 9 ? "9+" : badge}
                  </span>
                )}
              </button>
            );
          })}
        </aside>

        {/* Main Workspace — extra bottom padding on mobile clears fixed bottom nav */}
        <main className="flex-1 min-w-0 p-3 sm:p-4 lg:p-5 pb-20 md:pb-6 overflow-x-clip">
          <div className="max-w-[1600px] mx-auto w-full min-w-0">{children}</div>
        </main>
      </div>

      {/* Persistent Regulatory Disclaimer Footer */}
      <footer className="hidden md:flex border-t border-[#1e2736] bg-[#0b0f16] px-5 py-2 flex-wrap items-center justify-between gap-2 text-[11px] text-[#7c8ca3]">
        <p className="leading-snug">
          <strong className="text-[#cbd5e1] font-medium">Disclaimer:</strong>{" "}
          Educational &amp; analytical insights only — not SEBI-registered investment advice.
          Paper trading only; no real broker order execution.
        </p>
        <div className="flex items-center gap-3 text-[10px] text-[#7c8ca3] whitespace-nowrap">
          <span>Shortcuts: / Search · 1–6 Views · Space Replay · R Refresh</span>
          <span>
            Charts by{" "}
            <a
              href="https://www.tradingview.com/"
              target="_blank"
              rel="noreferrer"
              className="text-[#94a3b8] hover:text-sky-400 underline underline-offset-2"
            >
              TradingView
            </a>
          </span>
        </div>
      </footer>

      {/* Mobile Bottom Navigation Bar */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 inset-x-0 z-40 border-t border-[#1e2736] bg-[#090c12]/98 backdrop-blur-md pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-6 h-14 px-0.5">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            const badge =
              item.id === "risk" ? unackedAlertCount + openPositionCount : 0;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectView(item.id)}
                aria-current={active ? "page" : undefined}
                aria-label={item.label}
                className={`relative flex flex-col items-center justify-center gap-1 mx-0.5 my-1 rounded-md transition-colors cursor-pointer ${
                  active
                    ? "text-sky-300"
                    : "text-[#8494ab] active:bg-[#151b26]"
                }`}
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute -top-1 inset-x-3 h-0.5 rounded-full bg-sky-400"
                  />
                )}
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="text-[10px] font-medium leading-none">{item.shortLabel}</span>
                {badge > 0 && (
                  <span className="num absolute top-1 right-2.5 min-w-[14px] h-3.5 px-1 rounded-full bg-amber-500 text-[#090c12] text-[9px] font-bold flex items-center justify-center">
                    {badge > 9 ? "9+" : badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
