import { Capacitor, CapacitorHttp } from "@capacitor/core";
import type { InstrumentInfo } from "../types/contracts";
import { resolveApiUrl, shouldUseLocalEngine } from "./serverConfig";

export type NewsCategory =
  | "ORDER_WIN"
  | "M_AND_A"
  | "RESULTS"
  | "BLOCK_DEAL"
  | "IPO"
  | "REGULATORY"
  | "DIVIDEND_BONUS"
  | "EXPANSION"
  | "ANALYST"
  | "MARKET";

export interface CorporateNewsItem {
  id: string;
  title: string;
  source: string;
  url: string;
  publishedAt: string;
  publishedMs: number;
  category: NewsCategory;
  impactScore: number;
  sentiment: "BULLISH" | "BEARISH" | "NEUTRAL";
  dealValueLabel: string | null;
  dealValueCr: number;
  matchedSymbols: string[];
}

const BROWSER_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const NEWS_FEEDS: ReadonlyArray<{ name: string; url: string }> = [
  {
    name: "Order Wins & Contracts",
    url: 'https://news.google.com/rss/search?q=(%22order+win%22+OR+%22bagged+order%22+OR+%22bags+order%22+OR+%22contract+worth%22+OR+%22L1+bidder%22+OR+%22LOA%22)+India+stock+crore+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    name: "M&A & Acquisitions",
    url: 'https://news.google.com/rss/search?q=(%22acquires%22+OR+%22acquisition%22+OR+%22merger%22+OR+%22demerger%22+OR+%22stake+sale%22+OR+%22joint+venture%22)+NSE+BSE+crore+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    name: "Results & Corporate Actions",
    url: 'https://news.google.com/rss/search?q=(%22Q3+results%22+OR+%22profit+jumps%22+OR+%22buyback%22+OR+%22bonus+issue%22+OR+%22stock+split%22+OR+%22dividend%22)+NSE+BSE+shares+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    name: "Deals, USFDA & Upgrades",
    url: 'https://news.google.com/rss/search?q=(%22block+deal%22+OR+%22bulk+deal%22+OR+%22USFDA%22+OR+%22capacity+expansion%22+OR+%22target+price%22+OR+%22upgrade%22)+NSE+BSE+shares+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    name: "IPOs, Insider & SAST Deals",
    url: 'https://news.google.com/rss/search?q=(%22IPO%22+OR+%22listing+gains%22+OR+%22SAST%22+OR+%22insider+trading%22+OR+%22promoter+buys%22+OR+%22DRHP%22)+NSE+BSE+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    name: "Economic Times Stocks",
    url: "https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms",
  },
];

// High-recognition Indian market aliases for ticker extraction beyond the 43-stock base list
const EXTRA_COMPANY_MAP: ReadonlyArray<{ symbol: string; patterns: string[] }> = [
  { symbol: "HAL", patterns: ["hindustan aeronautics"] },
  { symbol: "BEL", patterns: ["bharat electronics"] },
  { symbol: "LT", patterns: ["larsen & toubro", "larsen and toubro", "l&t "] },
  { symbol: "RELIANCE", patterns: ["reliance industries", "jio platforms"] },
  { symbol: "TCS", patterns: ["tata consultancy"] },
  { symbol: "INFY", patterns: ["infosys"] },
  { symbol: "HDFCBANK", patterns: ["hdfc bank"] },
  { symbol: "ICICIBANK", patterns: ["icici bank"] },
  { symbol: "SBIN", patterns: ["state bank of india", "sbi "] },
  { symbol: "TMPV", patterns: ["tata motors"] },
  { symbol: "SUNPHARMA", patterns: ["sun pharma"] },
  { symbol: "ADANIPORTS", patterns: ["adani ports"] },
  { symbol: "ADANIENT", patterns: ["adani enterprises"] },
  { symbol: "BHARTIARTL", patterns: ["bharti airtel", "airtel"] },
  { symbol: "ONGC", patterns: ["ongc"] },
  { symbol: "NTPC", patterns: ["ntpc"] },
  { symbol: "INDIGO", patterns: ["indigo", "interglobe aviation"] },
  { symbol: "M&M", patterns: ["mahindra & mahindra", "mahindra and mahindra"] },
  { symbol: "JSWSTEEL", patterns: ["jsw steel"] },
  { symbol: "TATASTEEL", patterns: ["tata steel"] },
  { symbol: "WIPRO", patterns: ["wipro"] },
  { symbol: "HCLTECH", patterns: ["hcltech", "hcl tech"] },
  { symbol: "TECHM", patterns: ["tech mahindra"] },
  { symbol: "TITAN", patterns: ["titan company"] },
  { symbol: "BAJFINANCE", patterns: ["bajaj finance"] },
  { symbol: "ITC", patterns: ["itc "] },
  { symbol: "CIPLA", patterns: ["cipla"] },
  { symbol: "DRREDDY", patterns: ["dr reddy", "dr. reddy"] },
  { symbol: "ETERNAL", patterns: ["zomato", "eternal"] },
];

