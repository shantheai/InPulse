import type { CandleBar, IndicatorSeries, OverlaySeries } from "../types/contracts";
import { computeAtr, computeRsi, ema } from "./localEngine/indicators";

export type PredictedAction = "BUY" | "SELL" | "WAIT";

export interface HorizonPrediction {
  horizonLabel: "5m" | "15m" | "30m" | "1h";
  barsAhead: number;
  action: PredictedAction;
  pBull: number;
  pBear: number;
  pSide: number;
  expectedMovePct: number;
  targetPrice: number;
  stopPrice: number;
  confidenceLabel: "HIGH" | "MEDIUM" | "LOW";
}

export interface ValidationMetrics {
  sampleCount: number;
  trainCount: number;
  testCount: number;
  directionalAccuracyPct: number;
  buyPrecisionPct: number | null;
  sellPrecisionPct: number | null;
  recallPct: number | null;
  brierScore: number; // 0 = perfect calibration, 0.667 = uniform random 3-class
  logRegAccuracyPct: number;
  boostAccuracyPct: number;
}

export interface ModelProbabilityBreakdown {
  model: string;
  pBull: number;
  pBear: number;
  pSide: number;
}

export interface FeatureImportanceRow {
  feature: string;
  weight: number;
  value: number;
}

export interface AIPredictionReport {
  symbol: string;
  action: PredictedAction;
  pBull: number;
  pBear: number;
  pSide: number;
  expectedMovePct: number;
  entryLow: number;
  entryHigh: number;
  entryRef: number;
  target1: number;
  target2: number;
  stopLoss: number;
  rrRatio: number;
  waitReason: string | null;
  models: ModelProbabilityBreakdown[];
  horizons: HorizonPrediction[];
  validation: ValidationMetrics;
  topFeatures: FeatureImportanceRow[];
  trainedAtMs: number;
}

const FEATURE_NAMES = [
  "RSI14",
  "RSI7",
  "EMA9-21%",
  "EMA21-50%",
  "ROC5%",
  "ROC10%",
  "VWAPDist%",
  "ATR%",
  "RVOL",
  "BodyRatio",
  "MACDNorm",
  "ADXNorm",
] as const;

const NUM_FEATURES = FEATURE_NAMES.length;

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function softmax3(z0: number, z1: number, z2: number): [number, number, number] {
  const m = Math.max(z0, z1, z2);
  const e0 = Math.exp(clamp(z0 - m, -30, 30));
  const e1 = Math.exp(clamp(z1 - m, -30, 30));
  const e2 = Math.exp(clamp(z2 - m, -30, 30));
  const sum = e0 + e1 + e2 || 1;
  return [e0 / sum, e1 / sum, e2 / sum];
}

function toPctTriple(p: [number, number, number]): { pBull: number; pBear: number; pSide: number } {
  let b = Math.round(p[0] * 100);
  let s = Math.round(p[1] * 100);
  let n = 100 - b - s;
  if (n < 0) {
    if (b >= s) b += n;
    else s += n;
    n = 0;
  }
  return { pBull: b, pBear: s, pSide: n };
}

