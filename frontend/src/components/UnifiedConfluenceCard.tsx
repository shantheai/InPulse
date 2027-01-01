import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  FileText,
  Send,
  ShoppingCart,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import type { CandleBar, Exchange, IndicatorSeries, OverlaySeries, TradeSetup } from "../types/contracts";
import {
  answerStockQuestion,
  computeUnifiedConfluence,
  confluenceToTradeSetup,
  loadStockNote,
  saveStockNote,
  THESIS_TAGS,
} from "../lib/proCopilotEngine";
import { getSnapshotFundamentals } from "../lib/fundamentalsEngine";
import { formatPrice } from "../lib/format";

interface UnifiedConfluenceCardProps {
  symbol: string;
  exchange: Exchange;
  timeframe: string;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  capital?: number;
  riskPct?: number;
  onPaperTrade: (setup: TradeSetup) => void;
}

const QUICK_PROMPTS = [
  "Should I buy or wait?",
  "Key SL, entry & targets?",
  "Is it undervalued?",
  "Pattern & MTF check?",
] as const;

export function UnifiedConfluenceCard({
  symbol,
  exchange,
  timeframe,
  bars,
  overlays,
  indicators,
  capital,
  riskPct,
  onPaperTrade,
}: UnifiedConfluenceCardProps) {
  const [copied, setCopied] = useState(false);
  const [activeDrawer, setActiveDrawer] = useState<"NONE" | "COPILOT" | "NOTES">("NONE");
  const [question, setQuestion] = useState("");
  const [qaHistory, setQaHistory] = useState<Array<{ q: string; a: string }>>([]);
  const [noteText, setNoteText] = useState("");
  const [noteTags, setNoteTags] = useState<string[]>([]);
  const [noteSaved, setNoteSaved] = useState(false);

  // Load persisted notes when symbol changes
  useEffect(() => {
    const n = loadStockNote(symbol);
    setNoteText(n.text);
    setNoteTags(n.tags);
    setNoteSaved(false);
    setQaHistory([]);
  }, [symbol]);

  const fundamental = useMemo(
    () => getSnapshotFundamentals([]).find((f) => f.symbol === symbol) ?? null,
    [symbol],
  );

  const conf = useMemo(
    () =>
      computeUnifiedConfluence({
        symbol,
        exchange,
        timeframe,
        bars,
        overlays,
        indicators,
        fundamental,
        capital,
        riskPct,
      }),
    [symbol, exchange, timeframe, bars, overlays, indicators, fundamental, capital, riskPct],
  );

  if (!conf) return null;

  const tone =
    conf.verdict === "STRONG_BUY" || conf.verdict === "BUY"
      ? {
          border: "border-emerald-400/45",
          badge: "bg-emerald-500/20 border-emerald-400/50 text-emerald-200",
          text: "text-emerald-300",
        }
      : conf.verdict === "STRONG_SELL" || conf.verdict === "SELL"
        ? {
            border: "border-rose-400/45",
            badge: "bg-rose-500/20 border-rose-400/50 text-rose-200",
            text: "text-rose-300",
          }
        : {
            border: "border-amber-400/40",
            badge: "bg-amber-500/18 border-amber-400/45 text-amber-200",
            text: "text-amber-300",
          };

  const handleCopyPlan = (): void => {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(conf.tradePlanText).catch(() => {
        // Ignore clipboard denial
      });
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const askCopilot = (qText: string): void => {
    const clean = qText.trim();
    if (!clean) return;
    const ans = answerStockQuestion({ question: clean, symbol, confluence: conf, fundamental });
    setQaHistory((prev) => [{ q: clean, a: ans }, ...prev].slice(0, 4));
    setQuestion("");
  };

  const toggleTag = (tag: string): void => {
    const next = noteTags.includes(tag) ? noteTags.filter((t) => t !== tag) : [...noteTags, tag];
    setNoteTags(next);
    saveStockNote({ symbol, text: noteText, tags: next, updatedAt: "" });
    setNoteSaved(true);
    window.setTimeout(() => setNoteSaved(false), 1500);
  };

  const handleSaveNote = (): void => {
    saveStockNote({ symbol, text: noteText, tags: noteTags, updatedAt: "" });
    setNoteSaved(true);
    window.setTimeout(() => setNoteSaved(false), 1800);
  };

  return (
    <section
      className={`terminal-panel p-3.5 space-y-2.5 border ${tone.border}`}
      aria-label="Unified Multi-Engine Trade Verdict"
    >
      {/* Hero Verdict Row */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-sky-300 flex items-center gap-1">
            <Sparkles className="w-3 h-3 shrink-0" aria-hidden="true" />
            Unified AI Verdict · {conf.votes.length} Engines Fused
          </div>
          <div className="flex items-center gap-2 mt-1 flex-wrap">
            <span className={`px-2.5 py-0.5 rounded-full border text-xs font-extrabold inline-flex items-center gap-1 ${tone.badge}`}>
              {(conf.verdict === "STRONG_BUY" || conf.verdict === "BUY") && <TrendingUp className="w-3.5 h-3.5" aria-hidden="true" />}
              {(conf.verdict === "STRONG_SELL" || conf.verdict === "SELL") && <TrendingDown className="w-3.5 h-3.5" aria-hidden="true" />}
              {conf.label}
            </span>
            <span className={`num text-sm font-black ${tone.text}`}>
              {conf.score > 0 ? "+" : ""}
              {conf.score}/100
            </span>
          </div>
        </div>
        <div className="text-right num text-[10px] shrink-0">
          <div className="text-[#94a3b8]">Agreement</div>
          <div className="font-bold text-[#e5e7eb]">{conf.agreementPct}%</div>
          <div className="text-[9px] text-[#94a3b8]">
            <span className="text-emerald-300">{conf.bullCount}B</span> ·{" "}
            <span className="text-rose-300">{conf.bearCount}S</span> · {conf.neutralCount}N
          </div>
        </div>
      </div>

      {/* Conflict Guard */}
      {conf.conflictWarning ? (
        <div className="rounded-md bg-amber-500/12 border border-amber-400/35 px-2.5 py-1.5 text-[11px] text-amber-100 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{conf.conflictWarning}</span>
        </div>
      ) : (
        <p className="text-[11px] text-[#cbd5e1] leading-snug">{conf.summary}</p>
      )}

      {/* Consensus Entry / SL / TP1 / TP2 */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 num text-[10px]">
        <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
          <div className="text-[9px] font-sans text-[#94a3b8]">Entry Zone</div>
          <div className="font-bold text-sky-300">
            ₹{formatPrice(conf.entryLow)}–{conf.entryHigh.toFixed(0)}
          </div>
        </div>
        <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
          <div className="text-[9px] font-sans text-[#94a3b8]">Stop-Loss</div>
          <div className="font-bold text-rose-300">₹{formatPrice(conf.stopLoss)}</div>
        </div>
        <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
          <div className="text-[9px] font-sans text-[#94a3b8]">TP1 (1:{conf.rrT1.toFixed(2)})</div>
          <div className="font-bold text-emerald-300">₹{formatPrice(conf.target1)}</div>
        </div>
        <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
          <div className="text-[9px] font-sans text-[#94a3b8]">TP2 (1:{conf.rrT2.toFixed(2)})</div>
          <div className="font-bold text-emerald-200">₹{formatPrice(conf.target2)}</div>
        </div>
      </div>

      {/* Engine Votes Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 text-[10px]">
        {conf.votes.map((v) => (
          <div
            key={v.engine}
            className="rounded bg-[#0b0e14] border border-[#1f2937] px-2 py-1 flex items-center justify-between gap-1 min-w-0"
          >
            <div className="min-w-0">
              <div className="text-[9px] font-bold text-[#94a3b8] uppercase truncate">{v.engine}</div>
              <div className="text-[10px] text-[#cbd5e1] truncate">{v.detail}</div>
            </div>
            <span
              className={`shrink-0 w-2 h-2 rounded-full ${
                v.signal === "BULL" ? "bg-emerald-400" : v.signal === "BEAR" ? "bg-rose-400" : "bg-slate-500"
              }`}
              aria-label={v.signal}
            />
          </div>
        ))}
      </div>

      {/* Action Toolbar: Paper Trade | Copy Plan | Ask AI | Notes */}
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        <button
          type="button"
          onClick={() => onPaperTrade(confluenceToTradeSetup(conf))}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-emerald-400/45 bg-emerald-500/18 hover:bg-emerald-500/25 text-emerald-200 text-[11px] font-semibold cursor-pointer"
        >
          <ShoppingCart className="w-3.5 h-3.5" aria-hidden="true" />
          Paper Trade
        </button>
        <button
          type="button"
          onClick={handleCopyPlan}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] hover:border-sky-400/45 text-[#cbd5e1] text-[11px] font-semibold cursor-pointer"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />}
          {copied ? "Copied!" : "Copy Plan"}
        </button>
        <button
          type="button"
          onClick={() => setActiveDrawer((d) => (d === "COPILOT" ? "NONE" : "COPILOT"))}
          aria-pressed={activeDrawer === "COPILOT"}
          className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border text-[11px] font-semibold cursor-pointer ${
            activeDrawer === "COPILOT"
              ? "border-purple-400/50 bg-purple-500/22 text-purple-100"
              : "border-[#2c384b] bg-[#0b0e14] text-purple-200 hover:border-purple-400/45"
          }`}
        >
          <Bot className="w-3.5 h-3.5" aria-hidden="true" />
          Ask AI
        </button>
        <button
          type="button"
          onClick={() => setActiveDrawer((d) => (d === "NOTES" ? "NONE" : "NOTES"))}
          aria-pressed={activeDrawer === "NOTES"}
          className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border text-[11px] font-semibold cursor-pointer ${
            activeDrawer === "NOTES"
              ? "border-sky-400/50 bg-sky-500/22 text-sky-100"
              : "border-[#2c384b] bg-[#0b0e14] text-sky-200 hover:border-sky-400/45"
          }`}
        >
          <FileText className="w-3.5 h-3.5" aria-hidden="true" />
          Notes{noteTags.length > 0 ? ` (${noteTags.length})` : ""}
        </button>
      </div>

      {/* Offline Stock Research Copilot Drawer */}
      {activeDrawer === "COPILOT" && (
        <div className="rounded-lg bg-[#0b0e14] border border-purple-400/35 p-2.5 space-y-2">
          <div className="text-[10px] font-semibold text-purple-200">
            Offline Stock Copilot (grounded in live ratios &amp; indicators — 0 API key)
          </div>
          <div className="flex flex-wrap gap-1">
            {QUICK_PROMPTS.map((qp) => (
              <button
                key={qp}
                type="button"
                onClick={() => askCopilot(qp)}
                className="px-2 py-0.5 rounded-full bg-[#11161f] border border-[#2c384b] hover:border-purple-400/45 text-[10px] text-[#cbd5e1] cursor-pointer"
              >
                {qp}
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              askCopilot(question);
            }}
            className="flex gap-1.5"
          >
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder={`Ask about ${symbol} (valuation, SL/TP, pattern)…`}
              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#11161f] text-[11px] text-[#e5e7eb] placeholder:text-[#8494ab]"
            />
            <button
              type="submit"
              aria-label="Ask offline copilot"
              className="px-2.5 py-1.5 rounded-md bg-purple-500/22 border border-purple-400/45 text-purple-100 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </form>
          {qaHistory.length > 0 && (
            <div className="space-y-1.5 max-h-48 overflow-y-auto">
              {qaHistory.map((item, idx) => (
                <div key={`${item.q}-${idx}`} className="rounded bg-[#11161f] border border-[#1f2937] p-2 text-[10px] space-y-0.5">
                  <div className="font-bold text-purple-200">Q: {item.q}</div>
                  <div className="text-[#cbd5e1] leading-relaxed">{item.a}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Per-Stock Research Notes & Thesis Tags (localStorage) */}
      {activeDrawer === "NOTES" && (
        <div className="rounded-lg bg-[#0b0e14] border border-sky-400/35 p-2.5 space-y-2">
          <div className="flex items-center justify-between text-[10px]">
            <span className="font-semibold text-sky-200">My Research Notes · {symbol}</span>
            {noteSaved && <span className="text-emerald-300 font-semibold">Saved locally ✓</span>}
          </div>
          <div className="flex flex-wrap gap-1">
            {THESIS_TAGS.map((tag) => {
              const active = noteTags.includes(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  onClick={() => toggleTag(tag)}
                  aria-pressed={active}
                  className={`px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer ${
                    active
                      ? "bg-sky-500/22 border-sky-400/50 text-sky-200"
                      : "bg-[#11161f] border-[#2c384b] text-[#94a3b8]"
                  }`}
                >
                  #{tag}
                </button>
              );
            })}
          </div>
          <textarea
            rows={3}
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            placeholder={`Write entry thesis, key support/resistance, or earnings watch notes for ${symbol}…`}
            className="w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#11161f] text-[11px] text-[#e5e7eb] placeholder:text-[#8494ab]"
          />
          <button
            type="button"
            onClick={handleSaveNote}
            className="px-3 py-1 rounded-md bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 text-[11px] font-semibold cursor-pointer"
          >
            Save Note
          </button>
        </div>
      )}
    </section>
  );
}
