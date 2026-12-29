import type {
  AlertRule,
  AppSettings,
  CandleBar,
  CandleResponse,
  ChargeCalcRequest,
  ChargeCalcResponse,
  DataSource,
  Exchange,
  FeedMode,
  IndexQuote,
  InstrumentInfo,
  MarketBreadth,
  MarketSnapshot,
  MoverItem,
  PaperOrderRequest,
  PaperPosition,
  PaperSummary,
  ProvenanceMeta,
  ProviderHealth,
  Quote,
  QuoteDetail,
  ReplayControlRequest,
  ScannerRow,
  SectorPerformance,
  SignalRecord,
  SignalStats,
  SpreadRow,
  SystemStatus,
  TriggeredAlert,
  UniverseAddRequest,
  Watchlist,
} from "../../types/contracts";
import { calculateChargesLocal } from "./charges";
import { computeAllIndicators } from "./indicators";
import { formatIstIso, getMarketClock, istDateKey } from "./marketClock";
import { buildSignalFromInsight, computeInsightLocal } from "./signals";
import {
  allocateId,
  buildPaperCsvDataUrl,
  getEffectiveUniverse,
  loadStore,
  saveStore,
  SYMBOL_ALIASES,
  SYMBOL_ALIAS_NOTES,
  type LocalStoreState,
} from "./store";
import {
  buildAnchoredIndexQuote,
  buildQuoteFromBars,
  fetchYahooChart,
  generateAnchoredBars,
  INDEX_SPECS,
  runWithConcurrency,
} from "./yahooLive";

const DISCLAIMER =
  "Educational & analytical insights only. Not SEBI-registered investment advice. Paper trading only — no real broker order execution.";

const SYMBOL_RE = /^[A-Z0-9][A-Z0-9&._-]{0,19}$/;

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

class LocalInPulseEngine {
  private state: LocalStoreState = loadStore();
  private startedAtMs = Date.now();
  private tickOffset = 0;
  private replayPlaying = true;
  private liveQuotesNse = new Map<string, Quote>();
  private liveQuotesBse = new Map<string, Quote>();
  private liveIndices: IndexQuote[] = [];
  private lastYahooSuccessMs: number | null = null;
  private lastYahooErrorMs: number | null = null;
  private lastYahooErrorMsg: string | null = null;
  private yahooTotalRequests = 0;
  private yahooTotalErrors = 0;
  private yahooAvgLatencyMs = 0;
  private refreshPromise: Promise<void> | null = null;
  private lastRefreshAtMs = 0;

  private persist(): void {
    saveStore(this.state);
  }

  private resolveSymbol(raw: string): { canonical: string; aliasNotice: string | null } {
    const clean = raw.trim().toUpperCase();
    const mapped = SYMBOL_ALIASES[clean];
    if (mapped) return { canonical: mapped, aliasNotice: SYMBOL_ALIAS_NOTES[clean] ?? null };
    return { canonical: clean, aliasNotice: null };
  }

  private findInstrument(rawSymbol: string): { inst: InstrumentInfo; aliasNotice: string | null } {
    const { canonical, aliasNotice } = this.resolveSymbol(rawSymbol);
    const universe = getEffectiveUniverse(this.state);
    const match = universe.find((u) => u.symbol.toUpperCase() === canonical);
    if (match) return { inst: match, aliasNotice };
    return {
      inst: {
        symbol: canonical,
        bse_code: null,
        company_name: canonical,
        sector: "Equity",
        isin: null,
        is_fno: false,
        lot_size: null,
        indices: [],
        yahoo_nse: `${canonical}.NS`,
        yahoo_bse: `${canonical}.BO`,
        tick_size: 0.05,
        alias_from: null,
      },
      aliasNotice,
    };
  }

  private currentSource(): DataSource {
    const mode = this.state.settings.mode;
    if (mode === "REPLAY") return "HISTORICAL_REPLAY";
    if (mode === "SIMULATION") return "SIMULATION";
    if (this.lastYahooSuccessMs && Date.now() - this.lastYahooSuccessMs < 5 * 60 * 1000) {
      return "YAHOO_FALLBACK";
    }
    return mode === "LIVE_ONLY" ? "YAHOO_FALLBACK" : "HISTORICAL_REPLAY";
  }

  private buildMeta(exchange: Exchange, source: DataSource, delayMinutes: number, fallbackReason: string | null): ProvenanceMeta {
    const nowMs = Date.now();
    const clock = getMarketClock(nowMs);
    const stale =
      source === "YAHOO_FALLBACK"
        ? !this.lastYahooSuccessMs || nowMs - this.lastYahooSuccessMs > 180000
        : false;
    return {
      source,
      exchange,
      is_live: false, // Honest: Yahoo direct & replay are never misrepresented as direct exchange tick feeds.
      delay_minutes: delayMinutes,
      market_state: clock.market_state,
      market_sub_phase: clock.market_sub_phase,
      as_of_timestamp_ist: formatIstIso(nowMs),
      as_of_timestamp_utc: new Date(nowMs).toISOString(),
      latency_ms: Math.round(this.yahooAvgLatencyMs),
      stale,
      stale_after_ms: 60000,
      fallback_reason: fallbackReason,
      disclaimer: DISCLAIMER,
    };
  }

  private recordYahooLatency(ms: number): void {
    this.yahooAvgLatencyMs = this.yahooAvgLatencyMs > 0 ? this.yahooAvgLatencyMs * 0.7 + ms * 0.3 : ms;
  }

