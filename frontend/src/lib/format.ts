import type { BiasLabel, DataSource, SetupType } from "../types/contracts";

/** IST offset in seconds (UTC+05:30). Used ONLY for lightweight-charts intraday display. */
export const IST_OFFSET_SEC = 19800;

/**
 * Convert a true UTC epoch timestamp (seconds) into a shifted timestamp for
 * TradingView lightweight-charts v5 intraday axis display in IST (UTC+05:30).
 * Do NOT apply to API payloads or non-chart timestamps.
 */
export function toChartIstTimestamp(utcEpochSec: number): number {
  return Math.floor(utcEpochSec) + IST_OFFSET_SEC;
}

const inrFormatter2 = new Intl.NumberFormat("en-IN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const inrFormatter0 = new Intl.NumberFormat("en-IN", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const istTimeFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const istDateTimeFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Format an Indian Rupee amount, e.g. ₹1,24,500.50 */
export function formatINR(value: number | null | undefined, decimals = 2): string {
  if (!isFiniteNumber(value)) return "—";
  const abs = Math.abs(value);
  const formatted = decimals === 0 ? inrFormatter0.format(abs) : inrFormatter2.format(abs);
  return value < 0 ? `-₹${formatted}` : `₹${formatted}`;
}

/** Format a signed Indian Rupee delta, e.g. +₹1,240.50 or -₹320.00 */
export function formatSignedINR(value: number | null | undefined, decimals = 2): string {
  if (!isFiniteNumber(value)) return "—";
  const abs = Math.abs(value);
  const formatted = decimals === 0 ? inrFormatter0.format(abs) : inrFormatter2.format(abs);
  if (value > 0) return `+₹${formatted}`;
  if (value < 0) return `-₹${formatted}`;
  return `₹${formatted}`;
}

/** Format a stock/index price without currency symbol, e.g. 2,845.65 */
export function formatPrice(value: number | null | undefined, decimals = 2): string {
  if (!isFiniteNumber(value)) return "—";
  return value.toLocaleString("en-IN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** Format a signed price change, e.g. +18.45 or -4.20 */
export function formatSignedNumber(value: number | null | undefined, decimals = 2): string {
  if (!isFiniteNumber(value)) return "—";
  const formatted = Math.abs(value).toLocaleString("en-IN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  if (value > 0) return `+${formatted}`;
  if (value < 0) return `-${formatted}`;
  return formatted;
}

/** Format a percentage with optional sign, e.g. +1.42% */
export function formatPct(value: number | null | undefined, decimals = 2, signed = true): string {
  if (!isFiniteNumber(value)) return "—";
  const prefix = signed && value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(decimals)}%`;
}

/** Abbreviate share volumes using Indian numbering (K, L, Cr). */
export function formatIndianCompact(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return "—";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs >= 1e7) return `${sign}${(abs / 1e7).toFixed(2)} Cr`;
  if (abs >= 1e5) return `${sign}${(abs / 1e5).toFixed(2)} L`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)} K`;
  return `${sign}${Math.round(abs).toLocaleString("en-IN")}`;
}

/** Format turnover already expressed in INR Crores. */
export function formatCrores(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return "—";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(2)} L Cr`;
  return `${sign}₹${abs.toLocaleString("en-IN", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} Cr`;
}

/** Format UTC epoch milliseconds into HH:MM:SS IST. */
export function formatIstTime(epochMs: number | null | undefined): string {
  if (!isFiniteNumber(epochMs)) return "—";
  return `${istTimeFormatter.format(new Date(epochMs))} IST`;
}

/** Format UTC epoch milliseconds into DD Mon, HH:MM:SS IST. */
export function formatIstDateTime(epochMs: number | null | undefined): string {
  if (!isFiniteNumber(epochMs)) return "—";
  return `${istDateTimeFormatter.format(new Date(epochMs))} IST`;
}

/** Extract short HH:MM:SS from an ISO-8601 IST string if present. */
export function formatIsoIstTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const match = iso.match(/T(\d{2}:\d{2}:\d{2})/);
  if (match && match[1]) return `${match[1]} IST`;
  return iso;
}

/** Format remaining countdown seconds as HH:MM:SS or Xd HH:MM:SS. */
export function formatCountdown(totalSec: number | null | undefined): string {
  if (!isFiniteNumber(totalSec) || totalSec <= 0) return "00:00:00";
  const sec = Math.floor(totalSec);
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return days > 0 ? `${days}d ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}

export function formatRatio(value: number | null | undefined, suffix = "x"): string {
  if (!isFiniteNumber(value)) return "—";
  return `${value.toFixed(2)}${suffix}`;
}

export function sourceShortLabel(source: DataSource, delayMinutes = 0): string {
  if (source === "NSE_LIVE") return delayMinutes > 0 ? `NSE (${delayMinutes}m del)` : "NSE LIVE";
  if (source === "BSE_LIVE") return delayMinutes > 0 ? `BSE (${delayMinutes}m del)` : "BSE LIVE";
  if (source === "YAHOO_FALLBACK") {
    return delayMinutes > 0 ? `YAHOO · ${delayMinutes}m DELAYED` : "YAHOO FALLBACK";
  }
  if (source === "HISTORICAL_REPLAY") return "REPLAY";
  return "SIMULATION";
}

export function biasDisplayLabel(label: BiasLabel): string {
  switch (label) {
    case "STRONG_BULLISH":
      return "Strong Bullish";
    case "BULLISH":
      return "Bullish";
    case "NEUTRAL":
      return "Neutral";
    case "BEARISH":
      return "Bearish";
    case "STRONG_BEARISH":
      return "Strong Bearish";
  }
}

export function biasColorClass(score: number): string {
  if (score >= 45) return "text-emerald-400";
  if (score >= 15) return "text-emerald-300";
  if (score <= -45) return "text-rose-400";
  if (score <= -15) return "text-rose-300";
  return "text-slate-300";
}

export function setupDisplayLabel(setup: SetupType | null | undefined): string {
  if (!setup) return "—";
  return setup
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .replace(/\bVwap\b/, "VWAP")
    .replace(/\bOrb\b/, "ORB")
    .replace(/\bEma\b/, "EMA")
    .replace(/\bRsi\b/, "RSI")
    .replace(/\bBb\b/, "BB")
    .replace(/\bCpr\b/, "CPR");
}

export function deltaColorClass(value: number | null | undefined): string {
  if (!isFiniteNumber(value) || value === 0) return "text-slate-300";
  return value > 0 ? "text-emerald-400" : "text-rose-400";
}
