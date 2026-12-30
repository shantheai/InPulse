import { Capacitor, CapacitorHttp } from "@capacitor/core";
import rawSnapshot from "./localEngine/fundamentalsSnapshot.json";
import type { CorporateNewsItem } from "./newsService";
import { resolveApiUrl, shouldUseLocalEngine } from "./serverConfig";

export type ValueVerdict =
  | "DEEP_VALUE"
  | "UNDERVALUED"
  | "FAIR_VALUE"
  | "EXPENSIVE"
  | "VALUE_TRAP";

export interface RawFundamentalRecord {
  symbol: string;
  companyName: string;
  sector: string;
  yahooSector: string | null;
  industry: string | null;
  summary: string | null;
  price: number | null;
  marketCapCr: number | null;
  bookValue: number | null;
  pb: number | null;
  trailingPe: number | null;
  forwardPe: number | null;
  eps: number | null;
  roePct: number | null;
  roaPct: number | null;
  rocePct: number | null;
  debtToEquity: number | null;
  currentRatio: number | null;
  operatingMarginPct: number | null;
  profitMarginPct: number | null;
  revenueGrowthPct: number | null;
  earningsGrowthPct: number | null;
  dividendYieldPct: number | null;
  freeCashFlowCr: number | null;
  targetMeanPrice: number | null;
  recommendationKey: string | null;
  numAnalysts: number | null;
  week52High: number | null;
  week52Low: number | null;
  beta: number | null;
  source: string;
  fetchedAt: string;
}

export interface FundamentalPillarScores {
  valuation: number; // 0-30
  quality: number; // 0-25
  health: number; // 0-20
  growth: number; // 0-15
  newsCatalyst: number; // 0-10
}

export interface AnalyzedFundamentalStock extends RawFundamentalRecord {
  isFinancial: boolean;
  workingCategory: string;
  fairValue: number | null;
  grahamNumber: number | null;
  marginOfSafetyPct: number | null;
  analystUpsidePct: number | null;
  drawdownFrom52wHighPct: number | null;
  valueScore: number; // 0-100
  pillars: FundamentalPillarScores;
  verdict: ValueVerdict;
  verdictLabel: string;
  strengths: string[];
  risks: string[];
  newsSentimentScore: number; // -1..+1
  newsItems: CorporateNewsItem[];
  newsSummary: string;
}

interface SnapshotEnvelope {
  fetchedAt: string;
  source: string;
  items: RawFundamentalRecord[];
}

const SNAPSHOT = rawSnapshot as SnapshotEnvelope;