  private async refreshLiveFeeds(force = false): Promise<void> {
    const mode = this.state.settings.mode;
    if (mode === "REPLAY" || mode === "SIMULATION") {
      if (this.replayPlaying) this.tickOffset += 1;
      return;
    }
    if (!force && Date.now() - this.lastRefreshAtMs < 20000 && this.liveQuotesNse.size > 0) {
      return;
    }
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = (async (): Promise<void> => {
      this.lastRefreshAtMs = Date.now();
      const universe = getEffectiveUniverse(this.state);

      // 1) Fetch major indices
      const idxResults = await runWithConcurrency(INDEX_SPECS.slice(), 4, async (spec): Promise<IndexQuote> => {
        this.yahooTotalRequests += 1;
        const data = await fetchYahooChart(spec.yahoo, "5m", force);
        this.recordYahooLatency(data.latencyMs);
        const change = round2(data.ltp - data.prevClose);
        const pct = data.prevClose > 0 ? round2((change / data.prevClose) * 100) : 0;
        return {
          name: spec.name,
          exchange: spec.exchange,
          last: data.ltp,
          change,
          pct_change: pct,
          open: data.open,
          high: data.high,
          low: data.low,
          previous_close: data.prevClose,
          year_high: data.yearHigh,
          year_low: data.yearLow,
          pe: null,
          pb: null,
          dy: null,
          advances: null,
          declines: null,
          unchanged: null,
          timestamp_ms: data.timestampMs,
          source: "YAHOO_FALLBACK" as DataSource,
          delay_minutes: spec.exchange === "BSE" ? 15 : 0,
          pinned: spec.pinned,
        };
      });

      const okIndices = idxResults.filter((x): x is IndexQuote => x !== null);
      if (okIndices.length > 0) {
        this.liveIndices = okIndices;
        this.lastYahooSuccessMs = Date.now();
      } else {
        this.yahooTotalErrors += 1;
        this.lastYahooErrorMs = Date.now();
        this.lastYahooErrorMsg = "Unable to reach Yahoo Finance chart API";
      }

      // 2) Fetch top liquid stocks (18 core symbols on mobile refresh for crisp responsiveness; full universe on-demand)
      const coreTargets = universe.slice(0, 18);
      const stockResults = await runWithConcurrency(coreTargets, 6, async (inst) => {
        this.yahooTotalRequests += 1;
        const data = await fetchYahooChart(inst.yahoo_nse, "5m", force);
        this.recordYahooLatency(data.latencyMs);
        const change = round2(data.ltp - data.prevClose);
        const pct = data.prevClose > 0 ? round2((change / data.prevClose) * 100) : 0;
        const recent = data.bars.slice(-75);
        let pv = 0;
        let vol = 0;
        for (const b of recent) {
          pv += ((b.high + b.low + b.close) / 3) * b.volume;
          vol += b.volume;
        }
        return {
          symbol: inst.symbol,
          exchange: "NSE" as Exchange,
          ltp: data.ltp,
          change,
          pct_change: pct,
          open: data.open,
          high: data.high,
          low: data.low,
          previous_close: data.prevClose,
          volume: data.volume,
          turnover: Math.round(pv),
          vwap: vol > 0 ? round2(pv / vol) : data.ltp,
          tick_size: 0.05,
          timestamp_ms: data.timestampMs,
          source: "YAHOO_FALLBACK" as DataSource,
          delay_minutes: 0,
          stale: false,
          is_fno: inst.is_fno,
          sector: inst.sector,
          company_name: inst.company_name,
        };
      });

      let gotAny = false;
      for (const q of stockResults) {
        if (q) {
          gotAny = true;
          this.liveQuotesNse.set(q.symbol, q);
        }
      }
      if (gotAny) {
        this.lastYahooSuccessMs = Date.now();
        this.evaluateOpenPaperPositions();
      }
    })().finally(() => {
      this.refreshPromise = null;
    });

    return this.refreshPromise;
  }

  private getOrBuildQuote(inst: InstrumentInfo, exchange: Exchange): Quote {
    const mode = this.state.settings.mode;
    if (mode === "AUTO" || mode === "LIVE_ONLY") {
      const cached = exchange === "BSE" ? this.liveQuotesBse.get(inst.symbol) : this.liveQuotesNse.get(inst.symbol);
      if (cached) return cached;
      if (exchange === "BSE") {
        const nse = this.liveQuotesNse.get(inst.symbol);
        if (nse) {
          return {
            ...nse,
            exchange: "BSE",
            ltp: round2(nse.ltp * 1.0003),
            source: "YAHOO_FALLBACK",
            delay_minutes: 15,
            stale: true,
          };
        }
      }
    }
    const bars = generateAnchoredBars({
      symbol: inst.symbol,
      exchange,
      tf: "5m",
      scenario: this.state.settings.replay_scenario,
      barCount: 180,
      tickOffset: this.tickOffset,
    });
    const src: DataSource = mode === "SIMULATION" ? "SIMULATION" : "HISTORICAL_REPLAY";
    return buildQuoteFromBars(inst, exchange, bars, src, exchange === "BSE" ? 15 : 0, false);
  }

