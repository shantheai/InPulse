import type { Exchange, Quote } from "../types/contracts";
import type { AIPredictionReport, PredictedAction } from "./aiEngine";
import { csvEscape } from "./localEngine/store";

const STORAGE_KEY = "inpulse_ai_prediction_journal_v1";

export type PredictionOutcome =
  | "PENDING"
  | "TARGET_HIT"
  | "STOPPED_OUT"
  | "EXPIRED_RIGHT"
  | "EXPIRED_WRONG";

export interface SavedPredictionRecord {
  id: string;
  symbol: string;
  exchange: Exchange;
  horizonLabel: "5m" | "15m" | "30m" | "1h";
  action: PredictedAction;
  pBull: number;
  pBear: number;
  pSide: number;
  entryPrice: number;
  targetPrice: number;
  stopPrice: number;
  createdAtMs: number;
  expiresAtMs: number;
  resolvedAtMs: number | null;
  resolvedPrice: number | null;
  outcome: PredictionOutcome;
  pnlPct: number | null;
}

export interface TrackerSummary {
  total: number;
  pending: number;
  resolved: number;
  wins: number;
  losses: number;
  directionalAccuracyPct: number | null;
  buyPrecisionPct: number | null;
  sellPrecisionPct: number | null;
  avgBrierScore: number | null;
}

function loadRecords(): SavedPredictionRecord[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SavedPredictionRecord[]) : [];
  } catch {
    return [];
  }
}

function saveRecords(records: SavedPredictionRecord[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(records.slice(0, 250)));
  } catch {
    // Ignore storage quota errors
  }
}

export function getSavedPredictions(): SavedPredictionRecord[] {
  return loadRecords();
}

export function logAIPrediction(
  report: AIPredictionReport,
  exchange: Exchange,
  horizonLabel: "5m" | "15m" | "30m" | "1h" = "15m",
): SavedPredictionRecord {
  const hz = report.horizons.find((h) => h.horizonLabel === horizonLabel) ?? report.horizons[1]!;
  const nowMs = Date.now();
  const durMs =
    horizonLabel === "5m"
      ? 5 * 60_000
      : horizonLabel === "30m"
        ? 30 * 60_000
        : horizonLabel === "1h"
          ? 60 * 60_000
          : 15 * 60_000;
  const rec: SavedPredictionRecord = {
    id: `pred-${report.symbol}-${nowMs}`,
    symbol: report.symbol,
    exchange,
    horizonLabel,
    action: hz.action,
    pBull: hz.pBull,
    pBear: hz.pBear,
    pSide: hz.pSide,
    entryPrice: report.entryRef,
    targetPrice: hz.targetPrice,
    stopPrice: hz.stopPrice,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + durMs,
    resolvedAtMs: null,
    resolvedPrice: null,
    outcome: "PENDING",
    pnlPct: null,
  };
  const all = [rec, ...loadRecords()];
  saveRecords(all);
  return rec;
}

export function resolvePendingPredictions(quotes: Quote[]): SavedPredictionRecord[] {
  const bySym = new Map<string, Quote>();
  for (const q of quotes) bySym.set(`${q.exchange}:${q.symbol}`, q);
  const nowMs = Date.now();
  const all = loadRecords();
  let changed = false;

  for (const r of all) {
    if (r.outcome !== "PENDING") continue;
    const q = bySym.get(`${r.exchange}:${r.symbol}`) ?? bySym.get(`NSE:${r.symbol}`);
    if (!q) continue;
    const ltp = q.ltp;

    if (r.action === "BUY") {
      if (ltp >= r.targetPrice) {
        r.outcome = "TARGET_HIT";
        r.resolvedPrice = ltp;
        r.resolvedAtMs = nowMs;
        r.pnlPct = Math.round(((ltp - r.entryPrice) / r.entryPrice) * 10000) / 100;
        changed = true;
      } else if (ltp <= r.stopPrice) {
        r.outcome = "STOPPED_OUT";
        r.resolvedPrice = ltp;
        r.resolvedAtMs = nowMs;
        r.pnlPct = Math.round(((ltp - r.entryPrice) / r.entryPrice) * 10000) / 100;
        changed = true;
      } else if (nowMs >= r.expiresAtMs) {
        r.outcome = ltp >= r.entryPrice ? "EXPIRED_RIGHT" : "EXPIRED_WRONG";
        r.resolvedPrice = ltp;
        r.resolvedAtMs = nowMs;
        r.pnlPct = Math.round(((ltp - r.entryPrice) / r.entryPrice) * 10000) / 100;
        changed = true;
      }
    } else if (r.action === "SELL") {
      if (ltp <= r.targetPrice) {
        r.outcome = "TARGET_HIT";
        r.resolvedPrice = ltp;
        r.resolvedAtMs = nowMs;
        r.pnlPct = Math.round(((r.entryPrice - ltp) / r.entryPrice) * 10000) / 100;
        changed = true;
      } else if (ltp >= r.stopPrice) {
        r.outcome = "STOPPED_OUT";
        r.resolvedPrice = ltp;
        r.resolvedAtMs = nowMs;
        r.pnlPct = Math.round(((r.entryPrice - ltp) / r.entryPrice) * 10000) / 100;
        changed = true;
      } else if (nowMs >= r.expiresAtMs) {
        r.outcome = ltp <= r.entryPrice ? "EXPIRED_RIGHT" : "EXPIRED_WRONG";
        r.resolvedPrice = ltp;
        r.resolvedAtMs = nowMs;
        r.pnlPct = Math.round(((r.entryPrice - ltp) / r.entryPrice) * 10000) / 100;
        changed = true;
      }
    } else if (nowMs >= r.expiresAtMs) {
      const movePct = Math.abs((ltp - r.entryPrice) / r.entryPrice) * 100;
      r.outcome = movePct < 0.35 ? "EXPIRED_RIGHT" : "EXPIRED_WRONG";
      r.resolvedPrice = ltp;
      r.resolvedAtMs = nowMs;
      r.pnlPct = Math.round(((ltp - r.entryPrice) / r.entryPrice) * 10000) / 100;
      changed = true;
    }
  }

  if (changed) saveRecords(all);
  return all;
}

