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
          className="hidden md:flex w-[58px] lg:w-[68px] shrink-0 border-r border-[#1f2937] bg-[#0d1118] flex-col items-center py-2.5 gap-1.5"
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
                className={`relative w-11 lg:w-14 py-2 rounded-lg flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer border ${
                  active
                    ? "bg-sky-500/15 text-sky-300 border-sky-400/35"
                    : "text-[#94a3b8] border-transparent hover:text-[#e5e7eb] hover:bg-[#161d2a]"
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="text-[10px] font-medium leading-none">{item.shortLabel}</span>
                <span className="num text-[9px] text-[#8494ab] leading-none mt-0.5">
                  {item.keyHint}
                </span>
                {badge > 0 && (
                  <span className="num absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-[#0b0e14] text-[10px] font-bold flex items-center justify-center">
                    {badge > 9 ? "9+" : badge}
                  </span>
                )}
              </button>
            );
          })}
        </aside>

        {/* Main Workspace — extra bottom padding on mobile clears fixed bottom nav */}
        <main className="flex-1 min-w-0 p-2.5 sm:p-3 lg:p-4 pb-20 md:pb-4 overflow-x-clip">
          {children}
        </main>
      </div>

      {/* Persistent Regulatory Disclaimer Footer */}
      <footer className="hidden md:flex border-t border-[#1f2937] bg-[#0d1118] px-4 py-2 flex-wrap items-center justify-between gap-2 text-[11px] text-[#94a3b8]">
        <p className="leading-snug">
          <strong className="text-[#e5e7eb] font-semibold">Disclaimer:</strong>{" "}
          Educational &amp; analytical insights only — not SEBI-registered investment advice.
          Paper trading only; no real broker order execution.
        </p>
        <div className="flex items-center gap-3 text-[10px] text-[#8494ab] whitespace-nowrap">
          <span>Shortcuts: / Search · 1–6 Views · Space Replay · R Refresh</span>
          <span>
            Charts powered by{" "}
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
        className="md:hidden fixed bottom-0 inset-x-0 z-40 border-t border-[#1f2937] bg-[#0b0e14]/98 backdrop-blur-md pb-[env(safe-area-inset-bottom)]"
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
                className={`relative flex flex-col items-center justify-center gap-0.5 rounded-lg mx-0.5 my-1 transition-colors cursor-pointer ${
                  active
                    ? "text-sky-300 bg-sky-500/12"
                    : "text-[#94a3b8] active:bg-[#161d2a]"
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="text-[10px] font-medium leading-none">{item.shortLabel}</span>
                {badge > 0 && (
                  <span className="num absolute top-1 right-2.5 min-w-[14px] h-3.5 px-1 rounded-full bg-amber-500 text-[#0b0e14] text-[9px] font-bold flex items-center justify-center">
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