function extractDealValue(text: string): { label: string | null; cr: number } {
  const crMatch = text.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)\s*(?:lakh\s+crore|crore|cr\b)/i);
  if (crMatch) {
    const num = Number((crMatch[1] ?? "0").replace(/,/g, ""));
    const isLakh = /lakh\s+crore/i.test(crMatch[0]);
    const cr = Number.isFinite(num) ? (isLakh ? num * 100000 : num) : 0;
    if (cr > 0) {
      return {
        label: isLakh ? `₹${crMatch[1]}L Cr` : `₹${crMatch[1]} Cr`,
        cr,
      };
    }
  }
  const usdMatch = text.match(/\$\s*([\d,]+(?:\.\d+)?)\s*(billion|bn|million|mn)/i);
  if (usdMatch) {
    const num = Number((usdMatch[1] ?? "0").replace(/,/g, ""));
    const unit = (usdMatch[2] ?? "").toLowerCase();
    const isBn = unit.startsWith("b");
    const cr = Number.isFinite(num) ? (isBn ? num * 8400 : num * 8.4) : 0;
    if (cr > 0) {
      return {
        label: `$${usdMatch[1]} ${isBn ? "Bn" : "Mn"}`,
        cr,
      };
    }
  }
  return { label: null, cr: 0 };
}

function classifyNews(title: string): {
  category: NewsCategory;
  sentiment: CorporateNewsItem["sentiment"];
  baseImpact: number;
} {
  const t = title.toLowerCase();
  let category: NewsCategory = "MARKET";
  let baseImpact = 42;

  if (/(order win|bagged|bags order|contract worth|l1 bidder|letter of award|\bloa\b|secures order|wins order|mega order)/.test(t)) {
    category = "ORDER_WIN";
    baseImpact = 78;
  } else if (/(acquir|acquisition|merger|demerger|stake sale|stake buy|joint venture|buyout|takeover|amalgamation)/.test(t)) {
    category = "M_AND_A";
    baseImpact = 80;
  } else if (/(block deal|bulk deal|promoter buy|promoter sell|fii buys|fii sells|insider trad|sast)/.test(t)) {
    category = "BLOCK_DEAL";
    baseImpact = 72;
  } else if (/(\bipo\b|drhp|rhp|listing gains|allotment|price band|gmp\b|mainboard ipo|sme ipo)/.test(t)) {
    category = "IPO";
    baseImpact = 66;
  } else if (/(usfda|sebi|rbi|penalty|ban|approval|clearance|warning letter|inspection|litigation)/.test(t)) {
    category = "REGULATORY";
    baseImpact = 76;
  } else if (/(buyback|bonus issue|stock split|dividend|rights issue|qip|fund raise)/.test(t)) {
    category = "DIVIDEND_BONUS";
    baseImpact = 68;
  } else if (/(q[1-4]\s*(results|profit|earnings)|profit jumps|profit surges|profit falls|revenue rises|net profit|guidance)/.test(t)) {
    category = "RESULTS";
    baseImpact = 72;
  } else if (/(capacity expansion|new plant|capex|commissioning|greenfield|mou signed|data cent)/.test(t)) {
    category = "EXPANSION";
    baseImpact = 65;
  } else if (/(target price|upgrade|downgrade|buy call|sell call|outperform|brokerage|initiated coverage)/.test(t)) {
    category = "ANALYST";
    baseImpact = 58;
  }

  let sentiment: CorporateNewsItem["sentiment"] = "NEUTRAL";
  const bullHits = /(surge|rise|jump|gain|win|bagged|secures|approval|clearance|upgrade|buyback|bonus|expansion|record|beat|strong|rally|bullish|acquire)/.test(t);
  const bearHits = /(fall|drop|plunge|slip|slump|penalty|warning letter|loss|downgrade|miss|fraud|probe|raid|ban|weak|bearish|sell-off|exit)/.test(t);
  if (bullHits && !bearHits) sentiment = "BULLISH";
  else if (bearHits && !bullHits) sentiment = "BEARISH";

  return { category, sentiment, baseImpact };
}

function matchSymbols(title: string, universe: InstrumentInfo[]): string[] {
  const lower = ` ${title.toLowerCase()} `;
  const found = new Set<string>();
  for (const item of EXTRA_COMPANY_MAP) {
    if (item.patterns.some((p) => lower.includes(p))) {
      found.add(item.symbol);
    }
  }
  for (const u of universe) {
    const cleanName = u.company_name
      .toLowerCase()
      .replace(/\b(ltd\.?|limited|industries|india|corp\.?|company|corporation)\b/g, "")
      .trim();
    if (cleanName.length >= 5 && lower.includes(cleanName)) {
      found.add(u.symbol);
    }
    const symLower = u.symbol.toLowerCase();
    if (symLower.length >= 4 && new RegExp(`\\b${symLower}\\b`).test(lower)) {
      found.add(u.symbol);
    }
  }
  return Array.from(found).slice(0, 3);
}

function safeHttpsUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // Invalid URL rejected safely
  }
  return "https://news.google.com";
}