export function summarizeTracker(records: SavedPredictionRecord[]): TrackerSummary {
  const resolved = records.filter((r) => r.outcome !== "PENDING");
  const wins = resolved.filter((r) => r.outcome === "TARGET_HIT" || r.outcome === "EXPIRED_RIGHT");
  const losses = resolved.filter((r) => r.outcome === "STOPPED_OUT" || r.outcome === "EXPIRED_WRONG");

  const buys = resolved.filter((r) => r.action === "BUY");
  const buyWins = buys.filter((r) => r.outcome === "TARGET_HIT" || r.outcome === "EXPIRED_RIGHT");
  const sells = resolved.filter((r) => r.action === "SELL");
  const sellWins = sells.filter((r) => r.outcome === "TARGET_HIT" || r.outcome === "EXPIRED_RIGHT");

  let brierSum = 0;
  for (const r of resolved) {
    const pB = r.pBull / 100;
    const pS = r.pBear / 100;
    const pN = r.pSide / 100;
    const signedMovePct =
      r.entryPrice > 0 && r.resolvedPrice !== null
        ? ((r.resolvedPrice - r.entryPrice) / r.entryPrice) * 100
        : 0;
    const yB = signedMovePct > 0.15 ? 1 : 0;
    const yS = signedMovePct < -0.15 ? 1 : 0;
    const yN = yB === 0 && yS === 0 ? 1 : 0;
    brierSum += (pB - yB) ** 2 + (pS - yS) ** 2 + (pN - yN) ** 2;
  }

  return {
    total: records.length,
    pending: records.length - resolved.length,
    resolved: resolved.length,
    wins: wins.length,
    losses: losses.length,
    directionalAccuracyPct: resolved.length > 0 ? Math.round((wins.length / resolved.length) * 1000) / 10 : null,
    buyPrecisionPct: buys.length > 0 ? Math.round((buyWins.length / buys.length) * 1000) / 10 : null,
    sellPrecisionPct: sells.length > 0 ? Math.round((sellWins.length / sells.length) * 1000) / 10 : null,
    avgBrierScore: resolved.length > 0 ? Math.round((brierSum / resolved.length) * 1000) / 1000 : null,
  };
}

export function buildPredictionJournalCsvUrl(records: SavedPredictionRecord[]): string {
  const header = [
    "id",
    "symbol",
    "exchange",
    "horizon",
    "action",
    "p_bull",
    "p_bear",
    "p_side",
    "entry",
    "target",
    "stop",
    "outcome",
    "resolved_price",
    "pnl_pct",
    "created_at",
  ].join(",");
  const rows = records.map((r) =>
    [
      r.id,
      r.symbol,
      r.exchange,
      r.horizonLabel,
      r.action,
      r.pBull,
      r.pBear,
      r.pSide,
      r.entryPrice,
      r.targetPrice,
      r.stopPrice,
      r.outcome,
      r.resolvedPrice ?? "",
      r.pnlPct ?? "",
      new Date(r.createdAtMs).toISOString(),
    ]
      .map(csvEscape)
      .join(","),
  );
  return `data:text/csv;charset=utf-8,${encodeURIComponent([header, ...rows].join("\n"))}`;
}

export function clearPredictionJournal(): void {
  saveRecords([]);
}