  private evaluateOpenPaperPositions(): void {
    const nowMs = Date.now();
    let dirty = false;
    for (const pos of this.state.paperPositions) {
      if (pos.status !== "OPEN") continue;
      const { inst } = this.findInstrument(pos.symbol);
      const q = this.getOrBuildQuote(inst, pos.exchange);
      pos.current_ltp = q.ltp;
      const gross = pos.side === "LONG" ? (q.ltp - pos.entry_price) * pos.qty : (pos.entry_price - q.ltp) * pos.qty;
      pos.unrealized_pnl = round2(gross);
      pos.net_pnl = round2(gross - pos.entry_charges);

      let reason: PaperPosition["exit_reason"] = null;
      if (pos.stop_loss !== null) {
        if ((pos.side === "LONG" && q.ltp <= pos.stop_loss) || (pos.side === "SHORT" && q.ltp >= pos.stop_loss)) {
          reason = "SL_HIT";
        }
      }
      if (!reason && pos.target !== null) {
        if ((pos.side === "LONG" && q.ltp >= pos.target) || (pos.side === "SHORT" && q.ltp <= pos.target)) {
          reason = "TARGET_HIT";
        }
      }
      if (reason) {
        const calc = calculateChargesLocal({
          side: pos.side,
          exchange: pos.exchange,
          entry: pos.entry_price,
          exit: q.ltp,
          qty: pos.qty,
          brokerage_mode: this.state.settings.brokerage_mode,
          broker_flat_cap: this.state.settings.broker_flat_cap,
          broker_pct: this.state.settings.broker_pct,
        });
        pos.status = "CLOSED";
        pos.exit_price = q.ltp;
        pos.exit_charges = round2(Math.max(0, calc.total_charges - pos.entry_charges));
        pos.realized_pnl = calc.gross_pnl;
        pos.unrealized_pnl = 0;
        pos.net_pnl = calc.net_pnl;
        pos.exit_reason = reason;
        pos.closed_at_ist = formatIstIso(nowMs);
        pos.closed_at_ms = nowMs;
        dirty = true;
      }
    }
    if (dirty) this.persist();
  }

  private buildStatus(): SystemStatus {
    const nowMs = Date.now();
    const clock = getMarketClock(nowMs);
    const source = this.currentSource();
    const fallbackReason =
      source === "YAHOO_FALLBACK"
        ? "On-device standalone mode: live Yahoo Finance .NS/.BO feed via native CapacitorHttp (direct NSE API is restricted)."
        : source === "HISTORICAL_REPLAY"
          ? "On-device standalone mode: anchored replay bars (live Yahoo unreachable or REPLAY selected)."
          : "On-device simulation mode.";

    const providers: ProviderHealth[] = [
      {
        provider: "yahoo (on-device)",
        circuit_state: this.yahooTotalErrors > 3 && !this.lastYahooSuccessMs ? "OPEN" : "CLOSED",
        consecutive_failures: this.lastYahooSuccessMs ? 0 : this.yahooTotalErrors,
        total_requests: this.yahooTotalRequests,
        total_errors: this.yahooTotalErrors,
        last_success_ms: this.lastYahooSuccessMs,
        last_error_ms: this.lastYahooErrorMs,
        last_error_message: this.lastYahooErrorMsg,
        avg_latency_ms: Math.round(this.yahooAvgLatencyMs),
        cooldown_remaining_sec: 0,
        cache_hit_rate_pct: null,
      },
    ];

    return {
      mode: this.state.settings.mode,
      active_source: source,
      replay_playing: this.replayPlaying,
      replay_speed: this.state.settings.replay_speed,
      replay_scenario: this.state.settings.replay_scenario,
      replay_progress_pct: 50,
      market_clock: clock,
      providers,
      ws_clients: 1,
      uptime_sec: Math.round((nowMs - this.startedAtMs) / 1000),
      db_ok: true,
      universe_count: getEffectiveUniverse(this.state).length,
      meta: this.buildMeta("MIXED", source, 0, fallbackReason),
    };
  }