export const FUNDAMENTALS_SNAPSHOT_META = {
  fetchedAt: SNAPSHOT.fetchedAt,
  source: SNAPSHOT.source,
  count: SNAPSHOT.items.length,
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function r1(v: number): number {
  return Math.round(v * 10) / 10;
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function isFinancialSector(sector: string, industry: string | null): boolean {
  const s = `${sector} ${industry ?? ""}`.toLowerCase();
  return /(bank|nbfc|financial service|insurance|credit|lending)/.test(s);
}

function sectorFairPb(sector: string, industry: string | null): number {
  const s = `${sector} ${industry ?? ""}`.toLowerCase();
  if (/(psu)/.test(s) && /(bank)/.test(s)) return 1.6;
  if (/(bank|nbfc|financial)/.test(s)) return 2.8;
  if (/(energy|oil|gas|power|utilit|metal|mining|coal|steel)/.test(s)) return 2.1;
  if (/(it|software|technology)/.test(s)) return 6.0;
  if (/(fmcg|consumer|durables|retailing|paint)/.test(s)) return 9.0;
  if (/(pharma|health)/.test(s)) return 4.2;
  if (/(auto)/.test(s)) return 3.6;
  if (/(cement|infra|capital goods|defence|port)/.test(s)) return 3.8;
  return 3.0;
}

function sectorFairPe(sector: string, industry: string | null): number {
  const s = `${sector} ${industry ?? ""}`.toLowerCase();
  if (/(psu)/.test(s) && /(bank)/.test(s)) return 11;
  if (/(bank|nbfc|financial)/.test(s)) return 19;
  if (/(energy|oil|gas|power|utilit|metal|mining|coal|steel)/.test(s)) return 15;
  if (/(it|software|technology)/.test(s)) return 24;
  if (/(fmcg|consumer|durables|retailing|paint)/.test(s)) return 42;
  if (/(pharma|health)/.test(s)) return 28;
  if (/(auto)/.test(s)) return 22;
  if (/(cement|infra|capital goods|defence|port)/.test(s)) return 28;
  return 22;
}

function computeNewsCatalyst(
  symbol: string,
  allNews: CorporateNewsItem[],
): { score: number; sentimentScore: number; items: CorporateNewsItem[]; summary: string } {
  const matched = allNews.filter((n) => n.matchedSymbols.includes(symbol));
  if (matched.length === 0) {
    return {
      score: 5,
      sentimentScore: 0,
      items: [],
      summary: "No major breaking catalyst in recent 7d news window.",
    };
  }
  let weighted = 0;
  let wSum = 0;
  for (const n of matched.slice(0, 6)) {
    const wt = Math.max(0.4, n.impactScore / 80);
    const dir = n.sentiment === "BULLISH" ? 1 : n.sentiment === "BEARISH" ? -1 : 0;
    weighted += dir * wt;
    wSum += wt;
  }
  const sentimentScore = wSum > 0 ? clamp(weighted / wSum, -1, 1) : 0;
  const score = Math.round(clamp(5 + sentimentScore * 4.5, 0, 10));
  const top = matched[0]!;
  const summary =
    top.dealValueLabel !== null
      ? `${top.category.replace(/_/g, " ")} (${top.dealValueLabel}): ${top.title.slice(0, 90)}`
      : `${top.category.replace(/_/g, " ")}: ${top.title.slice(0, 95)}`;
  return {
    score,
    sentimentScore: r2(sentimentScore),
    items: matched.slice(0, 4),
    summary,
  };
}

export function analyzeFundamentalStock(
  raw: RawFundamentalRecord,
  allNews: CorporateNewsItem[] = [],
  liveLtp?: number | null,
): AnalyzedFundamentalStock {
  const price = liveLtp && liveLtp > 0 ? liveLtp : raw.price;
  const bv = raw.bookValue;
  const pb = price && bv && bv > 0 ? r2(price / bv) : raw.pb;
  const isFinancial = isFinancialSector(raw.sector, raw.industry);
  const fairPb = sectorFairPb(raw.sector, raw.industry);
  const fairPe = sectorFairPe(raw.sector, raw.industry);

  // Intrinsic / Fair Value estimation (Graham Number for non-financials; Fair P/B & P/E blend for banks/NBFCs)
  const grahamNumber =
    raw.eps !== null && raw.eps > 0 && bv !== null && bv > 0
      ? r2(Math.sqrt(22.5 * raw.eps * bv))
      : null;

  const fairEstimates: number[] = [];
  if (bv !== null && bv > 0) fairEstimates.push(bv * fairPb);
  if (raw.eps !== null && raw.eps > 0) fairEstimates.push(raw.eps * fairPe);
  if (!isFinancial && grahamNumber !== null) fairEstimates.push(grahamNumber);
  if (raw.targetMeanPrice !== null && raw.targetMeanPrice > 0) fairEstimates.push(raw.targetMeanPrice);
  const fairValue =
    fairEstimates.length > 0
      ? r2(fairEstimates.reduce((a, b) => a + b, 0) / fairEstimates.length)
      : null;

  const marginOfSafetyPct =
    fairValue !== null && price !== null && fairValue > 0
      ? r1(((fairValue - price) / fairValue) * 100)
      : null;

  const analystUpsidePct =
    raw.targetMeanPrice !== null && price !== null && price > 0
      ? r1(((raw.targetMeanPrice - price) / price) * 100)
      : null;

  const drawdownFrom52wHighPct =
    raw.week52High !== null && price !== null && raw.week52High > 0
      ? r1(((price - raw.week52High) / raw.week52High) * 100)
      : null;

  // --- Pillar 1: Valuation (0 - 30) ---
  let valScore = 10;
  if (pb !== null && pb > 0) {
    const pbRatio = pb / fairPb;
    if (pbRatio <= 0.55) valScore += 10;
    else if (pbRatio <= 0.78) valScore += 8;
    else if (pbRatio <= 0.98) valScore += 5;
    else if (pbRatio <= 1.25) valScore += 2;
    else valScore -= 3;
  }
  const activePe = raw.forwardPe && raw.forwardPe > 0 ? raw.forwardPe : raw.trailingPe;
  if (activePe !== null && activePe > 0) {
    const peRatio = activePe / fairPe;
    if (peRatio <= 0.65) valScore += 8;
    else if (peRatio <= 0.88) valScore += 5;
    else if (peRatio <= 1.05) valScore += 2;
    else if (peRatio > 1.45) valScore -= 3;
  } else if (raw.trailingPe !== null && raw.trailingPe <= 0) {
    valScore -= 4;
  }
  if (analystUpsidePct !== null) {
    if (analystUpsidePct >= 25) valScore += 5;
    else if (analystUpsidePct >= 14) valScore += 3;
    else if (analystUpsidePct < -5) valScore -= 3;
  }
  if (drawdownFrom52wHighPct !== null && drawdownFrom52wHighPct <= -15) {
    valScore += 2; // pullback discount
  }
  const valuation = Math.round(clamp(valScore, 0, 30));

  // --- Pillar 2: Quality & Profitability (0 - 25) ---
  let qualScore = 8;
  const roe = raw.roePct;
  if (roe !== null) {
    if (roe >= 22) qualScore += 10;
    else if (roe >= 15) qualScore += 7;
    else if (roe >= 11) qualScore += 4;
    else if (roe < 4) qualScore -= 5;
  }
  if (raw.rocePct !== null) {
    if (raw.rocePct >= 20) qualScore += 4;
    else if (raw.rocePct >= 13) qualScore += 2;
  } else if (raw.roaPct !== null) {
    if (isFinancial ? raw.roaPct >= 1.4 : raw.roaPct >= 8) qualScore += 4;
    else if (isFinancial ? raw.roaPct >= 1.0 : raw.roaPct >= 4) qualScore += 2;
  }
  if (raw.operatingMarginPct !== null) {
    if (raw.operatingMarginPct >= 20) qualScore += 3;
    else if (raw.operatingMarginPct >= 11) qualScore += 1;
    else if (raw.operatingMarginPct < 0) qualScore -= 3;
  }
  const quality = Math.round(clamp(qualScore, 0, 25));

  // --- Pillar 3: Financial Health (0 - 20) ---
  let healthScore = isFinancial ? 13 : 10;
  if (!isFinancial) {
    if (raw.debtToEquity !== null) {
      if (raw.debtToEquity <= 25) healthScore += 6;
      else if (raw.debtToEquity <= 60) healthScore += 3;
      else if (raw.debtToEquity >= 150) healthScore -= 4;
    }
    if (raw.currentRatio !== null) {
      if (raw.currentRatio >= 1.5) healthScore += 2;
      else if (raw.currentRatio < 0.9) healthScore -= 2;
    }
    if (raw.freeCashFlowCr !== null) {
      if (raw.freeCashFlowCr > 0) healthScore += 2;
      else healthScore -= 2;
    }
  } else {
    if (raw.roaPct !== null && raw.roaPct >= 1.2) healthScore += 4;
    else if (raw.roaPct !== null && raw.roaPct < 0.6) healthScore -= 3;
    if (raw.profitMarginPct !== null && raw.profitMarginPct >= 20) healthScore += 2;
  }
  if (raw.dividendYieldPct !== null && raw.dividendYieldPct >= 1.5) {
    healthScore += 2;
  }
  const health = Math.round(clamp(healthScore, 0, 20));

  // --- Pillar 4: Growth Momentum (0 - 15) ---
  let growthScore = 6;
  if (raw.revenueGrowthPct !== null) {
    if (raw.revenueGrowthPct >= 15) growthScore += 4;
    else if (raw.revenueGrowthPct >= 7) growthScore += 2;
    else if (raw.revenueGrowthPct < 0) growthScore -= 2;
  }
  if (raw.earningsGrowthPct !== null) {
    if (raw.earningsGrowthPct >= 18) growthScore += 4;
    else if (raw.earningsGrowthPct >= 8) growthScore += 2;
    else if (raw.earningsGrowthPct < -5) growthScore -= 3;
  }
  if (raw.forwardPe !== null && raw.trailingPe !== null && raw.forwardPe > 0 && raw.forwardPe < raw.trailingPe * 0.9) {
    growthScore += 2; // expected earnings expansion
  }
  const growth = Math.round(clamp(growthScore, 0, 15));

  // --- Pillar 5: News & Catalysts (0 - 10) ---
  const newsInfo = computeNewsCatalyst(raw.symbol, allNews);
  const valueScore = clamp(valuation + quality + health + growth + newsInfo.score, 0, 100);

  // Value trap guard: low P/B with negative/very weak ROE or shrinking earnings!
  const isTrap =
    (roe !== null && roe < 4) &&
    (raw.earningsGrowthPct === null || raw.earningsGrowthPct < 5) &&
    (pb !== null && pb < 1.8);

  let verdict: ValueVerdict = "FAIR_VALUE";
  let verdictLabel = "FAIR VALUE";
  if (isTrap) {
    verdict = "VALUE_TRAP";
    verdictLabel = "VALUE TRAP RISK";
  } else if (valueScore >= 75 && (marginOfSafetyPct ?? 0) >= 12) {
    verdict = "DEEP_VALUE";
    verdictLabel = "DEEP VALUE";
  } else if ((valueScore >= 64 && (marginOfSafetyPct ?? 0) >= 0) || ((marginOfSafetyPct ?? 0) >= 15 && valueScore >= 58)) {
    verdict = "UNDERVALUED";
    verdictLabel = "UNDERVALUED";
  } else if (valueScore >= 64 && (marginOfSafetyPct ?? 0) < 0) {
    verdict = "FAIR_VALUE";
    verdictLabel = "QUALITY · WAIT DIP";
  } else if (valueScore < 48 || ((marginOfSafetyPct ?? 0) <= -18)) {
    verdict = "EXPENSIVE";
    verdictLabel = "EXPENSIVE / WAIT";
  }

  // Strengths & Risks bullets (strictly derived from real numbers!)
  const strengths: string[] = [];
  const risks: string[] = [];
  if (pb !== null && pb < 1.0) strengths.push(`Trading below book value (P/B ${pb.toFixed(2)}x, BV ₹${bv?.toFixed(0)})`);
  else if (pb !== null && pb <= fairPb * 0.8) strengths.push(`Discounted P/B ${pb.toFixed(2)}x vs ~${fairPb.toFixed(1)}x sector norm`);
  else if (pb !== null && pb > fairPb * 1.4) risks.push(`Rich P/B ${pb.toFixed(2)}x above ~${fairPb.toFixed(1)}x sector norm`);

  if (roe !== null && roe >= 16) strengths.push(`Strong ROE of ${roe.toFixed(1)}% shows efficient capital use`);
  else if (roe !== null && roe < 8) risks.push(`Muted/weak ROE of ${roe.toFixed(1)}% caps compounding`);

  if (raw.rocePct !== null && raw.rocePct >= 18) strengths.push(`High ROCE of ${raw.rocePct.toFixed(1)}%`);
  if (!isFinancial && raw.debtToEquity !== null && raw.debtToEquity <= 30) {
    strengths.push(`Conservative balance sheet (D/E ${raw.debtToEquity.toFixed(1)}%)`);
  } else if (!isFinancial && raw.debtToEquity !== null && raw.debtToEquity >= 120) {
    risks.push(`Elevated leverage (D/E ${raw.debtToEquity.toFixed(0)}%)`);
  }

  if (raw.earningsGrowthPct !== null && raw.earningsGrowthPct >= 15) {
    strengths.push(`Earnings growing +${raw.earningsGrowthPct.toFixed(1)}% YoY`);
  } else if (raw.earningsGrowthPct !== null && raw.earningsGrowthPct < -5) {
    risks.push(`Earnings contracting (${raw.earningsGrowthPct.toFixed(1)}% YoY)`);
  }

  if (raw.dividendYieldPct !== null && raw.dividendYieldPct >= 1.5) {
    strengths.push(`Healthy dividend yield (${raw.dividendYieldPct.toFixed(2)}%)`);
  }
  if (analystUpsidePct !== null && analystUpsidePct >= 15) {
    strengths.push(`Street target ₹${raw.targetMeanPrice?.toFixed(0)} implies +${analystUpsidePct.toFixed(1)}% upside`);
  } else if (analystUpsidePct !== null && analystUpsidePct < 0) {
    risks.push(`Trading above consensus target ₹${raw.targetMeanPrice?.toFixed(0)}`);
  }
  if (isTrap) {
    risks.unshift("Low P/B alone does not mean cheap — weak ROE/earnings signal potential value trap");
  }
  if (newsInfo.sentimentScore > 0.25 && newsInfo.items[0]) {
    strengths.push(`Positive catalyst: ${newsInfo.items[0].category.replace(/_/g, " ")}`);
  } else if (newsInfo.sentimentScore < -0.25 && newsInfo.items[0]) {
    risks.push(`Bearish headline risk: ${newsInfo.items[0].category.replace(/_/g, " ")}`);
  }

  const workingCategory = raw.industry
    ? `${raw.sector} · ${raw.industry}`
    : raw.sector;

  return {
    ...raw,
    price,
    pb,
    isFinancial,
    workingCategory,
    fairValue,
    grahamNumber,
    marginOfSafetyPct,
    analystUpsidePct,
    drawdownFrom52wHighPct,
    valueScore,
    pillars: {
      valuation,
      quality,
      health,
      growth,
      newsCatalyst: newsInfo.score,
    },
    verdict,
    verdictLabel,
    strengths: strengths.slice(0, 4),
    risks: risks.slice(0, 4),
    newsSentimentScore: newsInfo.sentimentScore,
    newsItems: newsInfo.items,
    newsSummary: newsInfo.summary,
  };
}

export function getSnapshotFundamentals(
  allNews: CorporateNewsItem[] = [],
  priceBySymbol?: Map<string, number>,
): AnalyzedFundamentalStock[] {
  return SNAPSHOT.items
    .map((item) => analyzeFundamentalStock(item, allNews, priceBySymbol?.get(item.symbol) ?? null))
    .sort((a, b) => b.valueScore - a.valueScore);
}

export function getFundamentalForSymbol(
  symbol: string,
  allNews: CorporateNewsItem[] = [],
  liveLtp?: number | null,
): AnalyzedFundamentalStock | null {
  const clean = symbol.toUpperCase();
  const found = SNAPSHOT.items.find((item) => item.symbol === clean);
  if (!found) return null;
  return analyzeFundamentalStock(found, allNews, liveLtp);
}

/** Live refresh via backend API when available; gracefully falls back to bundled real snapshot. */
export async function loadFundamentalsLiveOrSnapshot(
  allNews: CorporateNewsItem[] = [],
  priceBySymbol?: Map<string, number>,
  forceRefresh = false,
): Promise<{
  items: AnalyzedFundamentalStock[];
  fetchedAt: string;
  sourceLabel: string;
}> {
  if (!shouldUseLocalEngine() && !Capacitor.isNativePlatform()) {
    try {
      const url = resolveApiUrl(`/api/fundamentals${forceRefresh ? "?refresh=1" : ""}`);
      const res = await fetch(url);
      if (res.ok) {
        const json = (await res.json()) as { items?: RawFundamentalRecord[]; fetched_at?: string };
        if (Array.isArray(json.items) && json.items.length > 0) {
          const analyzed = json.items
            .map((r) => analyzeFundamentalStock(r, allNews, priceBySymbol?.get(r.symbol) ?? null))
            .sort((a, b) => b.valueScore - a.valueScore);
          return {
            items: analyzed,
            fetchedAt: json.fetched_at ?? new Date().toISOString(),
            sourceLabel: "Live Yahoo + Screener (Backend)",
          };
        }
      }
    } catch {
      // Fall back to real bundled snapshot cleanly
    }
  }
  return {
    items: getSnapshotFundamentals(allNews, priceBySymbol),
    fetchedAt: SNAPSHOT.fetchedAt,
    sourceLabel: "Real Yahoo + Screener Snapshot",
  };
}

/** Fetch live fundamentals for ANY of the 2,669 NSE stocks on demand via backend or CapacitorHttp. */
export async function fetchSingleStockFundamental(
  symbol: string,
  allNews: CorporateNewsItem[] = [],
  liveLtp?: number | null,
): Promise<AnalyzedFundamentalStock | null> {
  const clean = symbol.trim().toUpperCase();
  // First try backend endpoint (works on web & connected mode without CORS)
  if (!shouldUseLocalEngine() || !Capacitor.isNativePlatform()) {
    try {
      const res = await fetch(resolveApiUrl(`/api/fundamentals/${encodeURIComponent(clean)}`));
      if (res.ok) {
        const raw = (await res.json()) as RawFundamentalRecord;
        if (raw && raw.symbol) return analyzeFundamentalStock(raw, allNews, liveLtp);
      }
    } catch {
      // fall through
    }
  }

  // On Android APK, try native Screener.in public page scrape (zero CORS, zero API key!)
  if (Capacitor.isNativePlatform()) {
    try {
      const sUrl = `https://www.screener.in/company/${encodeURIComponent(clean)}/consolidated/`;
      const resp = await CapacitorHttp.get({
        url: sUrl,
        headers: {
          "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
        },
        connectTimeout: 8000,
        readTimeout: 8000,
      });
      if (resp.status >= 200 && resp.status < 300 && typeof resp.data === "string") {
        const html = resp.data;
        const grabNum = (label: string): number | null => {
          const m = html.match(new RegExp(`${label}\\s*<\\/span>\\s*<span[^>]*>[₹\\s]*<span class="number">([-\\d.,]+)`, "i"));
          if (!m || !m[1]) return null;
          const v = Number(m[1].replace(/,/g, ""));
          return Number.isFinite(v) ? v : null;
        };
        const price = grabNum("Current Price") ?? liveLtp ?? null;
        const bv = grabNum("Book Value");
        const pe = grabNum("Stock P/E");
        const roe = grabNum("ROE");
        const roce = grabNum("ROCE");
        const divY = grabNum("Dividend Yield");
        const mcap = grabNum("Market Cap");
        const secMatches = Array.from(html.matchAll(/title="(?:Broad Sector|Sector|Industry)"[^>]*>\s*([^<]+)/g));
        const sec = secMatches[0]?.[1]?.trim().replace(/&amp;/g, "&") ?? "NSE Equity";
        const ind = secMatches[1]?.[1]?.trim().replace(/&amp;/g, "&") ?? null;
        if (price !== null || bv !== null) {
          const raw: RawFundamentalRecord = {
            symbol: clean,
            companyName: clean,
            sector: sec,
            yahooSector: sec,
            industry: ind,
            summary: null,
            price,
            marketCapCr: mcap,
            bookValue: bv,
            pb: price && bv && bv > 0 ? r2(price / bv) : null,
            trailingPe: pe,
            forwardPe: null,
            eps: price && pe && pe > 0 ? r2(price / pe) : null,
            roePct: roe,
            roaPct: null,
            rocePct: roce,
            debtToEquity: null,
            currentRatio: null,
            operatingMarginPct: null,
            profitMarginPct: null,
            revenueGrowthPct: null,
            earningsGrowthPct: null,
            dividendYieldPct: divY,
            freeCashFlowCr: null,
            targetMeanPrice: null,
            recommendationKey: null,
            numAnalysts: null,
            week52High: null,
            week52Low: null,
            beta: null,
            source: "SCREENER_LIVE_NATIVE",
            fetchedAt: new Date().toISOString(),
          };
          return analyzeFundamentalStock(raw, allNews, liveLtp);
        }
      }
    } catch {
      // Fall back to snapshot cleanly
    }
  }

  return getFundamentalForSymbol(clean, allNews, liveLtp);
}
