import type {
  BiasLabel,
  CandleBar,
  DataSource,
  Direction,
  Exchange,
  FactorBreakdown,
  IndicatorSeries,
  InsightSummary,
  OverlaySeries,
  SetupType,
  SignalRecord,
  TradeSetup,
} from "../../types/contracts";
import { formatIstIso } from "./marketClock";

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function lastNum(arr: Array<number | null>): number | null {
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const v = arr[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) return v;
  }
  return null;
}

function prevNum(arr: Array<number | null>, offset = 1): number | null {
  let seen = 0;
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const v = arr[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      if (seen === offset) return v;
      seen += 1;
    }
  }
  return null;
}

function classifyBias(score: number): BiasLabel {
  if (score >= 55) return "STRONG_BULLISH";
  if (score >= 20) return "BULLISH";
  if (score <= -55) return "STRONG_BEARISH";
  if (score <= -20) return "BEARISH";
  return "NEUTRAL";
}

function buildTradeSetup(params: {
  setupType: SetupType;
  direction: Direction;
  entry: number;
  stopLoss: number;
  confidence: number;
  overlays: OverlaySeries;
  invalidation: string;
  rationale: string;
}): TradeSetup | null {
  const { setupType, direction, entry, overlays, invalidation, rationale } = params;
  const risk = Math.abs(entry - params.stopLoss);
  if (risk <= 0 || risk / entry > 0.035) return null; // Cap max intraday SL at 3.5%

  let t1 = direction === "LONG" ? entry + 1.5 * risk : entry - 1.5 * risk;
  let t2 = direction === "LONG" ? entry + 2.5 * risk : entry - 2.5 * risk;

  // Snap T1/T2 to nearest Pivot R1/R2 (or S1/S2) when they offer >= 1.5R confluence.
  if (overlays.cpr) {
    if (direction === "LONG") {
      if (overlays.cpr.r1 > entry + 1.3 * risk && overlays.cpr.r1 < entry + 2.1 * risk) {
        t1 = overlays.cpr.r1;
      }
      if (overlays.cpr.r2 > t1 + 0.5 * risk && overlays.cpr.r2 < entry + 3.4 * risk) {
        t2 = overlays.cpr.r2;
      }
    } else {
      if (overlays.cpr.s1 < entry - 1.3 * risk && overlays.cpr.s1 > entry - 2.1 * risk) {
        t1 = overlays.cpr.s1;
      }
      if (overlays.cpr.s2 < t1 - 0.5 * risk && overlays.cpr.s2 > entry - 3.4 * risk) {
        t2 = overlays.cpr.s2;
      }
    }
  }

  const rrT1 = round2(Math.abs(t1 - entry) / risk);
  const rrT2 = round2(Math.abs(t2 - entry) / risk);
  if (rrT1 < 1.3) return null; // Enforce minimum post-cost viability guard

  const zoneHalf = Math.min(risk * 0.12, entry * 0.0012);
  return {
    setup_type: setupType,
    direction,
    confidence: Math.round(clamp(params.confidence, 40, 92)),
    entry_zone: {
      low: round2(entry - zoneHalf),
      high: round2(entry + zoneHalf),
      ref: round2(entry),
    },
    stop_loss: round2(params.stopLoss),
    target_1: round2(t1),
    target_2: round2(t2),
    rr_t1: rrT1,
    rr_t2: rrT2,
    invalidation,
    rationale,
  };
}

/**
 * Multi-factor intraday confluence & Buy/Sell/SL/Target engine.
 * Combines 3 orthogonal layers recommended in NSE intraday research:
 *   1. Institutional benchmark: VWAP ±1σ + CPR width/position
 *   2. Trend & regime filter: EMA 9/21/50 + Supertrend(10,3) + ADX(14) chop suppression
 *   3. Momentum & participation: RSI(14) + MACD histogram + RVOL expansion
 */
