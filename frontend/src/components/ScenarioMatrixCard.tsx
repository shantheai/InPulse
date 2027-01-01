import { useMemo, useState } from "react";
import { Layers } from "lucide-react";
import type { Direction, Exchange } from "../types/contracts";
import { computeScenarioMatrix } from "../lib/proCopilotEngine";
import { deltaColorClass, formatPrice, formatSignedINR } from "../lib/format";

interface ScenarioMatrixCardProps {
  side: Direction;
  exchange: Exchange;
  entry: number;
  stopLoss: number;
  qty: number;
  capital: number;
}

export function ScenarioMatrixCard({
  side,
  exchange,
  entry,
  stopLoss,
  qty,
  capital,
}: ScenarioMatrixCardProps) {
  const [brokerFee, setBrokerFee] = useState<number>(20);

  const rows = useMemo(
    () =>
      computeScenarioMatrix({
        side,
        exchange,
        entry,
        stopLoss,
        qty,
        capital,
        flatFeePerOrder: brokerFee,
      }),
    [side, exchange, entry, stopLoss, qty, capital, brokerFee],
  );

  if (rows.length === 0) return null;

  return (
    <section
      className="terminal-panel p-4 space-y-2.5"
      aria-label="Post-Charges R-Multiple Scenario Matrix"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
            2027 Post-Charges R-Multiple Scenario Matrix
          </h2>
          <p className="text-[10px] text-[#94a3b8]">
            Exact Net P&amp;L across {exchange} intraday charges ({exchange === "BSE" ? "0.00300%" : "0.00297%"} txn, STT, Stamp, SEBI, 18% GST)
          </p>
        </div>
        <div className="inline-flex rounded-md border border-[#2c384b] bg-[#0b0e14] p-0.5 text-[10px] font-semibold">
          <button
            type="button"
            onClick={() => setBrokerFee(20)}
            aria-pressed={brokerFee === 20}
            className={`px-2 py-0.5 rounded cursor-pointer ${
              brokerFee === 20 ? "bg-sky-500/22 text-sky-200" : "text-[#94a3b8]"
            }`}
          >
            ₹20 Flat (Zerodha/Angel)
          </button>
          <button
            type="button"
            onClick={() => setBrokerFee(0)}
            aria-pressed={brokerFee === 0}
            className={`px-2 py-0.5 rounded cursor-pointer ${
              brokerFee === 0 ? "bg-emerald-500/22 text-emerald-200" : "text-[#94a3b8]"
            }`}
          >
            ₹0 Brok
          </button>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-[10px] sm:text-[11px] border-collapse">
          <thead>
            <tr className="border-b border-[#1f2937] text-[9px] uppercase tracking-wider text-[#94a3b8]">
              <th scope="col" className="text-left py-1.5 pr-1 font-medium">R</th>
              <th scope="col" className="text-right py-1.5 px-1 font-medium">Exit</th>
              <th scope="col" className="text-right py-1.5 px-1 font-medium">Fees</th>
              <th scope="col" className="text-right py-1.5 px-1 font-medium">Net P&amp;L</th>
              <th scope="col" className="text-right py-1.5 pl-1 font-medium">% Cap</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1f2937]/60 num">
            {rows.map((r) => (
              <tr
                key={r.label}
                className={r.rMultiple === 0 ? "bg-sky-500/6" : "hover:bg-[#161d2a]/60"}
              >
                <td className="py-1.5 pr-1 font-sans font-semibold text-[#e5e7eb] whitespace-nowrap">
                  {r.rMultiple === 0 ? "0R (BE)" : r.label}
                </td>
                <td className="py-1.5 px-1 text-right text-[#cbd5e1] whitespace-nowrap">
                  ₹{formatPrice(r.exitPrice)}
                </td>
                <td className="py-1.5 px-1 text-right text-amber-300 whitespace-nowrap">
                  ₹{r.estCharges.toFixed(0)}
                </td>
                <td className={`py-1.5 px-1 text-right font-bold whitespace-nowrap ${deltaColorClass(r.netPnl)}`}>
                  {formatSignedINR(r.netPnl)}
                </td>
                <td className={`py-1.5 pl-1 text-right font-semibold whitespace-nowrap ${deltaColorClass(r.capitalPct)}`}>
                  {r.capitalPct > 0 ? "+" : ""}
                  {r.capitalPct.toFixed(2)}%
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