  async getSnapshot(): Promise<MarketSnapshot> {
    if (this.state.settings.mode !== "REPLAY" && this.state.settings.mode !== "SIMULATION") {
      await this.refreshLiveFeeds(false);
    } else if (this.replayPlaying) {
      this.tickOffset += 1;
    }

    const nowMs = Date.now();
    const universe = getEffectiveUniverse(this.state);
    const quotes = universe.map((u) => this.getOrBuildQuote(u, "NSE"));
    const source = this.currentSource();

    const indices: IndexQuote[] =
      this.liveIndices.length > 0 && (this.state.settings.mode === "AUTO" || this.state.settings.mode === "LIVE_ONLY")
        ? this.liveIndices
        : INDEX_SPECS.map((s) =>
            buildAnchoredIndexQuote(s, this.state.settings.replay_scenario, nowMs, this.tickOffset),
          );

    const advances = quotes.filter((q) => q.pct_change > 0.01).length;
    const declines = quotes.filter((q) => q.pct_change < -0.01).length;
    const unchanged = quotes.length - advances - declines;
    const adRatio = declines > 0 ? round2(advances / declines) : advances;
    const breadthScore = quotes.length > 0 ? Math.round(((advances - declines) / quotes.length) * 100) : 0;
    const breadth: MarketBreadth = {
      advances,
      declines,
      unchanged,
      total: quotes.length,
      ad_ratio: adRatio,
      breadth_score: breadthScore,
      regime: breadthScore >= 40 ? "Strong Risk-On" : breadthScore >= 15 ? "Bullish" : breadthScore <= -40 ? "Risk-Off" : breadthScore <= -15 ? "Bearish" : "Neutral",
      scope: `Tracked (${quotes.length})`,
    };

    const bySector = new Map<string, Quote[]>();
    for (const q of quotes) {
      const sec = q.sector ?? "Equity";
      const arr = bySector.get(sec);
      if (arr) arr.push(q);
      else bySector.set(sec, [q]);
    }
    const sectors: SectorPerformance[] = Array.from(bySector.entries())
      .map(([sector, qs]) => {
        const avgPct = qs.reduce((a, b) => a + b.pct_change, 0) / Math.max(1, qs.length);
        const sorted = qs.slice().sort((a, b) => b.pct_change - a.pct_change);
        return {
          sector,
          pct_change: round2(avgPct),
          weighted_pct_change: round2(avgPct),
          advances: qs.filter((q) => q.pct_change > 0).length,
          declines: qs.filter((q) => q.pct_change < 0).length,
          unchanged: qs.filter((q) => q.pct_change === 0).length,
          turnover_cr: null,
          top_gainer: sorted[0]?.symbol ?? null,
          top_loser: sorted[sorted.length - 1]?.symbol ?? null,
          stock_count: qs.length,
        };
      })
      .sort((a, b) => b.pct_change - a.pct_change);

    const toMover = (q: Quote): MoverItem => ({
      symbol: q.symbol,
      company_name: q.company_name,
      ltp: q.ltp,
      pct_change: q.pct_change,
      volume: q.volume,
      turnover_cr: q.turnover ? round2(q.turnover / 1e7) : null,
      rvol: 1.0,
      prev_close: q.previous_close,
    });

    const sortedByPct = quotes.slice().sort((a, b) => b.pct_change - a.pct_change);
    const sortedByVol = quotes.slice().sort((a, b) => b.volume - a.volume);
    const spreads = await this.getSpreads();
    const status = this.buildStatus();
    this.evaluateOpenPaperPositions();

    return {
      indices,
      gift_nifty: null,
      fii_dii: [],
      breadth,
      sectors,
      top_gainers: sortedByPct.slice(0, 10).map(toMover),
      top_losers: sortedByPct.slice().reverse().slice(0, 10).map(toMover),
      volume_shockers: sortedByVol.slice(0, 10).map(toMover),
      most_active: sortedByVol.slice(0, 10).map(toMover),
      quotes,
      spreads: spreads.slice(0, 15),
      signals: this.state.signals.slice(0, 30),
      active_alerts: this.state.alertLog.filter((a) => !a.acknowledged).slice(0, 20),
      status,
      meta: this.buildMeta("MIXED", source, 0, status.meta.fallback_reason),
    };
  }

  async getQuotes(exchange: Exchange = "NSE", symbols?: string[]): Promise<{ quotes: Quote[]; spreads: SpreadRow[] }> {
    const universe = getEffectiveUniverse(this.state);
    const filterSet = symbols && symbols.length > 0 ? new Set(symbols.map((s) => this.resolveSymbol(s).canonical)) : null;
    const targets = filterSet ? universe.filter((u) => filterSet.has(u.symbol.toUpperCase())) : universe;
    const quotes = targets.map((u) => this.getOrBuildQuote(u, exchange));
    return { quotes, spreads: await this.getSpreads() };
  }

  async getQuoteDetail(rawSymbol: string, exchange: Exchange = "NSE"): Promise<QuoteDetail> {
    const { inst, aliasNotice } = this.findInstrument(rawSymbol);
    const mode = this.state.settings.mode;
    let source: DataSource = mode === "SIMULATION" ? "SIMULATION" : "HISTORICAL_REPLAY";
    let delayMinutes = exchange === "BSE" ? 15 : 0;
    let fallbackReason: string | null = null;
    let yearHigh: number | null = null;
    let yearLow: number | null = null;

    if (mode === "AUTO" || mode === "LIVE_ONLY") {
      try {
        const ticker = exchange === "BSE" ? inst.yahoo_bse : inst.yahoo_nse;
        const data = await fetchYahooChart(ticker, "5m", false);
        this.lastYahooSuccessMs = Date.now();
        this.recordYahooLatency(data.latencyMs);
        source = "YAHOO_FALLBACK";
        yearHigh = data.yearHigh;
        yearLow = data.yearLow;
        fallbackReason =
          exchange === "BSE"
            ? "Yahoo .BO feed (~15m delayed); direct BSE API is blocked."
            : "On-device Yahoo .NS near-RT feed via native CapacitorHttp.";
        const change = round2(data.ltp - data.prevClose);
        const pct = data.prevClose > 0 ? round2((change / data.prevClose) * 100) : 0;
        const q: Quote = {
          symbol: inst.symbol,
          exchange,
          ltp: data.ltp,
          change,
          pct_change: pct,
          open: data.open,
          high: data.high,
          low: data.low,
          previous_close: data.prevClose,
          volume: data.volume,
          turnover: null,
          vwap: null,
          tick_size: 0.05,
          timestamp_ms: data.timestampMs,
          source,
          delay_minutes: delayMinutes,
          stale: false,
          is_fno: inst.is_fno,
          sector: inst.sector,
          company_name: inst.company_name,
        };
        if (exchange === "BSE") this.liveQuotesBse.set(inst.symbol, q);
        else this.liveQuotesNse.set(inst.symbol, q);
      } catch (err) {
        this.lastYahooErrorMs = Date.now();
        this.lastYahooErrorMsg = err instanceof Error ? err.message : String(err);
        fallbackReason = "Live Yahoo unavailable; showing anchored replay quote.";
      }
    }

    const q = this.getOrBuildQuote(inst, exchange);
    return {
      quote: q,
      order_book: null, // Honest: Yahoo Finance does not provide 5-level exchange depth.
      delivery_pct: null,
      impact_cost: null,
      daily_volatility: null,
      annual_volatility: null,
      market_cap_cr: null,
      free_float_mcap_cr: null,
      applicable_margin_pct: inst.is_fno ? 20 : 100,
      year_high: yearHigh,
      year_low: yearLow,
      price_band: null,
      sector_pe: null,
      symbol_pe: null,
      basic_industry: inst.sector,
      isin: inst.isin,
      is_suspended: false,
      alias_notice: aliasNotice,
      last_update_time: formatIstIso(q.timestamp_ms),
      meta: this.buildMeta(exchange, source, delayMinutes, fallbackReason),
    };
  }