export function computeInsightLocal(
  bars: CandleBar[],
  overlays: OverlaySeries,
  indicators: IndicatorSeries,
): InsightSummary {
  if (bars.length < 15) {
    return {
      bias_score: 0,
      bias_label: "NEUTRAL",
      data_completeness_pct: Math.round((bars.length / 30) * 100),
      factors: { trend: 0, vwap: 0, momentum: 0, volume: 0, adx: 0 },
      setup: null,
      trend_regime: "Insufficient Bars",
      summary: "Waiting for at least 15 intraday bars to compute reliable signals.",
    };
  }

  const last = bars[bars.length - 1]!;
  const prev = bars[bars.length - 2]!;
  const close = last.close;

  const e9 = lastNum(overlays.ema9);
  const e21 = lastNum(overlays.ema21);
  const e50 = lastNum(overlays.ema50);
  const vwap = lastNum(overlays.vwap);
  const vwapPrev = prevNum(overlays.vwap, 3);
  const stDir = lastNum(overlays.supertrend_dir);
  const stLine = lastNum(overlays.supertrend);
  const rsi = lastNum(indicators.rsi14);
  const macdHist = lastNum(indicators.macd_hist);
  const macdHistPrev = prevNum(indicators.macd_hist, 1);
  const atr = lastNum(indicators.atr14) ?? close * 0.004;
  const adx = lastNum(indicators.adx14);
  const diPlus = lastNum(indicators.di_plus);
  const diMinus = lastNum(indicators.di_minus);
  const rvol = lastNum(indicators.rvol) ?? 1.0;

  let present = 0;
  let trendScore = 0;
  if (e9 !== null && e21 !== null) {
    present += 1;
    trendScore += e9 > e21 ? 12 : -12;
  }
  if (e21 !== null && e50 !== null) {
    present += 1;
    trendScore += e21 > e50 ? 8 : -8;
  }
  if (stDir !== null) {
    present += 1;
    trendScore += stDir > 0 ? 10 : -10;
  }
  trendScore = clamp(trendScore, -30, 30);

  let vwapScore = 0;
  if (vwap !== null && vwap > 0) {
    present += 1;
    const distPct = ((close - vwap) / vwap) * 100;
    vwapScore += clamp(distPct * 20, -18, 18);
    if (vwapPrev !== null) {
      vwapScore += vwap > vwapPrev ? 7 : vwap < vwapPrev ? -7 : 0;
    }
  }
  vwapScore = clamp(vwapScore, -25, 25);

  let momentumScore = 0;
  if (rsi !== null) {
    present += 1;
    if (rsi >= 55 && rsi <= 72) momentumScore += 10;
    else if (rsi > 72) momentumScore += 4;
    else if (rsi <= 45 && rsi >= 28) momentumScore -= 10;
    else if (rsi < 28) momentumScore -= 4;
  }
  if (macdHist !== null) {
    present += 1;
    momentumScore += macdHist > 0 ? 6 : -6;
    if (macdHistPrev !== null) {
      momentumScore += macdHist > macdHistPrev ? 4 : -4;
    }
  }
  momentumScore = clamp(momentumScore, -20, 20);

  let volumeScore = 0;
  if (rvol > 0) {
    present += 1;
    const dirSign = close >= prev.close ? 1 : -1;
    if (rvol >= 1.8) volumeScore = 15 * dirSign;
    else if (rvol >= 1.3) volumeScore = 9 * dirSign;
    else if (rvol >= 1.0) volumeScore = 4 * dirSign;
    else volumeScore = 0;
  }
  volumeScore = clamp(volumeScore, -15, 15);

  let adxScore = 0;
  if (adx !== null && diPlus !== null && diMinus !== null) {
    present += 1;
    const dirSign = diPlus >= diMinus ? 1 : -1;
    if (adx >= 25) adxScore = 10 * dirSign;
    else if (adx >= 18) adxScore = 5 * dirSign;
    else adxScore = 0;
  }
  adxScore = clamp(adxScore, -10, 10);

  const biasScore = Math.round(clamp(trendScore + vwapScore + momentumScore + volumeScore + adxScore, -100, 100));
  const biasLabel = classifyBias(biasScore);
  const factors: FactorBreakdown = {
    trend: Math.round(trendScore),
    vwap: Math.round(vwapScore),
    momentum: Math.round(momentumScore),
    volume: Math.round(volumeScore),
    adx: Math.round(adxScore),
  };

  const cpr = overlays.cpr;
  const orb = overlays.orb_15m;
  const isNarrowCpr = cpr?.classification === "NARROW";
  const isChoppy = adx !== null && adx < 17 && !isNarrowCpr;
  const isSqueeze = indicators.bb_squeeze_active[indicators.bb_squeeze_active.length - 1] === true;
  const squeezeReleased = indicators.bb_squeeze_release[indicators.bb_squeeze_release.length - 1] === true;

  let trendRegime = "Ranging";
  if (isSqueeze) trendRegime = "BB Squeeze";
  else if (adx !== null && adx >= 25) trendRegime = biasScore >= 0 ? "Trending Up" : "Trending Down";
  else if (isNarrowCpr) trendRegime = "Narrow CPR (Breakout Watch)";
  else if (isChoppy) trendRegime = "Choppy / Stand Aside";

  // Select highest-conviction orthogonal setup (conflict & chop guarded).
  let setup: TradeSetup | null = null;
  const volBonus = rvol >= 1.5 ? 10 : rvol >= 1.2 ? 5 : -6;
  const cprBonus = isNarrowCpr ? 8 : cpr?.classification === "WIDE" ? -8 : 0;
  const adxBonus = adx !== null && adx >= 25 ? 8 : adx !== null && adx >= 18 ? 3 : -8;

  // 1) ORB 15m Breakout with VWAP + volume confirmation
  if (orb && orb.status === "BREAKOUT_LONG" && orb.high !== null && orb.mid !== null && vwap !== null && close > vwap && !isChoppy) {
    const sl = Math.min(orb.mid, close - 1.3 * atr);
    setup = buildTradeSetup({
      setupType: "ORB_BREAKOUT",
      direction: "LONG",
      entry: close,
      stopLoss: sl,
      confidence: 62 + volBonus + cprBonus + adxBonus,
      overlays,
      invalidation: `5m close below ORB mid (₹${round2(orb.mid)}) or VWAP (₹${round2(vwap)})`,
      rationale: `ORB 15m breakout above ₹${orb.high} confirmed above VWAP with RVOL ${rvol.toFixed(2)}x.`,
    });
  } else if (orb && orb.status === "BREAKOUT_SHORT" && orb.low !== null && orb.mid !== null && vwap !== null && close < vwap && !isChoppy) {
    const sl = Math.max(orb.mid, close + 1.3 * atr);
    setup = buildTradeSetup({
      setupType: "ORB_BREAKOUT",
      direction: "SHORT",
      entry: close,
      stopLoss: sl,
      confidence: 62 + volBonus + cprBonus + adxBonus,
      overlays,
      invalidation: `5m close above ORB mid (₹${round2(orb.mid)}) or VWAP (₹${round2(vwap)})`,
      rationale: `ORB 15m breakdown below ₹${orb.low} confirmed below VWAP with RVOL ${rvol.toFixed(2)}x.`,
    });
  }

  // 2) Supertrend Flip + VWAP alignment
  if (!setup && overlays.supertrend_flip === "FLIP_BULLISH" && vwap !== null && close >= vwap) {
    const sl = stLine !== null ? Math.min(stLine, close - 1.2 * atr) : close - 1.5 * atr;
    setup = buildTradeSetup({
      setupType: "SUPERTREND_FLIP",
      direction: "LONG",
      entry: close,
      stopLoss: sl,
      confidence: 60 + volBonus + adxBonus,
      overlays,
      invalidation: `Close back below Supertrend (₹${round2(sl)})`,
      rationale: `Supertrend(10,3) flipped bullish above VWAP with RSI ${rsi?.toFixed(1) ?? "—"}.`,
    });
  } else if (!setup && overlays.supertrend_flip === "FLIP_BEARISH" && vwap !== null && close <= vwap) {
    const sl = stLine !== null ? Math.max(stLine, close + 1.2 * atr) : close + 1.5 * atr;
    setup = buildTradeSetup({
      setupType: "SUPERTREND_FLIP",
      direction: "SHORT",
      entry: close,
      stopLoss: sl,
      confidence: 60 + volBonus + adxBonus,
      overlays,
      invalidation: `Close back above Supertrend (₹${round2(sl)})`,
      rationale: `Supertrend(10,3) flipped bearish below VWAP with RSI ${rsi?.toFixed(1) ?? "—"}.`,
    });
  }

  // 3) VWAP Reclaim / Rejection
  if (!setup && vwap !== null && prev.close <= vwap && close > vwap && biasScore >= 18) {
    setup = buildTradeSetup({
      setupType: "VWAP_RECLAIM",
      direction: "LONG",
      entry: close,
      stopLoss: Math.min(vwap - 0.8 * atr, close - 1.2 * atr),
      confidence: 58 + volBonus + adxBonus,
      overlays,
      invalidation: `Close back below VWAP (₹${round2(vwap)})`,
      rationale: `Bullish VWAP reclaim with positive bias (${biasScore}) and RVOL ${rvol.toFixed(2)}x.`,
    });
  } else if (!setup && vwap !== null && prev.close >= vwap && close < vwap && biasScore <= -18) {
    setup = buildTradeSetup({
      setupType: "VWAP_REJECTION",
      direction: "SHORT",
      entry: close,
      stopLoss: Math.max(vwap + 0.8 * atr, close + 1.2 * atr),
      confidence: 58 + volBonus + adxBonus,
      overlays,
      invalidation: `Close back above VWAP (₹${round2(vwap)})`,
      rationale: `Bearish VWAP rejection with negative bias (${biasScore}) and RVOL ${rvol.toFixed(2)}x.`,
    });
  }

  // 4) BB Squeeze Release Breakout
  if (!setup && squeezeReleased && Math.abs(biasScore) >= 22) {
    const dir: Direction = biasScore > 0 ? "LONG" : "SHORT";
    const sl = dir === "LONG" ? close - 1.4 * atr : close + 1.4 * atr;
    setup = buildTradeSetup({
      setupType: "BB_SQUEEZE_BREAKOUT",
      direction: dir,
      entry: close,
      stopLoss: sl,
      confidence: 59 + volBonus + adxBonus,
      overlays,
      invalidation: `Re-entry inside Bollinger midline with opposite MACD cross`,
      rationale: `Bollinger squeeze release aligning with ${dir} bias (${biasScore}).`,
    });
  }

  // 5) CPR Breakout (Narrow/Average CPR with trend alignment)
  if (!setup && cpr && cpr.classification !== "WIDE" && vwap !== null) {
    if (close > cpr.cpr_top && prev.close <= cpr.cpr_top && close > vwap && biasScore >= 20) {
      setup = buildTradeSetup({
        setupType: "CPR_BREAKOUT",
        direction: "LONG",
        entry: close,
        stopLoss: Math.min(cpr.cpr_bottom, close - 1.3 * atr),
        confidence: 60 + volBonus + cprBonus + adxBonus,
        overlays,
        invalidation: `5m close below CPR bottom (₹${cpr.cpr_bottom})`,
        rationale: `${cpr.classification} CPR breakout above TC (₹${cpr.cpr_top}) with VWAP support.`,
      });
    } else if (close < cpr.cpr_bottom && prev.close >= cpr.cpr_bottom && close < vwap && biasScore <= -20) {
      setup = buildTradeSetup({
        setupType: "CPR_BREAKOUT",
        direction: "SHORT",
        entry: close,
        stopLoss: Math.max(cpr.cpr_top, close + 1.3 * atr),
        confidence: 60 + volBonus + cprBonus + adxBonus,
        overlays,
        invalidation: `5m close above CPR top (₹${cpr.cpr_top})`,
        rationale: `${cpr.classification} CPR breakdown below BC (₹${cpr.cpr_bottom}) below VWAP.`,
      });
    }
  }

  // 6) Strong Trend EMA 9/21 Continuation (only when ADX confirms trend >= 20)
  if (!setup && e9 !== null && e21 !== null && adx !== null && adx >= 20 && Math.abs(biasScore) >= 35) {
    const dir: Direction = biasScore > 0 ? "LONG" : "SHORT";
    const aligned = dir === "LONG" ? e9 > e21 && close > e9 : e9 < e21 && close < e9;
    if (aligned) {
      const sl = dir === "LONG" ? Math.min(e21 - 0.5 * atr, close - 1.3 * atr) : Math.max(e21 + 0.5 * atr, close + 1.3 * atr);
      setup = buildTradeSetup({
        setupType: "EMA_9_21_CROSS",
        direction: dir,
        entry: close,
        stopLoss: sl,
        confidence: 55 + volBonus + adxBonus,
        overlays,
        invalidation: `Close beyond EMA 21 (₹${round2(e21)})`,
        rationale: `Strong ${dir} trend alignment (Bias ${biasScore}, ADX ${adx.toFixed(1)}, RVOL ${rvol.toFixed(2)}x).`,
      });
    }
  }

  // 7) RSI Mean-Reversion Bounce at extremes (when not fighting strong trend)
  if (!setup && rsi !== null && (adx === null || adx < 28)) {
    if (rsi <= 32 && last.close > last.open) {
      setup = buildTradeSetup({
        setupType: "RSI_BOUNCE_DIV",
        direction: "LONG",
        entry: close,
        stopLoss: close - 1.4 * atr,
        confidence: 52 + volBonus,
        overlays,
        invalidation: `Breakdown below ₹${round2(close - 1.4 * atr)}`,
        rationale: `Oversold RSI (${rsi.toFixed(1)}) bullish reversal candle — tight ATR stop.`,
      });
    } else if (rsi >= 68 && last.close < last.open) {
      setup = buildTradeSetup({
        setupType: "RSI_BOUNCE_DIV",
        direction: "SHORT",
        entry: close,
        stopLoss: close + 1.4 * atr,
        confidence: 52 + volBonus,
        overlays,
        invalidation: `Breakout above ₹${round2(close + 1.4 * atr)}`,
        rationale: `Overbought RSI (${rsi.toFixed(1)}) bearish rejection candle — tight ATR stop.`,
      });
    }
  }

  const completeness = Math.round(clamp((present / 8) * 100, 0, 100));
  const summary = setup
    ? `${setup.direction} ${setup.setup_type.replace(/_/g, " ")} (${setup.confidence}% conf, ${setup.rr_t1}R→${setup.rr_t2}R) · Regime: ${trendRegime}.`
    : isChoppy
      ? `Stand aside — ADX ${adx?.toFixed(1) ?? "low"} indicates chop. Wait for VWAP/ORB break with volume.`
      : `${biasLabel.replace(/_/g, " ")} bias (${biasScore > 0 ? "+" : ""}${biasScore}) · Regime: ${trendRegime} · Completeness ${completeness}%.`;

  return {
    bias_score: biasScore,
    bias_label: biasLabel,
    data_completeness_pct: completeness,
    factors,
    setup,
    trend_regime: trendRegime,
    summary,
  };
}