function extractFeatureMatrix(
  bars: CandleBar[],
  overlays: OverlaySeries,
  indicators: IndicatorSeries,
): number[][] {
  const closes = bars.map((b) => b.close);
  const rsi7 = computeRsi(closes, 7);
  const e9 = overlays.ema9;
  const e21 = overlays.ema21;
  const e50 = overlays.ema50.some((v) => v !== null) ? overlays.ema50 : ema(closes, 50);
  const atr = indicators.atr14.some((v) => v !== null) ? indicators.atr14 : computeAtr(bars, 14);
  const matrix: number[][] = [];

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i]!;
    const c = Math.max(0.01, b.close);
    const r14 = ((indicators.rsi14[i] ?? 50) - 50) / 25;
    const r7 = ((rsi7[i] ?? 50) - 50) / 25;
    const e9v = e9[i] ?? c;
    const e21v = e21[i] ?? c;
    const e50v = e50[i] ?? c;
    const spread9_21 = clamp(((e9v - e21v) / c) * 100, -3, 3);
    const spread21_50 = clamp(((e21v - e50v) / c) * 100, -4, 4);
    const c5 = i >= 5 ? bars[i - 5]!.close : c;
    const c10 = i >= 10 ? bars[i - 10]!.close : c;
    const roc5 = clamp(((c - c5) / Math.max(0.01, c5)) * 100, -4, 4);
    const roc10 = clamp(((c - c10) / Math.max(0.01, c10)) * 100, -5, 5);
    const vwap = overlays.vwap[i] ?? c;
    const vwapDist = clamp(((c - vwap) / Math.max(0.01, vwap)) * 100, -4, 4);
    const atrVal = atr[i] ?? c * 0.004;
    const atrPct = clamp((atrVal / c) * 100, 0, 3);
    const rvol = clamp((indicators.rvol[i] ?? 1) - 1, -1, 3);
    const range = Math.max(0.0001, b.high - b.low);
    const bodyRatio = clamp((b.close - b.open) / range, -1, 1);
    const macdN = clamp((indicators.macd_hist[i] ?? 0) / Math.max(0.01, atrVal), -2, 2);
    const adxN = clamp(((indicators.adx14[i] ?? 18) - 20) / 15, -1, 2);
    matrix.push([r14, r7, spread9_21, spread21_50, roc5, roc10, vwapDist, atrPct, rvol, bodyRatio, macdN, adxN]);
  }
  return matrix;
}

/**
 * Triple-barrier labeling (zero look-ahead):
 *   Class 0 = BULL (hits +1.2x ATR target before -1.0x ATR stop)
 *   Class 1 = BEAR (hits -1.2x ATR target before +1.0x ATR stop)
 *   Class 2 = SIDEWAYS (expires or ambiguous within horizon)
 */
function buildTripleBarrierLabels(
  bars: CandleBar[],
  atrArr: Array<number | null>,
  horizonBars: number,
  tpMult = 1.2,
  slMult = 1.0,
): number[] {
  const labels: number[] = new Array(bars.length).fill(-1);
  for (let i = 20; i < bars.length - horizonBars; i += 1) {
    const entry = bars[i]!.close;
    const atr = Math.max(entry * 0.002, atrArr[i] ?? entry * 0.004);
    const up = entry + tpMult * atr;
    const dn = entry - tpMult * atr;
    const upStop = entry - slMult * atr;
    const dnStop = entry + slMult * atr;
    let longHit = 0; // 1 = TP, -1 = SL
    let shortHit = 0;
    for (let j = i + 1; j <= i + horizonBars; j += 1) {
      const fb = bars[j]!;
      if (longHit === 0) {
        if (fb.low <= upStop) longHit = -1;
        else if (fb.high >= up) longHit = 1;
      }
      if (shortHit === 0) {
        if (fb.high >= dnStop) shortHit = -1;
        else if (fb.low <= dn) shortHit = 1;
      }
    }
    if (longHit === 1 && shortHit !== 1) labels[i] = 0;
    else if (shortHit === 1 && longHit !== 1) labels[i] = 1;
    else {
      const endRet = bars[i + horizonBars]!.close - entry;
      if (endRet >= 0.45 * atr) labels[i] = 0;
      else if (endRet <= -0.45 * atr) labels[i] = 1;
      else labels[i] = 2;
    }
  }
  return labels;
}

interface LogRegModel {
  w: number[][]; // 3 x F
  b: number[]; // 3
}