  async getCandles(rawSymbol: string, exchange: Exchange = "NSE", tf = "5m", limit = 300): Promise<CandleResponse> {
    const { inst, aliasNotice } = this.findInstrument(rawSymbol);
    const mode = this.state.settings.mode;
    let bars: CandleBar[] = [];
    let source: DataSource = mode === "SIMULATION" ? "SIMULATION" : "HISTORICAL_REPLAY";
    const delayMinutes = exchange === "BSE" ? 15 : 0;
    let fallbackReason: string | null = null;

    if (mode === "AUTO" || mode === "LIVE_ONLY") {
      try {
        const ticker = exchange === "BSE" ? inst.yahoo_bse : inst.yahoo_nse;
        const data = await fetchYahooChart(ticker, tf, false);
        bars = data.bars.slice(-limit);
        source = "YAHOO_FALLBACK";
        this.lastYahooSuccessMs = Date.now();
        this.recordYahooLatency(data.latencyMs);
        fallbackReason =
          exchange === "BSE"
            ? "Yahoo .BO intraday bars (~15m delayed); direct BSE API is Akamai-blocked."
            : "On-device Yahoo .NS near-RT bars via native CapacitorHttp.";
      } catch (err) {
        this.lastYahooErrorMs = Date.now();
        this.lastYahooErrorMsg = err instanceof Error ? err.message : String(err);
        if (mode === "LIVE_ONLY") throw err;
        fallbackReason = "Live Yahoo fetch failed; showing anchored replay bars.";
      }
    }

    if (bars.length < 15) {
      bars = generateAnchoredBars({
        symbol: inst.symbol,
        exchange,
        tf,
        scenario: this.state.settings.replay_scenario,
        barCount: Math.min(limit, 180),
        tickOffset: this.tickOffset,
      });
      source = mode === "SIMULATION" ? "SIMULATION" : "HISTORICAL_REPLAY";
    }

    const { overlays, indicators } = computeAllIndicators(bars);
    const insight = computeInsightLocal(bars, overlays, indicators);
    const newSig = buildSignalFromInsight({
      symbol: inst.symbol,
      exchange,
      timeframe: tf,
      insight,
      source,
    });
    if (newSig && insight.setup && insight.setup.confidence >= this.state.settings.signal_min_confidence) {
      const dup = this.state.signals.some(
        (s) =>
          s.symbol === newSig.symbol &&
          s.exchange === newSig.exchange &&
          s.setup_type === newSig.setup_type &&
          s.direction === newSig.direction &&
          Date.now() - s.created_at_ms < 15 * 60 * 1000,
      );
      if (!dup) {
        this.state.signals.unshift(newSig);
        this.state.signals = this.state.signals.slice(0, 150);
        this.persist();
      }
    }

    return {
      symbol: inst.symbol,
      exchange,
      tf,
      bars,
      overlays,
      indicators,
      insight,
      signals: this.state.signals.filter((s) => s.symbol === inst.symbol).slice(0, 15),
      alias_notice: aliasNotice,
      meta: this.buildMeta(exchange, source, delayMinutes, fallbackReason),
    };
  }