export function buildSignalFromInsight(params: {
  symbol: string;
  exchange: Exchange;
  timeframe: string;
  insight: InsightSummary;
  source: DataSource;
  nowMs?: number;
}): SignalRecord | null {
  const { symbol, exchange, timeframe, insight, source } = params;
  const setup = insight.setup;
  if (!setup) return null;
  const nowMs = params.nowMs ?? Date.now();
  return {
    id: `sig-${symbol}-${exchange}-${setup.setup_type}-${nowMs}`,
    symbol,
    exchange,
    direction: setup.direction,
    setup_type: setup.setup_type,
    timeframe,
    confidence: setup.confidence,
    bias_score: insight.bias_score,
    entry_zone: setup.entry_zone,
    stop_loss: setup.stop_loss,
    target_1: setup.target_1,
    target_2: setup.target_2,
    rr_t1: setup.rr_t1,
    rr_t2: setup.rr_t2,
    invalidation: setup.invalidation,
    rationale: setup.rationale,
    factors: insight.factors,
    status: "ACTIVE",
    hit_level: null,
    outcome_pnl_pct: null,
    created_at_ist: formatIstIso(nowMs),
    created_at_ms: nowMs,
    expires_at_ist: null,
    resolved_at_ist: null,
    resolved_price: null,
    source,
  };
}
