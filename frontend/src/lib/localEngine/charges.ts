import type { BrokerageMode, ChargeCalcRequest, ChargeCalcResponse, Direction, Exchange } from "../../types/contracts";
import { istDateKey } from "./marketClock";

// Verified Dec 2026 Indian equity intraday statutory schedule:
// - STT: 0.025% sell-only (unchanged in 2026; F&O raised Apr 1, 2026)
// - Stamp Duty: 0.003% buy-only
// - NSE txn + IPFT: 0.00297% + 0.0001% = 0.00307%
// - BSE txn: 0.00375% through 2026-12-31, revising to 0.00300% effective 2027-01-01
// - SEBI turnover fee: ₹10 / crore (0.0001%)
// - GST: 18% on (Brokerage + Exchange Txn + SEBI), NEVER on STT or Stamp Duty
const STT_SELL_RATE = 0.00025;
const STAMP_BUY_RATE = 0.00003;
const NSE_TXN_RATE = 0.0000307;
const BSE_TXN_PRE_2027 = 0.0000375;
const BSE_TXN_FROM_2027 = 0.00003;
const SEBI_RATE = 0.000001;
const GST_RATE = 0.18;

function roundHalfUp(val: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  // Small epsilon guards IEEE-754 drift (e.g. 1.005 * 100 = 100.49999999999999).
  return Math.floor(val * factor + 0.5 + 1e-9) / factor;
}

function r2(val: number): number {
  return roundHalfUp(val, 2);
}

function rInr(val: number): number {
  return roundHalfUp(val, 0);
}

export function getExchangeTxnRate(exchange: Exchange, tradeDateIso: string): number {
  if (exchange === "BSE") {
    return tradeDateIso >= "2027-01-01" ? BSE_TXN_FROM_2027 : BSE_TXN_PRE_2027;
  }
  return NSE_TXN_RATE;
}

function legBrokerage(legValue: number, mode: BrokerageMode, flatCap: number, pct: number): number {
  if (mode === "ZERO") return 0;
  if (mode === "CUSTOM_PCT") return Math.max(0, legValue * pct);
  return Math.max(0, Math.min(flatCap, legValue * pct));
}

export function calculateChargesLocal(req: ChargeCalcRequest): ChargeCalcResponse {
  const side: Direction = req.side === "SHORT" ? "SHORT" : "LONG";
  const exchange: Exchange = req.exchange === "BSE" ? "BSE" : "NSE";
  const tradeDate = req.trade_date && req.trade_date.length >= 10 ? req.trade_date.slice(0, 10) : istDateKey(Date.now());
  const mode: BrokerageMode = req.brokerage_mode ?? "DISCOUNT_FLAT_20";
  const flatCap = Math.max(0, req.broker_flat_cap ?? 20);
  const pct = Math.max(0, req.broker_pct ?? 0.0003);
  const entry = Math.max(0.01, req.entry);
  const exit = Math.max(0.01, req.exit ?? req.target ?? entry);
  const capital = Math.max(0, req.capital ?? 100000);
  const riskPct = Math.max(0, req.risk_pct ?? 1);
  const leverage = Math.max(1, req.leverage ?? 5);

  let recommendedQty: number | null = null;
  let qtyByRisk: number | null = null;
  let qtyByMargin: number | null = null;
  let riskPerShare: number | null = null;
  let riskAmount: number | null = null;

  if (req.stop_loss !== undefined && req.stop_loss !== null && req.stop_loss > 0 && capital > 0) {
    riskPerShare = r2(Math.abs(entry - req.stop_loss));
    const maxRisk = capital * (riskPct / 100);
    if (riskPerShare > 0) {
      qtyByRisk = Math.floor(maxRisk / riskPerShare);
    }
    qtyByMargin = Math.floor((capital * leverage) / entry);
    recommendedQty = Math.max(
      1,
      qtyByRisk !== null && qtyByMargin !== null ? Math.min(qtyByRisk, qtyByMargin) : (qtyByRisk ?? qtyByMargin ?? 1),
    );
    riskAmount = r2(riskPerShare * recommendedQty);
  }

  const qty = Math.max(1, Math.floor(req.qty ?? recommendedQty ?? 1));
  const buyPrice = side === "LONG" ? entry : exit;
  const sellPrice = side === "LONG" ? exit : entry;
  const buyVal = buyPrice * qty;
  const sellVal = sellPrice * qty;
  const turnover = buyVal + sellVal;

  const brokRaw = legBrokerage(buyVal, mode, flatCap, pct) + legBrokerage(sellVal, mode, flatCap, pct);
  const exRate = getExchangeTxnRate(exchange, tradeDate);
  const stt = rInr(STT_SELL_RATE * sellVal);
  const stampDuty = rInr(STAMP_BUY_RATE * buyVal);
  const exTxnRaw = exRate * turnover;
  const sebiRaw = SEBI_RATE * turnover;
  const gstRaw = GST_RATE * (brokRaw + exTxnRaw + sebiRaw);

  const brokerage = r2(brokRaw);
  const exchangeTxn = r2(exTxnRaw);
  const sebiCharges = r2(sebiRaw);
  const gst = r2(gstRaw);
  const totalCharges = r2(brokerage + stt + stampDuty + exchangeTxn + sebiCharges + gst);

  const grossRaw = side === "LONG" ? (exit - entry) * qty : (entry - exit) * qty;
  const grossPnl = r2(grossRaw);
  const netPnl = r2(grossPnl - totalCharges);
  const breakevenMove = r2(totalCharges / qty);
  const breakevenPrice = r2(side === "LONG" ? entry + breakevenMove : entry - breakevenMove);
  const notional = entry * qty;
  const roundTripCostPct = notional > 0 ? Math.round((totalCharges / notional) * 100 * 1e6) / 1e6 : 0;

  let expectedReward: number | null = null;
  if (req.target !== undefined && req.target !== null && req.target > 0) {
    expectedReward = r2(Math.abs(req.target - entry) * qty);
  }

  let rMultiple: number | null = null;
  if (req.stop_loss !== undefined && req.stop_loss !== null && req.stop_loss > 0) {
    const totalRisk = Math.abs(entry - req.stop_loss) * qty;
    if (totalRisk > 0) {
      rMultiple = Math.round((netPnl / totalRisk) * 10000) / 10000;
    }
  }

  return {
    side,
    exchange,
    trade_date: tradeDate,
    entry: r2(entry),
    exit: r2(exit),
    qty,
    recommended_qty: recommendedQty,
    qty_by_risk: qtyByRisk,
    qty_by_margin: qtyByMargin,
    risk_amount: riskAmount,
    risk_per_share: riskPerShare,
    expected_reward: expectedReward,
    buy_value: r2(buyVal),
    sell_value: r2(sellVal),
    turnover: r2(turnover),
    brokerage,
    stt,
    stamp_duty: stampDuty,
    exchange_txn: exchangeTxn,
    exchange_txn_rate: exRate,
    sebi_charges: sebiCharges,
    gst,
    dp_charges: 0,
    total_charges: totalCharges,
    gross_pnl: grossPnl,
    net_pnl: netPnl,
    breakeven_move: breakevenMove,
    breakeven_price: breakevenPrice,
    round_trip_cost_pct: roundTripCostPct,
    r_multiple: rMultiple,
  };
}
