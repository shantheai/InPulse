import rawMaster from "./nseMasterData.json";

export type SecuritySeriesClass = "EQ" | "BE" | "SME" | "OTHER";

export interface SecurityMasterEntry {
  symbol: string;
  companyName: string;
  series: string;
  seriesClass: SecuritySeriesClass;
  isin: string;
  lotSize: number;
  intradayEligible: boolean;
}

const COMPACT_ROWS = rawMaster as Array<[string, string, string, string, number]>;

function classifySeries(series: string): SecuritySeriesClass {
  const s = series.toUpperCase();
  if (s === "EQ") return "EQ";
  if (s === "BE" || s === "BZ") return "BE";
  if (s === "SM" || s === "ST" || s === "SZ") return "SME";
  return "OTHER";
}

export const NSE_SECURITY_MASTER: ReadonlyArray<SecurityMasterEntry> = COMPACT_ROWS.map(
  ([symbol, companyName, series, isin, lotSize]) => {
    const seriesClass = classifySeries(series);
    return {
      symbol,
      companyName,
      series,
      seriesClass,
      isin,
      lotSize,
      intradayEligible: seriesClass === "EQ",
    };
  },
);

export const NSE_MASTER_COUNTS = {
  total: NSE_SECURITY_MASTER.length,
  eq: NSE_SECURITY_MASTER.filter((s) => s.seriesClass === "EQ").length,
  be: NSE_SECURITY_MASTER.filter((s) => s.seriesClass === "BE").length,
  sme: NSE_SECURITY_MASTER.filter((s) => s.seriesClass === "SME").length,
  other: NSE_SECURITY_MASTER.filter((s) => s.seriesClass === "OTHER").length,
};

export function searchSecurityMaster(
  query: string,
  opts?: { limit?: number; seriesFilter?: "ALL" | SecuritySeriesClass },
): SecurityMasterEntry[] {
  const q = query.trim().toLowerCase();
  const limit = opts?.limit ?? 30;
  const sf = opts?.seriesFilter ?? "ALL";
  const out: SecurityMasterEntry[] = [];
  for (const item of NSE_SECURITY_MASTER) {
    if (sf !== "ALL" && item.seriesClass !== sf) continue;
    if (
      q &&
      !item.symbol.toLowerCase().includes(q) &&
      !item.companyName.toLowerCase().includes(q) &&
      !item.isin.toLowerCase().includes(q)
    ) {
      continue;
    }
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}
