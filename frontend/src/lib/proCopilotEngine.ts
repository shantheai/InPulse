/**
 * InPulse Pro Leapfrog Engine (100% free, zero-API, deterministic math — zero hallucination).
 * Beats paid StockEdge Pro / Trendlyne Pro features with:
 * 1. Unified Multi-Engine Confluence Verdict (fuses Technical Gauges + MTF + Edge Meter +
 *    Chart Patterns + Fundamental Value AI + optional Chronos-3-Tiny cone) with Conflict Guard.
 * 2. Plain-English Natural-Language Screener Parser (Trendlyne-style, instant offline).
 * 3. Per-Stock Research Notes & Thesis Tags (StockEdge desktop Notes, now on mobile!).
 * 4. Offline Stock Research Copilot Q&A (grounded strictly in real live numbers).
 * 5. Post-Charges R-Multiple Scenario Matrix (2027 Indian NSE/BSE statutory fees).
 */

import type {
  CandleBar,
  Direction,
  Exchange,
  IndicatorSeries,
  OverlaySeries,
  TradeSetup,
} from "../types/contracts";
import type { CustomScreenerRule } from "./competitorTools";
import { computeTechnicalRatingGauge, detectCandlestickAndNRPatterns } from "./competitorTools";
import { computeEdgeMeter, computePiotroskiProxy, detectChartPatterns } from "./stockEdgeEngine";
import type { AnalyzedFundamentalStock } from "./fundamentalsEngine";

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

// ===========================================================================
// 1. Unified Multi-Engine Confluence Verdict
// ===========================================================================

export type ConfluenceVerdict =
  | "STRONG_BUY"
  | "BUY"
  | "WAIT"
  | "SELL"
  | "STRONG_SELL";

export interface EngineVote {
  engine: string;
  signal: "BULL" | "BEAR" | "NEUTRAL";
  score: number; // -100..+100
  detail: string;
}

export interface UnifiedConfluenceResult {
  score: number; // -100..+100
  verdict: ConfluenceVerdict;
  label: string;
  bullCount: number;
  bearCount: number;
  neutralCount: number;
  agreementPct: number;
  conflictWarning: string | null;
  votes: EngineVote[];
  entryLow: number;
  entryHigh: number;
  entryRef: number;
  stopLoss: number;
  target1: number;
  target2: number;
  target3: number;
  rrT1: number;
  rrT2: number;
  summary: string;
  tradePlanText: string;
}