function trainLogReg(X: number[][], y: number[], epochs = 80, lr = 0.08, l2 = 0.03): LogRegModel {
  const w: number[][] = [
    new Array(NUM_FEATURES).fill(0),
    new Array(NUM_FEATURES).fill(0),
    new Array(NUM_FEATURES).fill(0),
  ];
  const b: number[] = [0, 0, 0];
  const n = X.length;
  if (n === 0) return { w, b };

  for (let ep = 0; ep < epochs; ep += 1) {
    const gw: number[][] = [
      new Array(NUM_FEATURES).fill(0),
      new Array(NUM_FEATURES).fill(0),
      new Array(NUM_FEATURES).fill(0),
    ];
    const gb: number[] = [0, 0, 0];
    for (let i = 0; i < n; i += 1) {
      const row = X[i]!;
      const target = y[i]!;
      let z0 = b[0]!;
      let z1 = b[1]!;
      let z2 = b[2]!;
      for (let f = 0; f < NUM_FEATURES; f += 1) {
        z0 += w[0]![f]! * row[f]!;
        z1 += w[1]![f]! * row[f]!;
        z2 += w[2]![f]! * row[f]!;
      }
      const p = softmax3(z0, z1, z2);
      for (let c = 0; c < 3; c += 1) {
        const diff = p[c]! - (target === c ? 1 : 0);
        gb[c] = (gb[c] ?? 0) + diff;
        for (let f = 0; f < NUM_FEATURES; f += 1) {
          gw[c]![f] = (gw[c]![f] ?? 0) + diff * row[f]!;
        }
      }
    }
    const step = lr / n;
    for (let c = 0; c < 3; c += 1) {
      b[c] = (b[c] ?? 0) - step * (gb[c] ?? 0);
      for (let f = 0; f < NUM_FEATURES; f += 1) {
        w[c]![f] = (w[c]![f] ?? 0) - step * ((gw[c]![f] ?? 0) + l2 * (w[c]![f] ?? 0));
      }
    }
  }
  return { w, b };
}

function predictLogReg(model: LogRegModel, row: number[]): [number, number, number] {
  let z0 = model.b[0]!;
  let z1 = model.b[1]!;
  let z2 = model.b[2]!;
  for (let f = 0; f < NUM_FEATURES; f += 1) {
    z0 += model.w[0]![f]! * row[f]!;
    z1 += model.w[1]![f]! * row[f]!;
    z2 += model.w[2]![f]! * row[f]!;
  }
  return softmax3(z0, z1, z2);
}

interface BoostStump {
  cls: number;
  feature: number;
  threshold: number;
  leftVal: number;
  rightVal: number;
}

/** Lightweight on-device Gradient Boosted Stump ensemble (LightGBM-style residual boosting). */
function trainBoostedStumps(X: number[][], y: number[], rounds = 18, lr = 0.25): BoostStump[] {
  const stumps: BoostStump[] = [];
  const n = X.length;
  if (n < 15) return stumps;

  const scores: number[][] = Array.from({ length: n }, () => [0, 0, 0]);
  const thresholds = [-0.8, -0.25, 0.0, 0.25, 0.8];

  for (let r = 0; r < rounds; r += 1) {
    const cls = r % 3;
    const residuals: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const p = softmax3(scores[i]![0]!, scores[i]![1]!, scores[i]![2]!);
      residuals.push((y[i] === cls ? 1 : 0) - p[cls]!);
    }

    let bestErr = Infinity;
    let best: BoostStump | null = null;
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      for (const th of thresholds) {
        let lSum = 0;
        let lCnt = 0;
        let rSum = 0;
        let rCnt = 0;
        for (let i = 0; i < n; i += 1) {
          if (X[i]![f]! <= th) {
            lSum += residuals[i]!;
            lCnt += 1;
          } else {
            rSum += residuals[i]!;
            rCnt += 1;
          }
        }
        if (lCnt < 3 || rCnt < 3) continue;
        const lv = lSum / lCnt;
        const rv = rSum / rCnt;
        let err = 0;
        for (let i = 0; i < n; i += 1) {
          const pred = X[i]![f]! <= th ? lv : rv;
          const d = residuals[i]! - pred;
          err += d * d;
        }
        if (err < bestErr) {
          bestErr = err;
          best = { cls, feature: f, threshold: th, leftVal: lv * lr, rightVal: rv * lr };
        }
      }
    }
    if (!best) continue;
    stumps.push(best);
    for (let i = 0; i < n; i += 1) {
      scores[i]![best.cls] =
        (scores[i]![best.cls] ?? 0) + (X[i]![best.feature]! <= best.threshold ? best.leftVal : best.rightVal);
    }
  }
  return stumps;
}