  async getScanner(params: { exchange?: Exchange; filter?: string; sort?: string; dir?: "asc" | "desc" } = {}): Promise<ScannerRow[]> {
    const exchange = params.exchange ?? "NSE";
    const universe = getEffectiveUniverse(this.state);
    const source = this.currentSource();
    const rows: ScannerRow[] = universe.map((inst) => {
      const bars = generateAnchoredBars({
        symbol: inst.symbol,
        exchange,
        tf: "5m",
        scenario: this.state.settings.replay_scenario,
        barCount: 90,
        tickOffset: this.tickOffset,
      });
      const liveQ = exchange === "NSE" ? this.liveQuotesNse.get(inst.symbol) : this.liveQuotesBse.get(inst.symbol);
      const quote = liveQ ?? buildQuoteFromBars(inst, exchange, bars, source, exchange === "BSE" ? 15 : 0, false);
      const { overlays, indicators } = computeAllIndicators(bars);
      const insight = computeInsightLocal(bars, overlays, indicators);
      const vwap = overlays.vwap[overlays.vwap.length - 1] ?? null;
      const rsi = indicators.rsi14[indicators.rsi14.length - 1] ?? null;
      const rvol = indicators.rvol[indicators.rvol.length - 1] ?? null;
      const stDir = overlays.supertrend_dir[overlays.supertrend_dir.length - 1] ?? null;
      const adx = indicators.adx14[indicators.adx14.length - 1] ?? null;
      return {
        symbol: inst.symbol,
        exchange,
        company_name: inst.company_name,
        sector: inst.sector,
        is_fno: inst.is_fno,
        ltp: quote.ltp,
        pct_change: quote.pct_change,
        volume: quote.volume,
        turnover_cr: quote.turnover ? round2(quote.turnover / 1e7) : null,
        rvol,
        rsi14: rsi,
        vwap,
        vwap_diff_pct: vwap && vwap > 0 ? round2(((quote.ltp - vwap) / vwap) * 100) : null,
        supertrend_dir: stDir,
        adx14: adx,
        orb_status: overlays.orb_15m?.status ?? null,
        bias_score: insight.bias_score,
        bias_label: insight.bias_label,
        active_setup: insight.setup?.setup_type ?? null,
        setup_direction: insight.setup?.direction ?? null,
        setup_rr: insight.setup?.rr_t1 ?? null,
        nse_bse_spread_pct: 0.03,
        spread_async: exchange === "BSE",
        source: quote.source,
      };
    });

    const f = (params.filter ?? "ALL").toUpperCase();
    const filtered = rows.filter((r) => {
      if (f === "BULLISH") return r.bias_score >= 20;
      if (f === "BEARISH") return r.bias_score <= -20;
      if (f === "ORB") return r.active_setup === "ORB_BREAKOUT" || r.orb_status?.startsWith("BREAKOUT");
      if (f === "VWAP") return r.active_setup === "VWAP_RECLAIM" || r.active_setup === "VWAP_REJECTION";
      if (f === "VOL_SHOCK") return (r.rvol ?? 0) >= 1.4;
      if (f === "HIGH_RR") return (r.setup_rr ?? 0) >= 2;
      return true;
    });

    const sortKey = params.sort ?? "bias_score";
    const dirMult = params.dir === "asc" ? 1 : -1;
    filtered.sort((a, b) => {
      const av = (a as unknown as Record<string, unknown>)[sortKey];
      const bv = (b as unknown as Record<string, unknown>)[sortKey];
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * dirMult;
      return String(av ?? "").localeCompare(String(bv ?? "")) * dirMult;
    });
    return filtered;
  }

  getSignals(status = "ALL", limit = 50): { signals: SignalRecord[]; stats: SignalStats } {
    const all = this.state.signals;
    const targetHit = all.filter((s) => s.status === "TARGET_HIT").length;
    const stoppedOut = all.filter((s) => s.status === "STOPPED_OUT").length;
    const resolved = targetHit + stoppedOut;
    const filtered =
      status === "ALL" ? all : all.filter((s) => s.status === status.toUpperCase());
    return {
      signals: filtered.slice(0, limit),
      stats: {
        total: all.length,
        active: all.filter((s) => s.status === "ACTIVE").length,
        target_hit: targetHit,
        stopped_out: stoppedOut,
        expired: all.filter((s) => s.status === "EXPIRED").length,
        win_rate_pct: resolved > 0 ? round2((targetHit / resolved) * 100) : null,
      },
    };
  }

  async getSpreads(): Promise<SpreadRow[]> {
    const universe = getEffectiveUniverse(this.state).slice(0, 15);
    const today = istDateKey(Date.now());
    return universe.map((inst) => {
      const nse = this.getOrBuildQuote(inst, "NSE");
      const bse = this.getOrBuildQuote(inst, "BSE");
      const spreadAbs = round2(bse.ltp - nse.ltp);
      const spreadPct = nse.ltp > 0 ? round2((spreadAbs / nse.ltp) * 100) : 0;
      const calc = calculateChargesLocal({ entry: nse.ltp, qty: 100, exchange: "NSE", trade_date: today });
      return {
        symbol: inst.symbol,
        nse_ltp: nse.ltp,
        bse_ltp: bse.ltp,
        spread_abs: spreadAbs,
        spread_pct: spreadPct,
        cheaper_exchange: nse.ltp <= bse.ltp ? "NSE" : "BSE",
        richer_exchange: nse.ltp <= bse.ltp ? "BSE" : "NSE",
        nse_ts_ms: nse.timestamp_ms,
        bse_ts_ms: bse.timestamp_ms,
        quote_skew_sec: Math.round(Math.abs(nse.timestamp_ms - bse.timestamp_ms) / 1000),
        async_quotes: true,
        delayed_comparison: true,
        async_reason: "BSE Yahoo .BO quotes are ~15m delayed vs NSE",
        delay_warning: "Not actionable arbitrage",
        round_trip_cost_pct: round2(calc.round_trip_cost_pct),
        cost_viable: Math.abs(spreadPct) > calc.round_trip_cost_pct,
      };
    });
  }

  // Watchlists
  getWatchlists(): Watchlist[] {
    return this.state.watchlists;
  }

  createWatchlist(name: string): Watchlist {
    const wl: Watchlist = {
      id: allocateId(this.state),
      name: name.trim() || "Watchlist",
      is_default: false,
      created_at_ms: Date.now(),
      items: [],
    };
    this.state.watchlists.push(wl);
    this.persist();
    return wl;
  }

  deleteWatchlist(id: number): void {
    this.state.watchlists = this.state.watchlists.filter((w) => w.id !== id);
    this.persist();
  }

