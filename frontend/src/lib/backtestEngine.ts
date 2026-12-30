import type { CandleBar, Direction, Exchange, IndicatorSeries, OverlaySeries } from "../types/contracts";
import { calculateChargesLocal } from "./localEngine/charges";
import { computeAtr } from "./localEngine/indicators";

export type BacktestStrategyId =
  | "AI_ENSEMBLE"
  | "VWAP_EMA"
  | "ORB_BREAKOUT"
  | "SUPERTREND_RSI";

export interface BacktestTrade {
  id: number;
  side: Direction;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  grossPnl: number;
  charges: number;
  netPnl: number;
  outcome: "TARGET" | "STOP" | "TIME";
}

export interface BacktestResult {
  strategy: BacktestStrategyId;
  strategyName: string;
  symbol: string;
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number | null;
  expectancyInr: number;
  totalGrossPnl: number;
  totalCharges: number;
  totalNetPnl: number;
  returnPct: number;
  maxDrawdownInr: number;
  maxDrawdownPct: number;
  avgWinInr: number | null;
  avgLossInr: number | null;
  returnVolRatio: number | null;
  equityCurve: number[];
  trades: BacktestTrade[];
}

const STRATEGY_NAMES: Record<BacktestStrategyId, string> = {
  AI_ENSEMBLE: "Confluence Score + VWAP",
  VWAP_EMA: "VWAP + EMA 9/21 Trend",
  ORB_BREAKOUT: "Opening Range (ORB) Momentum",
  SUPERTREND_RSI: "Supertrend (10,3) + RSI",
};

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Zero-lookahead bar-by-bar intraday backtester.
 * - Conservative intra-bar rule: if both SL and TP sit inside the same bar, SL is assumed hit first.
 * - Applies exact Indian statutory charges (brokerage, STT, stamp, txn, SEBI, GST) per trade.
 */