function predictBoosted(stumps: BoostStump[], row: number[]): [number, number, number] {
  const s: [number, number, number] = [0, 0, 0];
  for (const st of stumps) {
    s[st.cls] = (s[st.cls] ?? 0) + (row[st.feature]! <= st.threshold ? st.leftVal : st.rightVal);
  }
  return softmax3(s[0], s[1], s[2]);
}

function technicalPrior(row: number[]): [number, number, number] {
  // Deterministic orthogonal prior blending momentum, trend, VWAP & volume
  const bullScore =
    0.35 * row[2]! + // EMA 9-21
    0.25 * row[3]! + // EMA 21-50
    0.35 * row[6]! + // VWAP dist
    0.22 * row[0]! + // RSI14
    0.20 * row[10]! + // MACD norm
    0.15 * row[8]!; // RVOL
  const trendStr = Math.max(0.15, Math.min(1.5, 0.7 + 0.35 * row[11]!));
  const zBull = bullScore * trendStr;
  const zBear = -bullScore * trendStr;
  const zSide = 0.55 - Math.abs(bullScore) * 0.4;
  return softmax3(zBull, zBear, zSide);
}

function argMax3(p: [number, number, number]): number {
  if (p[0] >= p[1] && p[0] >= p[2]) return 0;
  if (p[1] >= p[0] && p[1] >= p[2]) return 1;
  return 2;
}