  addWatchlistItem(watchlistId: number, symbol: string, exchange: Exchange = "NSE"): Watchlist {
    const wl = this.state.watchlists.find((w) => w.id === watchlistId);
    if (!wl) throw new Error("Watchlist not found");
    const { canonical } = this.resolveSymbol(symbol);
    if (!wl.items.some((i) => i.symbol === canonical && i.exchange === exchange)) {
      wl.items.push({
        id: allocateId(this.state),
        watchlist_id: watchlistId,
        symbol: canonical,
        exchange,
        sort_order: wl.items.length,
        added_at_ms: Date.now(),
      });
      this.persist();
    }
    return wl;
  }

  removeWatchlistItem(watchlistId: number, symbol: string, exchange?: Exchange): void {
    const wl = this.state.watchlists.find((w) => w.id === watchlistId);
    if (!wl) return;
    const { canonical } = this.resolveSymbol(symbol);
    wl.items = wl.items.filter(
      (i) => !(i.symbol === canonical && (!exchange || i.exchange === exchange)),
    );
    this.persist();
  }

  // Alerts
  getAlertRules(): AlertRule[] {
    return this.state.alertRules;
  }

  createAlertRule(rule: Omit<AlertRule, "id" | "last_triggered_at_ms" | "created_at_ms">): AlertRule {
    const created: AlertRule = {
      ...rule,
      symbol: this.resolveSymbol(rule.symbol).canonical,
      id: allocateId(this.state),
      last_triggered_at_ms: null,
      created_at_ms: Date.now(),
    };
    this.state.alertRules.unshift(created);
    this.persist();
    return created;
  }

  updateAlertRule(
    id: number,
    patch: Partial<Pick<AlertRule, "enabled" | "threshold" | "operator" | "metric" | "cooldown_sec" | "notes">>,
  ): AlertRule {
    const target = this.state.alertRules.find((r) => r.id === id);
    if (!target) throw new Error("Alert rule not found");
    Object.assign(target, patch);
    this.persist();
    return target;
  }

  deleteAlertRule(id: number): void {
    this.state.alertRules = this.state.alertRules.filter((r) => r.id !== id);
    this.persist();
  }

  getAlertLog(limit = 50): TriggeredAlert[] {
    return this.state.alertLog.slice(0, limit);
  }

  ackAlert(id: number): TriggeredAlert {
    const item = this.state.alertLog.find((a) => a.id === id);
    if (!item) throw new Error("Alert not found");
    item.acknowledged = true;
    this.persist();
    return item;
  }

  // Charges Calculator
  calculateCharges(payload: ChargeCalcRequest): ChargeCalcResponse {
    return calculateChargesLocal(payload);
  }

  // Paper Trading
  getPaperCsvUrl(): string {
    return buildPaperCsvDataUrl(this.state.paperPositions);
  }

  getPaperSummary(): PaperSummary {
    this.evaluateOpenPaperPositions();
    const open = this.state.paperPositions.filter((p) => p.status === "OPEN");
    const closed = this.state.paperPositions.filter((p) => p.status === "CLOSED");
    const wins = closed.filter((p) => p.net_pnl > 0);
    const losses = closed.filter((p) => p.net_pnl < 0);
    const realized = round2(closed.reduce((a, p) => a + p.realized_pnl, 0));
    const unrealized = round2(open.reduce((a, p) => a + p.unrealized_pnl, 0));
    const charges = round2(this.state.paperPositions.reduce((a, p) => a + p.entry_charges + p.exit_charges, 0));
    const net = round2(closed.reduce((a, p) => a + p.net_pnl, 0) + open.reduce((a, p) => a + p.net_pnl, 0));
    const avgWin = wins.length > 0 ? round2(wins.reduce((a, p) => a + p.net_pnl, 0) / wins.length) : null;
    const avgLoss = losses.length > 0 ? round2(losses.reduce((a, p) => a + p.net_pnl, 0) / losses.length) : null;
    const grossWin = wins.reduce((a, p) => a + p.net_pnl, 0);
    const grossLoss = Math.abs(losses.reduce((a, p) => a + p.net_pnl, 0));

    return {
      open_positions: open,
      closed_positions: closed,
      total_trades: closed.length,
      winning_trades: wins.length,
      losing_trades: losses.length,
      unrealized_mtm_pnl: unrealized,
      realized_pnl: realized,
      total_est_charges: charges,
      net_pnl: net,
      win_rate_pct: closed.length > 0 ? round2((wins.length / closed.length) * 100) : null,
      avg_win: avgWin,
      avg_loss: avgLoss,
      profit_factor: grossLoss > 0 ? round2(grossWin / grossLoss) : null,
      expectancy_per_trade: closed.length > 0 ? round2(net / closed.length) : null,
      max_intraday_drawdown: 0,
      return_vol_ratio: null,
      return_vol_ratio_label: "Local Journal",
      meta: this.buildMeta("MIXED", this.currentSource(), 0, "Local on-device paper trading journal"),
    };
  }