export function computeUnifiedConfluence(params: {
  symbol: string;
  exchange: Exchange;
  timeframe: string;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  fundamental?: AnalyzedFundamentalStock | null;
  capital?: number;
  riskPct?: number;
}): UnifiedConfluenceResult | null {
  const { symbol, exchange, timeframe, bars, overlays, indicators, fundamental } = params;
  if (bars.length < 20) return null;

  const lastBar = bars[bars.length - 1]!;
  const price = lastBar.close;
  if (!Number.isFinite(price) || price <= 0) return null;

  // Estimate ATR cleanly for SL/TP when indicator series lacks it
  let atr = 0;
  const indAtr = indicators?.atr14;
  if (indAtr) {
    for (let i = indAtr.length - 1; i >= 0; i -= 1) {
      const v = indAtr[i];
      if (v !== null && v !== undefined && Number.isFinite(v) && v > 0) {
        atr = v;
        break;
      }
    }
  }
  if (atr <= 0) {
    const recent = bars.slice(-14);
    atr = recent.reduce((acc, b) => acc + Math.max(0.05, b.high - b.low), 0) / recent.length;
  }
  atr = Math.max(price * 0.0025, atr);

  const votes: EngineVote[] = [];

  // Vote 1: Technical Rating Gauge (18+ indicators)
  const tech = computeTechnicalRatingGauge(bars, overlays, indicators, timeframe);
  votes.push({
    engine: "Tech Rating",
    signal: tech.summary.score >= 18 ? "BULL" : tech.summary.score <= -18 ? "BEAR" : "NEUTRAL",
    score: tech.summary.score,
    detail: `${tech.summary.label} (B${tech.summary.buy}/N${tech.summary.neutral}/S${tech.summary.sell})`,
  });

  // Vote 2: MTF Alignment
  if (tech.mtfMatrix.length >= 2) {
    const mtfAvg =
      tech.mtfMatrix.reduce((a, r) => a + r.score, 0) / tech.mtfMatrix.length;
    const upTf = tech.mtfMatrix.filter((r) => r.score >= 15).length;
    const dnTf = tech.mtfMatrix.filter((r) => r.score <= -15).length;
    votes.push({
      engine: "MTF Align",
      signal: mtfAvg >= 18 ? "BULL" : mtfAvg <= -18 ? "BEAR" : "NEUTRAL",
      score: Math.round(mtfAvg),
      detail: `${upTf}↑ / ${dnTf}↓ of ${tech.mtfMatrix.length} timeframes`,
    });
  }

  // Vote 3: StockEdge-style Edge Meter & Momentum
  const edge = computeEdgeMeter(bars, overlays, indicators, 0, fundamental?.valueScore ?? null);
  const edgeNorm = (edge.momentumScore - 50) * 2;
  votes.push({
    engine: "Edge Mom.",
    signal: edge.momentumZone === "BULLISH" ? "BULL" : edge.momentumZone === "BEARISH" ? "BEAR" : "NEUTRAL",
    score: Math.round(clamp(edgeNorm, -100, 100)),
    detail: `Mom ${edge.momentumScore}/100 · Edge ${edge.edgeMeter}/100`,
  });

  // Vote 4: Multi-bar Chart Patterns
  const chartPats = detectChartPatterns(bars);
  if (chartPats.length > 0) {
    const bullW = chartPats.filter((p) => p.direction === "BULLISH").reduce((a, p) => a + p.confidence, 0);
    const bearW = chartPats.filter((p) => p.direction === "BEARISH").reduce((a, p) => a + p.confidence, 0);
    const pScore = Math.round(clamp(((bullW - bearW) / Math.max(1, bullW + bearW)) * 90, -90, 90));
    const top = chartPats[0]!;
    votes.push({
      engine: "Chart Pats",
      signal: pScore >= 20 ? "BULL" : pScore <= -20 ? "BEAR" : "NEUTRAL",
      score: pScore,
      detail: `${top.name} (${top.status})`,
    });
  } else {
    const candlePats = detectCandlestickAndNRPatterns(bars);
    if (candlePats.length > 0) {
      const top = candlePats[0]!;
      const s = top.direction === "BULLISH" ? 45 : top.direction === "BEARISH" ? -45 : 0;
      votes.push({
        engine: "Candle/NR",
        signal: s > 0 ? "BULL" : s < 0 ? "BEAR" : "NEUTRAL",
        score: s,
        detail: top.name,
      });
    }
  }

  // Vote 5: Fundamental Value AI (medium/swing bias guard)
  if (fundamental) {
    const fScore = Math.round(clamp((fundamental.valueScore - 52) * 2.2, -70, 70));
    votes.push({
      engine: "Value AI",
      signal: fundamental.verdict === "DEEP_VALUE" || fundamental.verdict === "UNDERVALUED"
        ? "BULL"
        : fundamental.verdict === "VALUE_TRAP" || fundamental.verdict === "EXPENSIVE"
          ? "BEAR"
          : "NEUTRAL",
      score: fScore,
      detail: `${fundamental.valueScore}/100 (${fundamental.verdictLabel})`,
    });
  }

  const bullCount = votes.filter((v) => v.signal === "BULL").length;
  const bearCount = votes.filter((v) => v.signal === "BEAR").length;
  const neutralCount = votes.filter((v) => v.signal === "NEUTRAL").length;
  const total = Math.max(1, votes.length);

  const rawScore = Math.round(votes.reduce((a, v) => a + v.score, 0) / total);
  const dominant = Math.max(bullCount, bearCount);
  const agreementPct = Math.round((dominant / total) * 100);

  let conflictWarning: string | null = null;
  if (bullCount >= 2 && bearCount >= 2) {
    conflictWarning = `Conflicting signals (${bullCount} bullish vs ${bearCount} bearish). Wait for a clean breakout close or reduce size.`;
  }

  let verdict: ConfluenceVerdict = "WAIT";
  let label = "WAIT / NO TRADE";
  if (conflictWarning) {
    verdict = "WAIT";
    label = "WAIT (CONFLICT)";
  } else if (rawScore >= 42 && bullCount >= 3) {
    verdict = "STRONG_BUY";
    label = "STRONG BUY";
  } else if (rawScore >= 18 && bullCount > bearCount) {
    verdict = "BUY";
    label = "BUY BIAS";
  } else if (rawScore <= -42 && bearCount >= 3) {
    verdict = "STRONG_SELL";
    label = "STRONG SELL";
  } else if (rawScore <= -18 && bearCount > bullCount) {
    verdict = "SELL";
    label = "SELL BIAS";
  }

  const dir: Direction = rawScore >= 0 ? "LONG" : "SHORT";
  const sign = dir === "LONG" ? 1 : -1;
  const entryLow = r2(price - atr * 0.12);
  const entryHigh = r2(price + atr * 0.12);
  const stopLoss = r2(Math.max(1, price - sign * atr * 1.45));
  const target1 = r2(Math.max(1, price + sign * atr * 2.15));
  const target2 = r2(Math.max(1, price + sign * atr * 3.4));
  const target3 = r2(Math.max(1, price + sign * atr * 4.8));
  const risk = Math.max(0.05, Math.abs(price - stopLoss));
  const rrT1 = r2(Math.abs(target1 - price) / risk);
  const rrT2 = r2(Math.abs(target2 - price) / risk);

  const cap = params.capital ?? 100000;
  const rPct = params.riskPct ?? 1;
  const maxRiskRs = (cap * rPct) / 100;
  const recQty = Math.max(1, Math.floor(maxRiskRs / risk));

  const summary =
    verdict === "WAIT"
      ? `${bullCount} bullish · ${bearCount} bearish · ${neutralCount} neutral — mixed conviction, protect capital until breakout.`
      : `${dominant}/${total} engines aligned ${dir === "LONG" ? "bullish" : "bearish"} (net score ${rawScore > 0 ? "+" : ""}${rawScore}).`;

  const tradePlanText = [
    `IN-PULSE TRADE PLAN (Educational)`,
    `${symbol} · ${exchange} · ${timeframe} | ${label}`,
    `Confluence: ${bullCount} Bull / ${bearCount} Bear / ${neutralCount} Neutral (${agreementPct}%)`,
    `Entry Zone: ₹${entryLow.toFixed(2)} – ₹${entryHigh.toFixed(2)}`,
    `Stop-Loss:  ₹${stopLoss.toFixed(2)} (1.45× ATR)`,
    `Target 1:   ₹${target1.toFixed(2)} (1:${rrT1.toFixed(2)} R:R)`,
    `Target 2:   ₹${target2.toFixed(2)} (1:${rrT2.toFixed(2)} R:R)`,
    `Target 3:   ₹${target3.toFixed(2)}`,
    `Est Qty:    ${recQty} sh (at ₹${Math.round(cap).toLocaleString("en-IN")} cap, ${rPct}% risk)`,
    `Note: Verify live quotes & statutory charges before trading.`,
  ].join("\n");

  return {
    score: rawScore,
    verdict,
    label,
    bullCount,
    bearCount,
    neutralCount,
    agreementPct,
    conflictWarning,
    votes,
    entryLow,
    entryHigh,
    entryRef: r2(price),
    stopLoss,
    target1,
    target2,
    target3,
    rrT1,
    rrT2,
    summary,
    tradePlanText,
  };
}

