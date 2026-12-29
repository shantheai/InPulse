import { Capacitor, CapacitorHttp } from "@capacitor/core";
import type {
  CandleBar,
  DataSource,
  Exchange,
  IndexQuote,
  InstrumentInfo,
  Quote,
  ReplayScenario,
} from "../../types/contracts";
import anchorJson from "./anchorPrices.json";

const BROWSER_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const ANCHOR_STOCKS = (anchorJson as { stocks: Record<string, number>; indices: Record<string, number> }).stocks;
const ANCHOR_INDICES = (anchorJson as { stocks: Record<string, number>; indices: Record<string, number> }).indices;

export const INDEX_SPECS: ReadonlyArray<{
  name: string;
  yahoo: string;
  exchange: Exchange;
  pinned: boolean;
}> = [
  { name: "NIFTY 50", yahoo: "^NSEI", exchange: "NSE", pinned: true },
  { name: "NIFTY BANK", yahoo: "^NSEBANK", exchange: "NSE", pinned: true },
  { name: "BSE SENSEX", yahoo: "^BSESN", exchange: "BSE", pinned: true },
  { name: "INDIA VIX", yahoo: "^INDIAVIX", exchange: "NSE", pinned: true },
  { name: "NIFTY IT", yahoo: "^CNXIT", exchange: "NSE", pinned: true },
  { name: "NIFTY FIN SERVICE", yahoo: "NIFTY_FIN_SERVICE.NS", exchange: "NSE", pinned: true },
  { name: "NIFTY MIDCAP 100", yahoo: "^NSEMDCP50", exchange: "NSE", pinned: false },
];

interface YahooChartJson {
  chart?: {
    result?: Array<{
      meta?: {
        regularMarketPrice?: number;
        chartPreviousClose?: number;
        previousClose?: number;
        regularMarketDayHigh?: number;
        regularMarketDayLow?: number;
        regularMarketOpen?: number;
        regularMarketVolume?: number;
        regularMarketTime?: number;
        fiftyTwoWeekHigh?: number;
        fiftyTwoWeekLow?: number;
      };
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }>;
  };
}

export interface YahooFetchResult {
  bars: CandleBar[];
  ltp: number;
  prevClose: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  timestampMs: number;
  yearHigh: number | null;
  yearLow: number | null;
  latencyMs: number;
}

const cache = new Map<string, { fetchedAt: number; data: YahooFetchResult }>();

function cacheTtlMs(interval: string): number {
  if (interval === "1m") return 15000;
  if (interval === "5m") return 25000;
  return 45000;
}