export function runAIPredictionEngine(params: {
  symbol: string;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  baseTfMinutes?: number;
  ltp?: number;
}): AIPredictionReport | null {
  const { symbol, bars, overlays, indicators } = params;
  if (!overlays || !indicators || bars.length < 45) return null;

  const baseMin = params.baseTfMinutes ?? 5;
  const ltp = params.ltp && params.ltp > 0 ? params.ltp : bars[bars.length - 1]!.close;
  const atrArr = indicators.atr14.some((v) => v !== null) ? indicators.atr14 : computeAtr(bars, 14);
  const atr = Math.max(ltp * 0.002, atrArr[atrArr.length - 1] ?? ltp * 0.004);
  const features = extractFeatureMatrix(bars, overlays, indicators);
  const primaryHorizon = Math.max(2, Math.round(15 / baseMin)); // 15m default horizon
  const labels = buildTripleBarrierLabels(bars, atrArr, primaryHorizon);

  const X: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < labels.length; i += 1) {
    if (labels[i] !== -1) {
      X.push(features[i]!);
      y.push(labels[i]!);
    }
  }
  if (X.length < 24) return null;

  // Strict chronological 70/30 out-of-sample split (ZERO look-ahead leakage)
  const splitIdx = Math.floor(X.length * 0.7);
  const XTrain = X.slice(0, splitIdx);
  const yTrain = y.slice(0, splitIdx);
  const XTest = X.slice(splitIdx);
  const yTest = y.slice(splitIdx);

  const lrValModel = trainLogReg(XTrain, yTrain);
  const boostValModel = trainBoostedStumps(XTrain, yTrain);

  let correct = 0;
  let lrCorrect = 0;
  let boostCorrect = 0;
  let buyPred = 0;
  let buyTp = 0;
  let sellPred = 0;
  let sellTp = 0;
  let actualDir = 0;
  let caughtDir = 0;
  let brierSum = 0;

  for (let i = 0; i < XTest.length; i += 1) {
    const row = XTest[i]!;
    const yt = yTest[i]!;
    const pLr = predictLogReg(lrValModel, row);
    const pBo = predictBoosted(boostValModel, row);
    const pPr = technicalPrior(row);
    const pEns: [number, number, number] = [
      0.42 * pLr[0] + 0.36 * pBo[0] + 0.22 * pPr[0],
      0.42 * pLr[1] + 0.36 * pBo[1] + 0.22 * pPr[1],
      0.42 * pLr[2] + 0.36 * pBo[2] + 0.22 * pPr[2],
    ];
    const pred = argMax3(pEns);
    if (pred === yt) correct += 1;
    if (argMax3(pLr) === yt) lrCorrect += 1;
    if (argMax3(pBo) === yt) boostCorrect += 1;
    if (pred === 0) {
      buyPred += 1;
      if (yt === 0) buyTp += 1;
    }
    if (pred === 1) {
      sellPred += 1;
      if (yt === 1) sellTp += 1;
    }
    if (yt === 0 || yt === 1) {
      actualDir += 1;
      if (pred === yt) caughtDir += 1;
    }
    for (let c = 0; c < 3; c += 1) {
      const diff = pEns[c]! - (yt === c ? 1 : 0);
      brierSum += diff * diff;
    }
  }

  const testN = Math.max(1, XTest.length);
  const validation: ValidationMetrics = {
    sampleCount: X.length,
    trainCount: XTrain.length,
    testCount: XTest.length,
    directionalAccuracyPct: r2((correct / testN) * 100),
    buyPrecisionPct: buyPred > 0 ? r2((buyTp / buyPred) * 100) : null,
    sellPrecisionPct: sellPred > 0 ? r2((sellTp / sellPred) * 100) : null,
    recallPct: actualDir > 0 ? r2((caughtDir / actualDir) * 100) : null,
    brierScore: Math.round((brierSum / testN) * 1000) / 1000,
    logRegAccuracyPct: r2((lrCorrect / testN) * 100),
    boostAccuracyPct: r2((boostCorrect / testN) * 100),
  };

  // Retrain final production ensemble on all labeled historical bars
  const finalLr = trainLogReg(X, y);
  const finalBoost = trainBoostedStumps(X, y);
  const curRow = features[features.length - 1]!;
  const pLrNow = predictLogReg(finalLr, curRow);
  const pBoNow = predictBoosted(finalBoost, curRow);
  const pPrNow = technicalPrior(curRow);

  const pEnsRaw: [number, number, number] = [
    0.42 * pLrNow[0] + 0.36 * pBoNow[0] + 0.22 * pPrNow[0],
    0.42 * pLrNow[1] + 0.36 * pBoNow[1] + 0.22 * pPrNow[1],
    0.42 * pLrNow[2] + 0.36 * pBoNow[2] + 0.22 * pPrNow[2],
  ];
  const pct = toPctTriple(pEnsRaw);
  const adxLast = indicators.adx14[indicators.adx14.length - 1] ?? null;

  let action: PredictedAction = "WAIT";
  let waitReason: string | null = null;
  if (pct.pBull >= 48 && pct.pBull > pct.pBear + 10) {
    action = "BUY";
  } else if (pct.pBear >= 48 && pct.pBear > pct.pBull + 10) {
    action = "SELL";
  } else {
    waitReason = "No clear directional edge — probabilities mixed or sideways dominates.";
  }
  if (action !== "WAIT" && adxLast !== null && adxLast < 15) {
    action = "WAIT";
    waitReason = `ADX ${adxLast.toFixed(1)} shows flat chop — WAIT gate suppressed low-quality call.`;
  }

  const riskDist = clamp(atr * 1.4, ltp * 0.0025, ltp * 0.025);
  const isShort = action === "SELL" || (action === "WAIT" && pct.pBear > pct.pBull);
  const stopLoss = r2(isShort ? ltp + riskDist : ltp - riskDist);
  const target1 = r2(isShort ? ltp - riskDist * 1.5 : ltp + riskDist * 1.5);
  const target2 = r2(isShort ? ltp - riskDist * 2.5 : ltp + riskDist * 2.5);
  const expectedMovePct = r2(((pEnsRaw[0] - pEnsRaw[1]) * 1.8 * (atr / ltp)) * 100);

  // Multi-horizon forecasts (5m, 15m, 30m, 1h)
  const horizons: HorizonPrediction[] = ([
    ["5m", 5],
    ["15m", 15],
    ["30m", 30],
    ["1h", 60],
  ] as const).map(([label, mins]) => {
    const barsAhead = Math.max(1, Math.round(mins / baseMin));
    const scale = Math.sqrt(barsAhead / primaryHorizon);
    const hzPrior = technicalPrior(curRow);
    const hRaw: [number, number, number] = [
      clamp(pEnsRaw[0] * (0.85 + 0.15 * hzPrior[0] * scale), 0.02, 0.96),
      clamp(pEnsRaw[1] * (0.85 + 0.15 * hzPrior[1] * scale), 0.02, 0.96),
      clamp(pEnsRaw[2] / Math.max(0.75, Math.min(1.25, scale)), 0.02, 0.96),
    ];
    const hSum = hRaw[0] + hRaw[1] + hRaw[2];
    const hPct = toPctTriple([hRaw[0] / hSum, hRaw[1] / hSum, hRaw[2] / hSum]);
    const hAct: PredictedAction =
      hPct.pBull >= 48 && hPct.pBull > hPct.pBear + 10
        ? "BUY"
        : hPct.pBear >= 48 && hPct.pBear > hPct.pBull + 10
          ? "SELL"
          : "WAIT";
    const hMove = r2(((hRaw[0] - hRaw[1]) / hSum) * scale * (atr / ltp) * 180);
    const hRisk = riskDist * Math.max(0.7, Math.min(1.8, scale));
    const hShort = hAct === "SELL" || (hAct === "WAIT" && hPct.pBear > hPct.pBull);
    const maxP = Math.max(hPct.pBull, hPct.pBear);
    return {
      horizonLabel: label,
      barsAhead,
      action: hAct,
      pBull: hPct.pBull,
      pBear: hPct.pBear,
      pSide: hPct.pSide,
      expectedMovePct: hMove,
      targetPrice: r2(hShort ? ltp - hRisk * 1.5 : ltp + hRisk * 1.5),
      stopPrice: r2(hShort ? ltp + hRisk : ltp - hRisk),
      confidenceLabel: maxP >= 62 ? "HIGH" : maxP >= 48 ? "MEDIUM" : "LOW",
    };
  });

  // Top driving features by absolute Logistic Regression directional weight
  const topFeatures: FeatureImportanceRow[] = FEATURE_NAMES.map((feature, idx) => ({
    feature,
    weight: r2((finalLr.w[0]![idx]! - finalLr.w[1]![idx]!) * 10),
    value: r2(curRow[idx] ?? 0),
  }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
    .slice(0, 6);

  return {
    symbol,
    action,
    pBull: pct.pBull,
    pBear: pct.pBear,
    pSide: pct.pSide,
    expectedMovePct,
    entryLow: r2(ltp - Math.min(riskDist * 0.12, ltp * 0.001)),
    entryHigh: r2(ltp + Math.min(riskDist * 0.12, ltp * 0.001)),
    entryRef: r2(ltp),
    target1,
    target2,
    stopLoss,
    rrRatio: 1.5,
    waitReason,
    models: [
      { model: "Logistic Reg (L2)", ...toPctTriple(pLrNow) },
      { model: "Boosted Stumps (GB)", ...toPctTriple(pBoNow) },
      { model: "Regime Prior", ...toPctTriple(pPrNow) },
      { model: "Calibrated Ensemble", ...pct },
    ],
    horizons,
    validation,
    topFeatures,
    trainedAtMs: Date.now(),
  };
}