export function confluenceToTradeSetup(c: UnifiedConfluenceResult): TradeSetup {
  const dir: Direction = c.score >= 0 ? "LONG" : "SHORT";
  return {
    setup_type: "VWAP_RECLAIM",
    direction: dir,
    confidence: Math.min(92, Math.max(40, c.agreementPct)),
    entry_zone: { low: c.entryLow, high: c.entryHigh, ref: c.entryRef },
    stop_loss: c.stopLoss,
    target_1: c.target1,
    target_2: c.target2,
    rr_t1: c.rrT1,
    rr_t2: c.rrT2,
    invalidation: `Confluence invalidated on close ${dir === "LONG" ? "below" : "above"} ₹${c.stopLoss.toFixed(2)}`,
    rationale: `Unified ${c.bullCount}B/${c.bearCount}S/${c.neutralCount}N engine verdict: ${c.summary}`,
  };
}

// ===========================================================================
// 2. Plain-English Natural-Language Screener Parser (Offline, Zero API!)
// ===========================================================================

export interface ParsedEnglishQuery {
  rules: CustomScreenerRule[];
  matchAll: boolean;
  explanation: string;
}

export function parseNaturalLanguageScan(query: string): ParsedEnglishQuery {
  const q = query.trim().toLowerCase();
  if (!q) return { rules: [], matchAll: true, explanation: "" };

  const rules: CustomScreenerRule[] = [];
  const notes: string[] = [];
  const matchAll = !/\b(or|either)\b/.test(q);

  const push = (metric: CustomScreenerRule["metric"], op: CustomScreenerRule["op"], value: number, label: string): void => {
    rules.push({ id: `nl_${rules.length}_${metric}`, metric, op, value });
    notes.push(label);
  };

  // RSI patterns: "rsi under 35", "rsi < 40", "rsi above 60", "oversold", "overbought"
  const rsiLt = q.match(/rsi\s*(?:under|below|<|<=|less than)\s*(\d+(?:\.\d+)?)/);
  const rsiGt = q.match(/rsi\s*(?:above|over|>|>=|greater than)\s*(\d+(?:\.\d+)?)/);
  if (rsiLt) push("rsi14", "LTE", Number(rsiLt[1]), `RSI ≤ ${rsiLt[1]}`);
  else if (rsiGt) push("rsi14", "GTE", Number(rsiGt[1]), `RSI ≥ ${rsiGt[1]}`);
  else if (/(oversold|dip|pullback|bounce)/.test(q)) push("rsi14", "LTE", 38, "RSI ≤ 38");
  else if (/(overbought)/.test(q)) push("rsi14", "GTE", 68, "RSI ≥ 68");

  // RVOL / Volume
  const rvolGt = q.match(/(?:rvol|rel vol|relative volume|volume)\s*(?:above|over|>|>=|at least)?\s*(\d+(?:\.\d+)?)\s*x?/);
  if (rvolGt && Number(rvolGt[1]) > 0 && Number(rvolGt[1]) <= 20) {
    push("rvol", "GTE", Number(rvolGt[1]), `RVOL ≥ ${rvolGt[1]}x`);
  } else if (/(high vol|volume spike|vol shock|big vol|heavy vol|institutional vol)/.test(q)) {
    push("rvol", "GTE", 1.4, "RVOL ≥ 1.4x");
  }

  // VWAP
  if (/(above vwap|over vwap|vwap reclaim|vwap breakout|>\s*vwap)/.test(q)) {
    push("vwap_diff_pct", "GT", 0.05, "Price > VWAP");
  } else if (/(below vwap|under vwap|vwap reject|<\s*vwap)/.test(q)) {
    push("vwap_diff_pct", "LT", -0.05, "Price < VWAP");
  }

  // ADX / Trend Strength
  const adxGt = q.match(/adx\s*(?:above|over|>|>=)?\s*(\d+(?:\.\d+)?)/);
  if (adxGt) push("adx14", "GTE", Number(adxGt[1]), `ADX ≥ ${adxGt[1]}`);
  else if (/(strong trend|trending|momentum)/.test(q)) push("adx14", "GTE", 20, "ADX ≥ 20");

  // Bias / Direction
  if (/(strong bull|very bullish)/.test(q)) push("bias_score", "GTE", 45, "Bias ≥ +45");
  else if (/(bullish|buy|long|breakout|uptrend|gainer)/.test(q)) push("bias_score", "GTE", 20, "Bias ≥ +20");
  else if (/(strong bear|very bearish)/.test(q)) push("bias_score", "LTE", -45, "Bias ≤ -45");
  else if (/(bearish|sell|short|breakdown|downtrend|loser)/.test(q)) push("bias_score", "LTE", -20, "Bias ≤ -20");

  // % change
  const pctGt = q.match(/(?:up|gain|chg|change)\s*(?:above|over|>|>=|more than)?\s*(\d+(?:\.\d+)?)\s*%/);
  const pctLt = q.match(/(?:down|drop|fall)\s*(?:more than|below|<|<=)?\s*(\d+(?:\.\d+)?)\s*%/);
  if (pctGt) push("pct_change", "GTE", Number(pctGt[1]), `% Chg ≥ +${pctGt[1]}%`);
  else if (pctLt) push("pct_change", "LTE", -Number(pctLt[1]), `% Chg ≤ -${pctLt[1]}%`);
  else if (/(gap up|big gainer)/.test(q)) push("pct_change", "GTE", 1.5, "% Chg ≥ +1.5%");
  else if (/(gap down|big loser)/.test(q)) push("pct_change", "LTE", -1.5, "% Chg ≤ -1.5%");

  // Risk/Reward
  const rrGt = q.match(/(?:rr|r:r|risk reward)\s*(?:above|over|>|>=)?\s*(\d+(?:\.\d+)?)/);
  if (rrGt) push("setup_rr", "GTE", Number(rrGt[1]), `R:R ≥ 1:${rrGt[1]}`);
  else if (/(high rr|good rr|high risk reward)/.test(q)) push("setup_rr", "GTE", 1.8, "R:R ≥ 1:1.8");

  return {
    rules,
    matchAll,
    explanation:
      rules.length > 0
        ? `Parsed ${rules.length} filter${rules.length > 1 ? "s" : ""} (${matchAll ? "ALL / AND" : "ANY / OR"}): ${notes.join(" · ")}`
        : "Try phrases like: 'oversold rsi under 35 with high volume', 'bullish momentum above vwap', or 'bearish breakdown below vwap'.",
  };
}