function parseRssXml(xmlText: string, fallbackSource: string, universe: InstrumentInfo[]): CorporateNewsItem[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, "text/xml");
  const nodes = Array.from(doc.querySelectorAll("item"));
  const out: CorporateNewsItem[] = [];

  for (const node of nodes.slice(0, 18)) {
    const rawTitle = node.querySelector("title")?.textContent?.trim() ?? "";
    if (!rawTitle) continue;
    const link = safeHttpsUrl(node.querySelector("link")?.textContent ?? "");
    const pubDate = node.querySelector("pubDate")?.textContent?.trim() ?? "";
    const parsedMs = pubDate ? Date.parse(pubDate) : Date.now();
    const publishedMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();

    let source = node.querySelector("source")?.textContent?.trim() ?? fallbackSource;
    let title = rawTitle;
    const dashIdx = rawTitle.lastIndexOf(" - ");
    if (dashIdx > 25 && rawTitle.length - dashIdx < 42) {
      source = rawTitle.slice(dashIdx + 3).trim() || source;
      title = rawTitle.slice(0, dashIdx).trim();
    }

    const { label: dealValueLabel, cr: dealValueCr } = extractDealValue(title);
    const { category, sentiment, baseImpact } = classifyNews(title);
    const valueBoost = dealValueCr >= 5000 ? 18 : dealValueCr >= 1000 ? 14 : dealValueCr >= 250 ? 9 : dealValueCr > 0 ? 5 : 0;
    const matchedSymbols = matchSymbols(title, universe);
    const impactScore = Math.min(99, baseImpact + valueBoost + (matchedSymbols.length > 0 ? 5 : 0));

    out.push({
      id: `${publishedMs}-${title.slice(0, 32).replace(/\W+/g, "")}`,
      title,
      source,
      url: link,
      publishedAt: new Date(publishedMs).toISOString(),
      publishedMs,
      category,
      impactScore,
      sentiment,
      dealValueLabel,
      dealValueCr,
      matchedSymbols,
    });
  }
  return out;
}

async function fetchXmlText(url: string, timeoutMs = 9000): Promise<string> {
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.get({
      url,
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/rss+xml,application/xml,text/xml,*/*",
      },
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    return typeof res.data === "string" ? res.data : String(res.data ?? "");
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    window.clearTimeout(timer);
  }
}

let cachedFeed: { fetchedAt: number; items: CorporateNewsItem[] } | null = null;

export async function fetchHighValueNews(
  universe: InstrumentInfo[],
  force = false,
): Promise<{ items: CorporateNewsItem[]; fetchedAtMs: number; sourceLabel: string }> {
  const now = Date.now();
  if (!force && cachedFeed && now - cachedFeed.fetchedAt < 3 * 60 * 1000 && cachedFeed.items.length > 0) {
    return { items: cachedFeed.items, fetchedAtMs: cachedFeed.fetchedAt, sourceLabel: "Cached Live RSS" };
  }

  // On web / connected backend deployments, prefer server-side /api/news to avoid browser CORS.
  if (!shouldUseLocalEngine() && !Capacitor.isNativePlatform()) {
    try {
      const res = await fetch(resolveApiUrl(`/api/news${force ? "?refresh=1" : ""}`));
      if (res.ok) {
        const json = (await res.json()) as { items?: CorporateNewsItem[]; fetched_at_ms?: number };
        if (Array.isArray(json.items) && json.items.length > 0) {
          cachedFeed = { fetchedAt: json.fetched_at_ms ?? now, items: json.items };
          return { items: json.items, fetchedAtMs: cachedFeed.fetchedAt, sourceLabel: "Live RSS (Backend)" };
        }
      }
    } catch {
      // Fall through to empty honestly if backend route unreachable
    }
  }

  const results = await Promise.allSettled(
    NEWS_FEEDS.map(async (f) => {
      const xml = await fetchXmlText(f.url);
      return parseRssXml(xml, f.name, universe);
    }),
  );

  const seen = new Set<string>();
  const combined: CorporateNewsItem[] = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const item of r.value) {
      const key = item.title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 48);
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(item);
    }
  }

  combined.sort((a, b) => b.impactScore - a.impactScore || b.publishedMs - a.publishedMs);
  if (combined.length > 0) {
    cachedFeed = { fetchedAt: now, items: combined.slice(0, 80) };
  }
  return {
    items: combined.slice(0, 80),
    fetchedAtMs: now,
    sourceLabel: Capacitor.isNativePlatform() ? "Live RSS (Native)" : "Live RSS",
  };
}

export async function fetchStockNews(
  symbol: string,
  companyName: string,
  universe: InstrumentInfo[],
): Promise<CorporateNewsItem[]> {
  const q = encodeURIComponent(`"${companyName || symbol}" OR "${symbol}" NSE BSE stock`);
  const url = `https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`;
  const xml = await fetchXmlText(url);
  return parseRssXml(xml, "Google News", universe)
    .sort((a, b) => b.publishedMs - a.publishedMs)
    .slice(0, 15);
}

export function relativeTimeLabel(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