export function runBacktest(params: {
  symbol: string;
  exchange: Exchange;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  strategy: BacktestStrategyId;
  capital?: number;
  riskPct?: number;
  rrTarget?: number;
}): BacktestResult | null {
  const { symbol, exchange, bars, overlays, indicators, strategy } = params;
  if (!overlays || !indicators || bars.length < 35) return null;

  const capital = params.capital && params.capital > 0 ? params.capital : 100000;
  const riskPct = params.riskPct && params.riskPct > 0 ? params.riskPct : 1;
  const rrTarget = params.rrTarget && params.rrTarget >= 1 ? params.rrTarget : 1.6;
  const atrArr = indicators.atr14.some((v) => v !== null) ? indicators.atr14 : computeAtr(bars, 14);
  const maxHoldBars = 18;

  const trades: BacktestTrade[] = [];
  const equityCurve: number[] = [capital];
  let equity = capital;
  let peakEquity = capital;
  let maxDd = 0;
  let maxDdPct = 0;
  let i = 25;

  while (i < bars.length - 4) {
    const b = bars[i]!;
    const prev = bars[i - 1]!;
    const e9 = overlays.ema9[i] ?? null;
    const e21 = overlays.ema21[i] ?? null;
    const e9p = overlays.ema9[i - 1] ?? null;
    const e21p = overlays.ema21[i - 1] ?? null;
    const vwap = overlays.vwap[i] ?? null;
    const st = overlays.supertrend_dir[i] ?? null;
    const stp = overlays.supertrend_dir[i - 1] ?? null;
    const rsi = indicators.rsi14[i] ?? null;
    const rvol = indicators.rvol[i] ?? 1;
    const adx = indicators.adx14[i] ?? 20;
    const atr = Math.max(b.close * 0.002, atrArr[i] ?? b.close * 0.004);

    let signalSide: Direction | null = null;
    if (strategy === "VWAP_EMA") {
      if (e9 !== null && e21 !== null && e9p !== null && e21p !== null && vwap !== null) {
        if (e9 > e21 && e9p <= e21p && b.close > vwap) signalSide = "LONG";
        else if (e9 < e21 && e9p >= e21p && b.close < vwap) signalSide = "SHORT";
      }
    } else if (strategy === "SUPERTREND_RSI") {
      if (st === 1 && stp === -1 && (rsi ?? 50) >= 48) signalSide = "LONG";
      else if (st === -1 && stp === 1 && (rsi ?? 50) <= 52) signalSide = "SHORT";
    } else if (strategy === "ORB_BREAKOUT") {
      const look = bars.slice(Math.max(0, i - 12), i);
      const hi = Math.max(...look.map((x) => x.high));
      const lo = Math.min(...look.map((x) => x.low));
      if (b.close > hi && rvol >= 1.05 && (vwap === null || b.close > vwap)) signalSide = "LONG";
      else if (b.close < lo && rvol >= 1.05 && (vwap === null || b.close < vwap)) signalSide = "SHORT";
    } else {
      // AI_ENSEMBLE / Confluence Score + VWAP
      let score = 0;
      if (e9 !== null && e21 !== null) score += e9 > e21 ? 1 : -1;
      if (vwap !== null) score += b.close > vwap ? 1 : -1;
      if (st !== null) score += st > 0 ? 1 : -1;
      if (rsi !== null) score += rsi >= 54 ? 1 : rsi <= 46 ? -1 : 0;
      if (adx >= 18) {
        if (score >= 3 && b.close > prev.close) signalSide = "LONG";
        else if (score <= -3 && b.close < prev.close) signalSide = "SHORT";
      }
    }

    if (!signalSide) {
      i += 1;
      continue;
    }

    const entry = b.close;
    const riskDist = Math.max(entry * 0.0025, 1.3 * atr);
    const sl = signalSide === "LONG" ? entry - riskDist : entry + riskDist;
    const tp = signalSide === "LONG" ? entry + riskDist * rrTarget : entry - riskDist * rrTarget;
    const maxRiskInr = equity * (riskPct / 100);
    const qty = Math.max(1, Math.min(Math.floor(maxRiskInr / riskDist) || 1, Math.floor((equity * 5) / entry) || 1));

    let exitPrice = bars[Math.min(bars.length - 1, i + maxHoldBars)]!.close;
    let exitIdx = Math.min(bars.length - 1, i + maxHoldBars);
    let outcome: BacktestTrade["outcome"] = "TIME";

    for (let j = i + 1; j <= Math.min(bars.length - 1, i + maxHoldBars); j += 1) {
      const fb = bars[j]!;
      if (signalSide === "LONG") {
        if (fb.low <= sl) {
          exitPrice = sl;
          exitIdx = j;
          outcome = "STOP";
          break;
        }
        if (fb.high >= tp) {
          exitPrice = tp;
          exitIdx = j;
          outcome = "TARGET";
          break;
        }
      } else {
        if (fb.high >= sl) {
          exitPrice = sl;
          exitIdx = j;
          outcome = "STOP";
          break;
        }
        if (fb.low <= tp) {
          exitPrice = tp;
          exitIdx = j;
          outcome = "TARGET";
          break;
        }
      }
    }

    const calc = calculateChargesLocal({
      side: signalSide,
      exchange: exchange === "BSE" ? "BSE" : "NSE",
      entry,
      exit: exitPrice,
      qty,
    });

    equity = r2(equity + calc.net_pnl);
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity - equity;
    if (dd > maxDd) {
      maxDd = dd;
      maxDdPct = peakEquity > 0 ? (dd / peakEquity) * 100 : 0;
    }
    equityCurve.push(equity);

    trades.push({
      id: trades.length + 1,
      side: signalSide,
      entryTime: b.time,
      exitTime: bars[exitIdx]!.time,
      entryPrice: r2(entry),
      exitPrice: r2(exitPrice),
      qty,
      grossPnl: calc.gross_pnl,
      charges: calc.total_charges,
      netPnl: calc.net_pnl,
      outcome,
    });

    i = exitIdx + 1;
  }

  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl <= 0);
  const totalGross = r2(trades.reduce((a, t) => a + t.grossPnl, 0));
  const totalCharges = r2(trades.reduce((a, t) => a + t.charges, 0));
  const totalNet = r2(trades.reduce((a, t) => a + t.netPnl, 0));
  const grossWins = wins.reduce((a, t) => a + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.netPnl, 0));
  const avgWin = wins.length > 0 ? r2(grossWins / wins.length) : null;
  const avgLoss = losses.length > 0 ? r2(-grossLoss / losses.length) : null;

  let returnVolRatio: number | null = null;
  if (trades.length >= 4) {
    const rets = trades.map((t) => t.netPnl / capital);
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
    const sd = Math.sqrt(variance);
    if (sd > 0) returnVolRatio = r2((mean / sd) * Math.sqrt(rets.length));
  }

  return {
    strategy,
    strategyName: STRATEGY_NAMES[strategy],
    symbol,
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: trades.length > 0 ? r2((wins.length / trades.length) * 100) : 0,
    profitFactor: grossLoss > 0 ? r2(grossWins / grossLoss) : null,
    expectancyInr: trades.length > 0 ? r2(totalNet / trades.length) : 0,
    totalGrossPnl: totalGross,
    totalCharges,
    totalNetPnl: totalNet,
    returnPct: r2((totalNet / capital) * 100),
    maxDrawdownInr: r2(maxDd),
    maxDrawdownPct: r2(maxDdPct),
    avgWinInr: avgWin,
    avgLossInr: avgLoss,
    returnVolRatio,
    equityCurve,
    trades: trades.reverse().slice(0, 20),
  };
}