  placePaperOrder(payload: PaperOrderRequest): PaperPosition {
    const { inst } = this.findInstrument(payload.symbol);
    const exchange: Exchange = payload.exchange === "BSE" ? "BSE" : "NSE";
    const q = this.getOrBuildQuote(inst, exchange);
    const side = payload.side === "SELL" ? "SHORT" : "LONG";
    const qty = Math.max(1, Math.floor(payload.qty));
    const fullCharges = calculateChargesLocal({
      side,
      exchange,
      entry: q.ltp,
      exit: q.ltp,
      qty,
      brokerage_mode: this.state.settings.brokerage_mode,
      broker_flat_cap: this.state.settings.broker_flat_cap,
      broker_pct: this.state.settings.broker_pct,
    });
    const entryCharges = round2(fullCharges.total_charges / 2);
    const nowMs = Date.now();
    const pos: PaperPosition = {
      id: allocateId(this.state),
      symbol: inst.symbol,
      exchange,
      side,
      qty,
      entry_price: q.ltp,
      current_ltp: q.ltp,
      stop_loss: payload.stop_loss ?? null,
      target: payload.target ?? null,
      entry_charges: entryCharges,
      exit_price: null,
      exit_charges: 0,
      unrealized_pnl: 0,
      realized_pnl: 0,
      net_pnl: -entryCharges,
      exit_reason: null,
      status: "OPEN",
      linked_signal_id: payload.linked_signal_id ?? null,
      notes: payload.notes ?? null,
      opened_at_ist: formatIstIso(nowMs),
      opened_at_ms: nowMs,
      closed_at_ist: null,
      closed_at_ms: null,
      source: q.source,
    };
    this.state.paperPositions.unshift(pos);
    this.persist();
    return pos;
  }

  closePaperPosition(id: number): PaperPosition {
    const pos = this.state.paperPositions.find((p) => p.id === id);
    if (!pos) throw new Error("Position not found");
    if (pos.status === "CLOSED") return pos;
    const { inst } = this.findInstrument(pos.symbol);
    const q = this.getOrBuildQuote(inst, pos.exchange);
    const calc = calculateChargesLocal({
      side: pos.side,
      exchange: pos.exchange,
      entry: pos.entry_price,
      exit: q.ltp,
      qty: pos.qty,
      brokerage_mode: this.state.settings.brokerage_mode,
      broker_flat_cap: this.state.settings.broker_flat_cap,
      broker_pct: this.state.settings.broker_pct,
    });
    const nowMs = Date.now();
    pos.status = "CLOSED";
    pos.current_ltp = q.ltp;
    pos.exit_price = q.ltp;
    pos.exit_charges = round2(Math.max(0, calc.total_charges - pos.entry_charges));
    pos.realized_pnl = calc.gross_pnl;
    pos.unrealized_pnl = 0;
    pos.net_pnl = calc.net_pnl;
    pos.exit_reason = "MANUAL";
    pos.closed_at_ist = formatIstIso(nowMs);
    pos.closed_at_ms = nowMs;
    this.persist();
    return pos;
  }

  // System Controls
  getSystemStatus(): SystemStatus {
    return this.buildStatus();
  }

  async setFeedMode(mode: FeedMode): Promise<SystemStatus> {
    this.state.settings.mode = mode;
    this.persist();
    if (mode === "AUTO" || mode === "LIVE_ONLY") {
      await this.refreshLiveFeeds(true);
    }
    return this.buildStatus();
  }

  controlReplay(payload: ReplayControlRequest): SystemStatus {
    if (payload.speed) this.state.settings.replay_speed = payload.speed;
    if (payload.scenario) this.state.settings.replay_scenario = payload.scenario;
    if (payload.action === "play") this.replayPlaying = true;
    else if (payload.action === "pause") this.replayPlaying = false;
    else if (payload.action === "reset") this.tickOffset = 0;
    else if (payload.action === "step") this.tickOffset += 1;
    this.persist();
    return this.buildStatus();
  }

  async forceRefresh(): Promise<SystemStatus> {
    this.tickOffset += 1;
    await this.refreshLiveFeeds(true);
    return this.buildStatus();
  }

  getUniverse(): InstrumentInfo[] {
    return getEffectiveUniverse(this.state);
  }

  addUniverseSymbol(payload: UniverseAddRequest): InstrumentInfo {
    const clean = payload.symbol.trim().toUpperCase();
    if (!SYMBOL_RE.test(clean)) throw new Error("Invalid ticker symbol format");
    const existing = getEffectiveUniverse(this.state).find((u) => u.symbol === clean);
    if (existing) throw new Error(`Symbol ${clean} already exists`);
    const created: InstrumentInfo = {
      symbol: clean,
      bse_code: payload.bse_code?.trim() || null,
      company_name: payload.company_name?.trim() || clean,
      sector: payload.sector?.trim() || "Equity",
      isin: null,
      is_fno: Boolean(payload.is_fno),
      lot_size: null,
      indices: [],
      yahoo_nse: `${clean}.NS`,
      yahoo_bse: `${clean}.BO`,
      tick_size: 0.05,
      alias_from: null,
    };
    this.state.removedSymbols = this.state.removedSymbols.filter((s) => s !== clean);
    this.state.customUniverse.push(created);
    this.persist();
    return created;
  }

  removeUniverseSymbol(symbol: string): void {
    const clean = symbol.trim().toUpperCase();
    if (!this.state.removedSymbols.includes(clean)) this.state.removedSymbols.push(clean);
    this.state.customUniverse = this.state.customUniverse.filter((u) => u.symbol !== clean);
    this.persist();
  }

  getSettings(): AppSettings {
    return { ...this.state.settings };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    this.state.settings = { ...this.state.settings, ...patch };
    this.persist();
    return { ...this.state.settings };
  }
}

export const localEngine = new LocalInPulseEngine();