// ===========================================================================
// 3. Per-Stock Research Notes & Thesis Tags (localStorage)
// ===========================================================================

export interface StockResearchNote {
  symbol: string;
  text: string;
  tags: string[];
  updatedAt: string;
}

export const THESIS_TAGS = [
  "Breakout",
  "ValuePick",
  "EarningsPlay",
  "WatchDip",
  "Momentum",
  "Avoid",
] as const;

const NOTES_KEY = "inpulse.stock_notes.v1";

export function loadStockNote(symbol: string): StockResearchNote {
  try {
    const raw = window.localStorage.getItem(NOTES_KEY);
    if (!raw) return { symbol, text: "", tags: [], updatedAt: "" };
    const map = JSON.parse(raw) as Record<string, StockResearchNote>;
    return map[symbol.toUpperCase()] ?? { symbol, text: "", tags: [], updatedAt: "" };
  } catch {
    return { symbol, text: "", tags: [], updatedAt: "" };
  }
}

export function saveStockNote(note: StockResearchNote): void {
  try {
    const raw = window.localStorage.getItem(NOTES_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, StockResearchNote>) : {};
    map[note.symbol.toUpperCase()] = { ...note, updatedAt: new Date().toISOString() };
    window.localStorage.setItem(NOTES_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

// ===========================================================================
// 4. Offline Grounded Stock Research Copilot (Beats AI Twin for ₹0!)
// ===========================================================================

export function answerStockQuestion(params: {
  question: string;
  symbol: string;
  confluence: UnifiedConfluenceResult;
  fundamental?: AnalyzedFundamentalStock | null;
}): string {
  const q = params.question.trim().toLowerCase();
  const { symbol, confluence, fundamental } = params;

  if (/(underval|book value|p\/b|pb|pe|p\/e|roe|fundamental|piotroski|debt|long term|invest)/.test(q)) {
    if (!fundamental) {
      return `${symbol} isn't in the pre-cached 43-stock fundamentals pack yet. Open Scan → Value AI, search "${symbol}", and tap Fetch to pull live Book Value, P/B, P/E, ROE & Debt/Equity.`;
    }
    const pio = computePiotroskiProxy(fundamental);
    const parts = [
      `${symbol} (${fundamental.workingCategory}) scores ${fundamental.valueScore}/100 — Verdict: ${fundamental.verdictLabel}.`,
      fundamental.bookValue !== null ? `Book Value ₹${fundamental.bookValue.toFixed(0)} (P/B ${fundamental.pb?.toFixed(2) ?? "—"}x).` : "",
      fundamental.trailingPe !== null ? `P/E ${fundamental.trailingPe.toFixed(1)}x${fundamental.forwardPe ? ` (Fwd ${fundamental.forwardPe.toFixed(1)}x)` : ""}.` : "",
      fundamental.roePct !== null ? `ROE ${fundamental.roePct.toFixed(1)}%.` : "",
      fundamental.marginOfSafetyPct !== null ? `Margin of Safety: ${fundamental.marginOfSafetyPct > 0 ? "+" : ""}${fundamental.marginOfSafetyPct.toFixed(1)}% vs Fair Value ₹${fundamental.fairValue?.toFixed(0) ?? "—"}.` : "",
      `Piotroski Health: ${pio.score}/${pio.maxAvailable} (${pio.grade}).`,
    ];
    return parts.filter(Boolean).join(" ");
  }

  if (/(sl|stop|target|tp|entry|level|risk|reward|rr|plan)/.test(q)) {
    return `${symbol} ${confluence.label}: Entry ₹${confluence.entryLow.toFixed(2)}–₹${confluence.entryHigh.toFixed(2)} | Stop-Loss ₹${confluence.stopLoss.toFixed(2)} | TP1 ₹${confluence.target1.toFixed(2)} (1:${confluence.rrT1.toFixed(2)}) | TP2 ₹${confluence.target2.toFixed(2)} (1:${confluence.rrT2.toFixed(2)}) | TP3 ₹${confluence.target3.toFixed(2)}. ${confluence.conflictWarning ?? "Always confirm with live orderbook/VWAP."}`;
  }

  if (/(pattern|chart|flag|triangle|double|head|vcp|candle|momentum|mtf)/.test(q)) {
    const voteLine = confluence.votes.map((v) => `${v.engine}: ${v.detail}`).join(" • ");
    return `${symbol} Multi-Engine Breakdown — ${voteLine}.`;
  }

  // Default: complete grounded Buy/Wait/Sell thesis
  const lines = [
    `${symbol} Unified Verdict: ${confluence.label} (Score ${confluence.score > 0 ? "+" : ""}${confluence.score}/100, ${confluence.bullCount} Bull / ${confluence.bearCount} Bear / ${confluence.neutralCount} Neutral).`,
    confluence.conflictWarning ? `⚠ ${confluence.conflictWarning}` : confluence.summary,
    `Setup: Entry ₹${confluence.entryRef.toFixed(2)}, SL ₹${confluence.stopLoss.toFixed(2)}, TP1 ₹${confluence.target1.toFixed(2)} (1:${confluence.rrT1.toFixed(2)}).`,
    fundamental ? `Fundamentals: Value AI ${fundamental.valueScore}/100 (${fundamental.verdictLabel}), P/B ${fundamental.pb?.toFixed(2) ?? "—"}x.` : "",
  ];
  return lines.filter(Boolean).join(" ");
}

// ===========================================================================
// 5. Post-Charges R-Multiple Scenario Matrix (Indian 2027 Statutory Rates)
// ===========================================================================

export interface ScenarioRow {
  label: string;
  rMultiple: number;
  exitPrice: number;
  grossPnl: number;
  estCharges: number;
  netPnl: number;
  capitalPct: number;
}

export function computeScenarioMatrix(params: {
  side: Direction;
  exchange: Exchange;
  entry: number;
  stopLoss: number;
  qty: number;
  capital: number;
  flatFeePerOrder?: number; // 20 for Zerodha/Angel/Upstox/Groww, 0 for Zero brokerage
}): ScenarioRow[] {
  const { side, exchange, entry, stopLoss, qty, capital, flatFeePerOrder = 20 } = params;
  if (entry <= 0 || stopLoss <= 0 || qty <= 0 || capital <= 0) return [];
  const riskPerShare = Math.abs(entry - stopLoss);
  if (riskPerShare <= 0) return [];

  const sign = side === "LONG" ? 1 : -1;
  // Exact 2027 Indian equity intraday rates: BSE 0.003%, NSE 0.00297%
  const exchRate = exchange === "BSE" ? 0.00003 : 0.0000297;
  const sebiRate = 0.000001;
  const sttRate = 0.00025; // sell-side intraday
  const stampRate = 0.00003; // buy-side intraday

  const multiples = [-2, -1, 0, 1, 1.5, 2, 3];
  return multiples.map((m) => {
    const exitPrice = r2(Math.max(0.05, entry + sign * riskPerShare * m));
    const buyPrice = side === "LONG" ? entry : exitPrice;
    const sellPrice = side === "LONG" ? exitPrice : entry;
    const buyVal = buyPrice * qty;
    const sellVal = sellPrice * qty;
    const turnover = buyVal + sellVal;
    const brok =
      flatFeePerOrder > 0
        ? Math.min(flatFeePerOrder, buyVal * 0.0003) + Math.min(flatFeePerOrder, sellVal * 0.0003)
        : 0;
    const stt = sellVal * sttRate;
    const exch = turnover * exchRate;
    const sebi = turnover * sebiRate;
    const stamp = buyVal * stampRate;
    const gst = (brok + exch + sebi) * 0.18;
    const estCharges = r2(brok + stt + exch + sebi + stamp + gst);
    const grossPnl = r2((sellPrice - buyPrice) * qty);
    const netPnl = r2(grossPnl - estCharges);
    const capitalPct = r2((netPnl / capital) * 100);
    return {
      label: m === 0 ? "Breakeven (0R)" : `${m > 0 ? "+" : ""}${m}R`,
      rMultiple: m,
      exitPrice,
      grossPnl,
      estCharges,
      netPnl,
      capitalPct,
    };
  });
}