async function httpGetJson(url: string, timeoutMs = 9000): Promise<unknown> {
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.get({
      url,
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/json,text/plain,*/*",
      },
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (typeof res.data === "string") {
      return JSON.parse(res.data) as unknown;
    }
    return res.data as unknown;
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as unknown;
  } finally {
    window.clearTimeout(timer);
  }
}

export function mapTfToYahoo(tf: string): { interval: string; range: string } {
  const t = tf.toLowerCase();
  if (t === "1m") return { interval: "1m", range: "1d" };
  if (t === "15m") return { interval: "15m", range: "5d" };
  if (t === "30m") return { interval: "30m", range: "5d" };
  if (t === "1h" || t === "60m") return { interval: "60m", range: "1mo" };
  if (t === "1d") return { interval: "1d", range: "3mo" };
  return { interval: "5m", range: "5d" };
}

export async function fetchYahooChart(
  yahooTicker: string,
  tf = "5m",
  bypassCache = false,
): Promise<YahooFetchResult> {
  const { interval, range } = mapTfToYahoo(tf);
  const key = `${yahooTicker}:${interval}:${range}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (!bypassCache && hit && now - hit.fetchedAt < cacheTtlMs(interval)) {
    return hit.data;
  }

  const t0 = performance.now();
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooTicker)}?interval=${interval}&range=${range}&includePrePost=false`;
  const raw = (await httpGetJson(url)) as YahooChartJson;
  const latencyMs = Math.round(performance.now() - t0);

  const result = raw.chart?.result?.[0];
  if (!result) throw new Error(`Empty Yahoo payload for ${yahooTicker}`);

  const timestamps = result.timestamp ?? [];
  const q = result.indicators?.quote?.[0];
  const opens = q?.open ?? [];
  const highs = q?.high ?? [];
  const lows = q?.low ?? [];
  const closes = q?.close ?? [];
  const vols = q?.volume ?? [];

  const bars: CandleBar[] = [];
  for (let i = 0; i < timestamps.length; i += 1) {
    const ts = timestamps[i];
    const o = opens[i];
    const h = highs[i];
    const l = lows[i];
    const c = closes[i];
    if (
      typeof ts !== "number" ||
      typeof o !== "number" ||
      typeof h !== "number" ||
      typeof l !== "number" ||
      typeof c !== "number" ||
      !Number.isFinite(c)
    ) {
      continue;
    }
    bars.push({
      time: ts,
      open: Math.round(o * 100) / 100,
      high: Math.round(h * 100) / 100,
      low: Math.round(l * 100) / 100,
      close: Math.round(c * 100) / 100,
      volume: typeof vols[i] === "number" && Number.isFinite(vols[i]) ? Math.max(0, Math.round(vols[i]!)) : 0,
    });
  }

  const meta = result.meta ?? {};
  const lastBar = bars[bars.length - 1];
  const ltp =
    typeof meta.regularMarketPrice === "number" && Number.isFinite(meta.regularMarketPrice)
      ? Math.round(meta.regularMarketPrice * 100) / 100
      : (lastBar?.close ?? 0);
  const prevClose =
    typeof meta.previousClose === "number" && Number.isFinite(meta.previousClose)
      ? meta.previousClose
      : typeof meta.chartPreviousClose === "number" && Number.isFinite(meta.chartPreviousClose)
        ? meta.chartPreviousClose
        : (bars[0]?.open ?? ltp);

  if (ltp <= 0) throw new Error(`Invalid LTP for ${yahooTicker}`);

  const parsed: YahooFetchResult = {
    bars,
    ltp,
    prevClose: Math.round(prevClose * 100) / 100,
    open: Math.round((meta.regularMarketOpen ?? lastBar?.open ?? ltp) * 100) / 100,
    high: Math.round((meta.regularMarketDayHigh ?? lastBar?.high ?? ltp) * 100) / 100,
    low: Math.round((meta.regularMarketDayLow ?? lastBar?.low ?? ltp) * 100) / 100,
    volume: Math.round(meta.regularMarketVolume ?? bars.reduce((acc, b) => acc + b.volume, 0)),
    timestampMs: typeof meta.regularMarketTime === "number" ? meta.regularMarketTime * 1000 : now,
    yearHigh: typeof meta.fiftyTwoWeekHigh === "number" ? Math.round(meta.fiftyTwoWeekHigh * 100) / 100 : null,
    yearLow: typeof meta.fiftyTwoWeekLow === "number" ? Math.round(meta.fiftyTwoWeekLow * 100) / 100 : null,
    latencyMs,
  };
  cache.set(key, { fetchedAt: now, data: parsed });
  return parsed;
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateAnchoredBars(params: {
  symbol: string;
  exchange: Exchange;
  tf: string;
  scenario: ReplayScenario;
  barCount?: number;
  nowMs?: number;
  tickOffset?: number;
}): CandleBar[] {
  const { symbol, exchange, tf, scenario } = params;
  const count = params.barCount ?? 150;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const tfSec =
    tf === "1m" ? 60 : tf === "15m" ? 900 : tf === "30m" ? 1800 : tf === "1h" ? 3600 : 300;
  const endAligned = Math.floor(nowSec / tfSec) * tfSec;
  const base = ANCHOR_STOCKS[symbol.toUpperCase()] ?? 1000;
  const exchangeOffset = exchange === "BSE" ? 1.0004 : 1.0;
  const rng = mulberry32(hashSeed(`${symbol}:${exchange}:${scenario}:${tf}`));

  const drift =
    scenario === "TREND_UP"
      ? 0.00028
      : scenario === "TREND_DOWN"
        ? -0.00028
        : scenario === "VOLATILE_REVERSAL"
          ? 0.00005
          : 0.0;
  const vol = scenario === "VOLATILE_REVERSAL" ? 0.0042 : scenario === "RANGEBOUND_CHOP" ? 0.0018 : 0.0026;

  let price = base * exchangeOffset * (1 + (rng() - 0.5) * 0.006);
  const bars: CandleBar[] = [];
  const total = count + (params.tickOffset ?? 0);
  for (let i = 0; i < total; i += 1) {
    const revFlip = scenario === "VOLATILE_REVERSAL" && i > total * 0.55 ? -0.0006 : 0;
    const step = (rng() - 0.5) * 2 * vol + drift + revFlip;
    const open = price;
    const close = Math.max(1, open * (1 + step));
    const wickUp = Math.abs((rng() - 0.1) * vol * 0.7) * open;
    const wickDn = Math.abs((rng() - 0.1) * vol * 0.7) * open;
    const high = Math.max(open, close) + wickUp;
    const low = Math.max(0.5, Math.min(open, close) - wickDn);
    const uCurve = 1.4 - 0.8 * Math.sin((Math.PI * (i % 75)) / 75);
    const volume = Math.round((80000 + rng() * 140000) * uCurve);
    bars.push({
      time: endAligned - (total - 1 - i) * tfSec,
      open: Math.round(open * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume,
    });
    price = close;
  }
  return bars.slice(-count);
}

export function buildQuoteFromBars(
  inst: InstrumentInfo,
  exchange: Exchange,
  bars: CandleBar[],
  source: DataSource,
  delayMinutes: number,
  stale: boolean,
): Quote {
  const last = bars[bars.length - 1]!;
  const first = bars[0]!;
  const prevClose = Math.round((ANCHOR_STOCKS[inst.symbol] ?? first.open) * 100) / 100;
  let high = -Infinity;
  let low = Infinity;
  let vol = 0;
  let pv = 0;
  for (const b of bars.slice(-75)) {
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
    vol += b.volume;
    pv += ((b.high + b.low + b.close) / 3) * b.volume;
  }
  const change = Math.round((last.close - prevClose) * 100) / 100;
  const pct = prevClose > 0 ? Math.round((change / prevClose) * 10000) / 100 : 0;
  return {
    symbol: inst.symbol,
    exchange,
    ltp: last.close,
    change,
    pct_change: pct,
    open: first.open,
    high: Math.round(high * 100) / 100,
    low: Math.round(low * 100) / 100,
    previous_close: prevClose,
    volume: vol,
    turnover: Math.round(pv),
    vwap: vol > 0 ? Math.round((pv / vol) * 100) / 100 : last.close,
    tick_size: 0.05,
    timestamp_ms: last.time * 1000,
    source,
    delay_minutes: delayMinutes,
    stale,
    is_fno: inst.is_fno,
    sector: inst.sector,
    company_name: inst.company_name,
  };
}

export function buildAnchoredIndexQuote(
  spec: { name: string; exchange: Exchange; pinned: boolean },
  scenario: ReplayScenario,
  nowMs: number,
  tickOffset: number,
): IndexQuote {
  const base = ANCHOR_INDICES[spec.name] ?? 25000;
  const rng = mulberry32(hashSeed(`IDX:${spec.name}:${scenario}:${tickOffset}`));
  const drift = scenario === "TREND_UP" ? 0.004 : scenario === "TREND_DOWN" ? -0.004 : 0.0008;
  const pctMove = (drift + (rng() - 0.5) * 0.004) * (spec.name === "INDIA VIX" ? -1 : 1);
  const last = Math.round(base * (1 + pctMove) * 100) / 100;
  const change = Math.round((last - base) * 100) / 100;
  return {
    name: spec.name,
    exchange: spec.exchange,
    last,
    change,
    pct_change: Math.round((change / base) * 10000) / 100,
    open: base,
    high: Math.round(Math.max(last, base) * 1.003 * 100) / 100,
    low: Math.round(Math.min(last, base) * 0.997 * 100) / 100,
    previous_close: base,
    year_high: null,
    year_low: null,
    pe: null,
    pb: null,
    dy: null,
    advances: null,
    declines: null,
    unchanged: null,
    timestamp_ms: nowMs,
    source: "HISTORICAL_REPLAY",
    delay_minutes: spec.exchange === "BSE" ? 15 : 0,
    pinned: spec.pinned,
  };
}

export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<Array<R | null>> {
  const results: Array<R | null> = new Array(items.length).fill(null);
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx;
      idx += 1;
      try {
        results[cur] = await worker(items[cur]!);
      } catch {
        results[cur] = null;
      }
    }
  });
  await Promise.all(runners);
  return results;
}
