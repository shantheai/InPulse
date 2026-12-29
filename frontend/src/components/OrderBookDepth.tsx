import { Layers } from "lucide-react";
import type { OrderBook } from "../types/contracts";
import { formatIndianCompact, formatPrice } from "../lib/format";

export interface OrderBookDepthProps {
  orderBook: OrderBook | null;
  sourceLabel?: string;
}

export function OrderBookDepth({ orderBook, sourceLabel }: OrderBookDepthProps) {
  if (!orderBook || (orderBook.bids.length === 0 && orderBook.asks.length === 0)) {
    return (
      <div className="terminal-panel p-3">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-xs font-semibold text-[#e5e7eb] uppercase tracking-wider flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5 text-[#94a3b8]" aria-hidden="true" />
            5-Level Market Depth
          </h3>
        </div>
        <div className="rounded-md border border-dashed border-[#2c384b] bg-[#0b0e14]/70 px-3 py-5 text-center">
          <p className="text-xs font-medium text-[#94a3b8]">Depth unavailable on current feed</p>
          {sourceLabel && (
            <p className="text-[11px] text-[#8494ab] mt-1">Active feed: {sourceLabel}</p>
          )}
        </div>
      </div>
    );
  }

  const bids = orderBook.bids.slice(0, 5);
  const asks = orderBook.asks.slice(0, 5);
  const maxQty = Math.max(
    1,
    ...bids.map((l) => l.quantity),
    ...asks.map((l) => l.quantity),
  );
  const bestBid = bids[0]?.price ?? 0;
  const bestAsk = asks[0]?.price ?? 0;
  const spread = bestBid > 0 && bestAsk > 0 ? bestAsk - bestBid : 0;
  const spreadBps = bestBid > 0 && spread > 0 ? (spread / bestBid) * 10000 : 0;

  const totalBuy = orderBook.total_buy_qty || bids.reduce((acc, b) => acc + b.quantity, 0);
  const totalSell = orderBook.total_sell_qty || asks.reduce((acc, a) => acc + a.quantity, 0);
  const combined = totalBuy + totalSell;
  const buyRatioPct = combined > 0 ? (totalBuy / combined) * 100 : 50;
  const pressureRatio = totalSell > 0 ? totalBuy / totalSell : totalBuy > 0 ? 9.99 : 1;

  return (
    <div className="terminal-panel p-3">
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <h3 className="text-xs font-semibold text-[#e5e7eb] uppercase tracking-wider flex items-center gap-1.5">
          <Layers className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
          5-Level Market Depth
        </h3>
        <span className="num text-[11px] text-[#94a3b8]">
          Spread: <span className="text-[#e5e7eb]">₹{formatPrice(spread)}</span>{" "}
          <span className="text-[#8494ab]">({spreadBps.toFixed(1)} bps)</span>
        </span>
      </div>

      {/* Buy vs Sell pressure ratio bar */}
      <div className="mb-2.5">
        <div className="flex items-center justify-between text-[11px] mb-1">
          <span className="num text-emerald-400 font-medium">
            Buy {buyRatioPct.toFixed(1)}%
          </span>
          <span className="num text-[#94a3b8]">
            B/S {pressureRatio.toFixed(2)}x
          </span>
          <span className="num text-rose-400 font-medium">
            Sell {(100 - buyRatioPct).toFixed(1)}%
          </span>
        </div>
        <div className="h-1.5 w-full rounded-full overflow-hidden bg-[#1f2937] flex">
          <div
            className="h-full bg-emerald-500 transition-[width] duration-300"
            style={{ width: `${Math.max(0, Math.min(100, buyRatioPct))}%` }}
          />
          <div
            className="h-full bg-rose-500 transition-[width] duration-300"
            style={{ width: `${Math.max(0, Math.min(100, 100 - buyRatioPct))}%` }}
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        {/* Bids column */}
        <div>
          <div className="grid grid-cols-2 text-[10px] font-semibold uppercase tracking-wider text-[#94a3b8] px-1.5 pb-1">
            <span>Qty</span>
            <span className="text-right">Bid ₹</span>
          </div>
          <div className="space-y-0.5">
            {Array.from({ length: 5 }).map((_, idx) => {
              const lvl = bids[idx];
              const pct = lvl ? Math.min(100, (lvl.quantity / maxQty) * 100) : 0;
              return (
                <div
                  key={`bid-${idx}`}
                  className="relative flex items-center justify-between px-1.5 py-1 rounded text-[11px] overflow-hidden bg-[#0b0e14]/70"
                >
                  <div
                    className="absolute inset-y-0 right-0 bg-emerald-500/18 pointer-events-none"
                    style={{ width: `${pct}%` }}
                  />
                  <span className="relative num text-[#e5e7eb]">
                    {lvl ? formatIndianCompact(lvl.quantity) : "—"}
                  </span>
                  <span className="relative num font-semibold text-emerald-400">
                    {lvl ? formatPrice(lvl.price) : "—"}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Asks column */}
        <div>
          <div className="grid grid-cols-2 text-[10px] font-semibold uppercase tracking-wider text-[#94a3b8] px-1.5 pb-1">
            <span>Ask ₹</span>
            <span className="text-right">Qty</span>
          </div>
          <div className="space-y-0.5">
            {Array.from({ length: 5 }).map((_, idx) => {
              const lvl = asks[idx];
              const pct = lvl ? Math.min(100, (lvl.quantity / maxQty) * 100) : 0;
              return (
                <div
                  key={`ask-${idx}`}
                  className="relative flex items-center justify-between px-1.5 py-1 rounded text-[11px] overflow-hidden bg-[#0b0e14]/70"
                >
                  <div
                    className="absolute inset-y-0 left-0 bg-rose-500/18 pointer-events-none"
                    style={{ width: `${pct}%` }}
                  />
                  <span className="relative num font-semibold text-rose-400">
                    {lvl ? formatPrice(lvl.price) : "—"}
                  </span>
                  <span className="relative num text-[#e5e7eb]">
                    {lvl ? formatIndianCompact(lvl.quantity) : "—"}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5 mt-2 pt-2 border-t border-[#1f2937] text-[11px]">
        <div className="flex items-center justify-between px-1">
          <span className="text-[#94a3b8]">Total Buy</span>
          <span className="num text-emerald-300 font-semibold">{formatIndianCompact(totalBuy)}</span>
        </div>
        <div className="flex items-center justify-between px-1">
          <span className="text-[#94a3b8]">Total Sell</span>
          <span className="num text-rose-300 font-semibold">{formatIndianCompact(totalSell)}</span>
        </div>
      </div>
    </div>
  );
}
