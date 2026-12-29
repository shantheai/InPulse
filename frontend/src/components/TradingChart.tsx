import { useEffect, useMemo, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type LineData,
  type MouseEventParams,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type {
  CandleBar,
  IndicatorSeries,
  OverlaySeries,
  SignalRecord,
  TradeSetup,
} from "../types/contracts";
import { formatIndianCompact, formatPrice, toChartIstTimestamp } from "../lib/format";

export type SubPaneIndicator = "rsi" | "macd";

export interface ChartOverlayConfig {
  vwap: boolean;
  ema: boolean;
  supertrend: boolean;
  bb: boolean;
  orb: boolean;
  cpr: boolean;
  markers: boolean;
}

export interface TradingChartProps {
  symbol: string;
  exchange: string;
  timeframe: string;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  signals: SignalRecord[];
  activeSetup: TradeSetup | null;
  overlayConfig: ChartOverlayConfig;
  subPane: SubPaneIndicator;
}

interface NormalizedBar {
  bar: CandleBar;
  origIndex: number;
  chartTime: UTCTimestamp;
}

interface CrosshairReadout {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timeLabel: string;
}

function formatChartUtcSecAsIst(chartTimeSec: number): string {
  // chartTimeSec already includes +19800s IST shift, so format using UTC timezone.
  const d = new Date(chartTimeSec * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mon = months[d.getUTCMonth()] ?? "";
  return `${day} ${mon} ${hh}:${mm} IST`;
}

function normalizeBars(bars: CandleBar[]): NormalizedBar[] {
  // Deduplicate by chart timestamp (keep last bar for identical timestamp) & sort strictly ascending.
  const byTime = new Map<number, NormalizedBar>();
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (!bar || !Number.isFinite(bar.time)) continue;
    const shifted = toChartIstTimestamp(bar.time) as UTCTimestamp;
    byTime.set(shifted, { bar, origIndex: i, chartTime: shifted });
  }
  return Array.from(byTime.values()).sort((a, b) => a.chartTime - b.chartTime);
}

function buildLineData(
  normalized: NormalizedBar[],
  values: Array<number | null> | undefined,
  colorFn?: (idx: number) => string,
): LineData<Time>[] {
  if (!values) return [];
  const out: LineData<Time>[] = [];
  for (const item of normalized) {
    const v = values[item.origIndex];
    if (typeof v === "number" && Number.isFinite(v)) {
      if (colorFn) {
        out.push({ time: item.chartTime, value: v, color: colorFn(item.origIndex) });
      } else {
        out.push({ time: item.chartTime, value: v });
      }
    }
  }
  return out;
}

export function TradingChart({
  symbol,
  exchange,
  timeframe,
  bars,
  overlays,
  indicators,
  signals,
  activeSetup,
  overlayConfig,
  subPane,
}: TradingChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);

  // Main pane series refs
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const vwapUpSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const vwapLoSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const ema9SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const ema21SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const ema50SeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const stSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbUpSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbMidSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbLoSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);

  // Sub-pane series refs
  const rsiSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const rsiLinesRef = useRef<IPriceLine[]>([]);
  const macdLineRef = useRef<ISeriesApi<"Line"> | null>(null);
  const macdSignalRef = useRef<ISeriesApi<"Line"> | null>(null);
  const macdHistRef = useRef<ISeriesApi<"Histogram"> | null>(null);

  // Track last loaded dataset identity so live ticks use series.update() instead of setData()
  const datasetKeyRef = useRef<string>("");
  const lastBarTimeRef = useRef<number>(-1);
  const barByChartTimeRef = useRef<Map<number, CandleBar>>(new Map());

  const [readout, setReadout] = useState<CrosshairReadout | null>(null);

  const normalized = useMemo(() => normalizeBars(bars), [bars]);

  // Create chart once & dispose cleanly on unmount (retains Apache-2.0 attributionLogo)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: "#0d121a" },
        textColor: "#94a3b8",
        fontFamily: "JetBrains Mono, ui-monospace, monospace",
        fontSize: 11,
        attributionLogo: true,
        panes: {
          separatorColor: "#1f2937",
          separatorHoverColor: "#38bdf8",
        },
      },
      grid: {
        vertLines: { color: "rgba(31, 41, 55, 0.55)" },
        horzLines: { color: "rgba(31, 41, 55, 0.55)" },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: "rgba(56, 189, 248, 0.45)", labelBackgroundColor: "#1e293b" },
        horzLine: { color: "rgba(56, 189, 248, 0.45)", labelBackgroundColor: "#1e293b" },
      },
      rightPriceScale: {
        borderColor: "#1f2937",
        scaleMargins: { top: 0.08, bottom: 0.22 },
      },
      timeScale: {
        borderColor: "#1f2937",
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
      },
      width: el.clientWidth || 640,
      height: el.clientHeight || 420,
    });

    // Main pane (paneIndex 0)
    const candleSeries = chart.addSeries(
      CandlestickSeries,
      {
        upColor: "#10b981",
        downColor: "#f43f5e",
        borderUpColor: "#10b981",
        borderDownColor: "#f43f5e",
        wickUpColor: "#10b981",
        wickDownColor: "#f43f5e",
        priceLineColor: "#38bdf8",
        priceLineStyle: LineStyle.Dotted,
      },
      0,
    );

    const volumeSeries = chart.addSeries(
      HistogramSeries,
      {
        priceFormat: { type: "volume" },
        priceScaleId: "volume",
        lastValueVisible: false,
        priceLineVisible: false,
      },
      0,
    );
    chart.priceScale("volume", 0).applyOptions({
      scaleMargins: { top: 0.8, bottom: 0 },
    });

    const vwapSeries = chart.addSeries(
      LineSeries,
      { color: "#38bdf8", lineWidth: 2, priceLineVisible: false, lastValueVisible: false, title: "VWAP" },
      0,
    );
    const vwapUpSeries = chart.addSeries(
      LineSeries,
      {
        color: "rgba(56, 189, 248, 0.45)",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );
    const vwapLoSeries = chart.addSeries(
      LineSeries,
      {
        color: "rgba(56, 189, 248, 0.45)",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );

    const ema9Series = chart.addSeries(
      LineSeries,
      { color: "#facc15", lineWidth: 1, priceLineVisible: false, lastValueVisible: false, title: "E9" },
      0,
    );
    const ema21Series = chart.addSeries(
      LineSeries,
      { color: "#fb923c", lineWidth: 1, priceLineVisible: false, lastValueVisible: false, title: "E21" },
      0,
    );
    const ema50Series = chart.addSeries(
      LineSeries,
      { color: "#a78bfa", lineWidth: 2, priceLineVisible: false, lastValueVisible: false, title: "E50" },
      0,
    );

    const stSeries = chart.addSeries(
      LineSeries,
      { color: "#10b981", lineWidth: 2, priceLineVisible: false, lastValueVisible: false, title: "ST" },
      0,
    );

    const bbUpSeries = chart.addSeries(
      LineSeries,
      {
        color: "rgba(148, 163, 184, 0.55)",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );
    const bbMidSeries = chart.addSeries(
      LineSeries,
      {
        color: "rgba(148, 163, 184, 0.35)",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );
    const bbLoSeries = chart.addSeries(
      LineSeries,
      {
        color: "rgba(148, 163, 184, 0.55)",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        priceLineVisible: false,
        lastValueVisible: false,
      },
      0,
    );

    // Sub-pane (paneIndex 1): RSI & MACD series share pane 1 with visibility toggled
    const rsiSeries = chart.addSeries(
      LineSeries,
      { color: "#38bdf8", lineWidth: 2, title: "RSI(14)", priceLineVisible: false },
      1,
    );
    const rsi70 = rsiSeries.createPriceLine({
      price: 70,
      color: "rgba(244, 63, 94, 0.55)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: "70",
    });
    const rsi30 = rsiSeries.createPriceLine({
      price: 30,
      color: "rgba(16, 185, 129, 0.55)",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: "30",
    });

    const macdHist = chart.addSeries(
      HistogramSeries,
      { priceLineVisible: false, lastValueVisible: false, visible: false },
      1,
    );
    const macdLine = chart.addSeries(
      LineSeries,
      { color: "#38bdf8", lineWidth: 2, title: "MACD", priceLineVisible: false, visible: false },
      1,
    );
    const macdSignal = chart.addSeries(
      LineSeries,
      { color: "#f59e0b", lineWidth: 1, title: "SIG", priceLineVisible: false, visible: false },
      1,
    );

    const panes = chart.panes();
    if (panes[0] && panes[1]) {
      panes[0].setStretchFactor(0.74);
      panes[1].setStretchFactor(0.26);
    }

    const markersPlugin = createSeriesMarkers(candleSeries, []);

    const onCrosshairMove = (param: MouseEventParams<Time>): void => {
      const t = param.time;
      if (typeof t === "number") {
        const hit = barByChartTimeRef.current.get(t);
        if (hit) {
          setReadout({
            open: hit.open,
            high: hit.high,
            low: hit.low,
            close: hit.close,
            volume: hit.volume,
            timeLabel: formatChartUtcSecAsIst(t),
          });
          return;
        }
      }
      setReadout(null);
    };
    chart.subscribeCrosshairMove(onCrosshairMove);

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;
    vwapSeriesRef.current = vwapSeries;
    vwapUpSeriesRef.current = vwapUpSeries;
    vwapLoSeriesRef.current = vwapLoSeries;
    ema9SeriesRef.current = ema9Series;
    ema21SeriesRef.current = ema21Series;
    ema50SeriesRef.current = ema50Series;
    stSeriesRef.current = stSeries;
    bbUpSeriesRef.current = bbUpSeries;
    bbMidSeriesRef.current = bbMidSeries;
    bbLoSeriesRef.current = bbLoSeries;
    rsiSeriesRef.current = rsiSeries;
    rsiLinesRef.current = [rsi70, rsi30];
    macdLineRef.current = macdLine;
    macdSignalRef.current = macdSignal;
    macdHistRef.current = macdHist;
    markersPluginRef.current = markersPlugin;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          chart.applyOptions({ width: Math.floor(width), height: Math.floor(height) });
        }
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.unsubscribeCrosshairMove(onCrosshairMove);
      datasetKeyRef.current = "";
      lastBarTimeRef.current = -1;
      priceLinesRef.current = [];
      rsiLinesRef.current = [];
      markersPluginRef.current = null;
      chart.remove();
      chartRef.current = null;
    };
  }, []);

  // Update candles & volume: setData() on symbol/tf reload, series.update() on live ticks
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    if (!candleSeries || !volumeSeries) return;

    const map = new Map<number, CandleBar>();
    for (const item of normalized) {
      map.set(item.chartTime, item.bar);
    }
    barByChartTimeRef.current = map;

    const firstTime = normalized[0]?.chartTime ?? -1;
    const last = normalized[normalized.length - 1];
    const nextKey = `${symbol}|${exchange}|${timeframe}|${firstTime}`;

    const isIncremental =
      last !== undefined &&
      datasetKeyRef.current === nextKey &&
      normalized.length > 1 &&
      last.chartTime >= lastBarTimeRef.current &&
      lastBarTimeRef.current !== -1;

    if (isIncremental && last) {
      candleSeries.update({
        time: last.chartTime,
        open: last.bar.open,
        high: last.bar.high,
        low: last.bar.low,
        close: last.bar.close,
      });
      volumeSeries.update({
        time: last.chartTime,
        value: last.bar.volume,
        color:
          last.bar.close >= last.bar.open
            ? "rgba(16, 185, 129, 0.35)"
            : "rgba(244, 63, 94, 0.35)",
      });
      lastBarTimeRef.current = last.chartTime;
      return;
    }

    const candleData: CandlestickData<Time>[] = normalized.map((n) => ({
      time: n.chartTime,
      open: n.bar.open,
      high: n.bar.high,
      low: n.bar.low,
      close: n.bar.close,
    }));
    const volumeData: HistogramData<Time>[] = normalized.map((n) => ({
      time: n.chartTime,
      value: n.bar.volume,
      color:
        n.bar.close >= n.bar.open
          ? "rgba(16, 185, 129, 0.35)"
          : "rgba(244, 63, 94, 0.35)",
    }));

    candleSeries.setData(candleData);
    volumeSeries.setData(volumeData);

    datasetKeyRef.current = nextKey;
    lastBarTimeRef.current = last?.chartTime ?? -1;

    if (normalized.length > 0) {
      chartRef.current?.timeScale().fitContent();
    }
  }, [normalized, symbol, exchange, timeframe]);

  // Update main-pane indicator overlays
  useEffect(() => {
    vwapSeriesRef.current?.applyOptions({ visible: overlayConfig.vwap });
    vwapUpSeriesRef.current?.applyOptions({ visible: overlayConfig.vwap });
    vwapLoSeriesRef.current?.applyOptions({ visible: overlayConfig.vwap });
    ema9SeriesRef.current?.applyOptions({ visible: overlayConfig.ema });
    ema21SeriesRef.current?.applyOptions({ visible: overlayConfig.ema });
    ema50SeriesRef.current?.applyOptions({ visible: overlayConfig.ema });
    stSeriesRef.current?.applyOptions({ visible: overlayConfig.supertrend });
    bbUpSeriesRef.current?.applyOptions({ visible: overlayConfig.bb });
    bbMidSeriesRef.current?.applyOptions({ visible: overlayConfig.bb });
    bbLoSeriesRef.current?.applyOptions({ visible: overlayConfig.bb });

    if (!overlays || normalized.length === 0) {
      vwapSeriesRef.current?.setData([]);
      vwapUpSeriesRef.current?.setData([]);
      vwapLoSeriesRef.current?.setData([]);
      ema9SeriesRef.current?.setData([]);
      ema21SeriesRef.current?.setData([]);
      ema50SeriesRef.current?.setData([]);
      stSeriesRef.current?.setData([]);
      bbUpSeriesRef.current?.setData([]);
      bbMidSeriesRef.current?.setData([]);
      bbLoSeriesRef.current?.setData([]);
      return;
    }

    vwapSeriesRef.current?.setData(
      overlayConfig.vwap ? buildLineData(normalized, overlays.vwap) : [],
    );
    vwapUpSeriesRef.current?.setData(
      overlayConfig.vwap ? buildLineData(normalized, overlays.vwap_upper_1) : [],
    );
    vwapLoSeriesRef.current?.setData(
      overlayConfig.vwap ? buildLineData(normalized, overlays.vwap_lower_1) : [],
    );
    ema9SeriesRef.current?.setData(
      overlayConfig.ema ? buildLineData(normalized, overlays.ema9) : [],
    );
    ema21SeriesRef.current?.setData(
      overlayConfig.ema ? buildLineData(normalized, overlays.ema21) : [],
    );
    ema50SeriesRef.current?.setData(
      overlayConfig.ema ? buildLineData(normalized, overlays.ema50) : [],
    );
    stSeriesRef.current?.setData(
      overlayConfig.supertrend
        ? buildLineData(normalized, overlays.supertrend, (idx) => {
            const dir = overlays.supertrend_dir[idx];
            return dir === -1 ? "#f43f5e" : "#10b981";
          })
        : [],
    );
    bbUpSeriesRef.current?.setData(
      overlayConfig.bb ? buildLineData(normalized, overlays.bb_upper) : [],
    );
    bbMidSeriesRef.current?.setData(
      overlayConfig.bb ? buildLineData(normalized, overlays.bb_mid) : [],
    );
    bbLoSeriesRef.current?.setData(
      overlayConfig.bb ? buildLineData(normalized, overlays.bb_lower) : [],
    );
  }, [normalized, overlays, overlayConfig]);

  // Update sub-pane RSI / MACD
  useEffect(() => {
    const isRsi = subPane === "rsi";
    rsiSeriesRef.current?.applyOptions({ visible: isRsi });
    for (const line of rsiLinesRef.current) {
      line.applyOptions({ lineVisible: isRsi, axisLabelVisible: isRsi });
    }
    macdLineRef.current?.applyOptions({ visible: !isRsi });
    macdSignalRef.current?.applyOptions({ visible: !isRsi });
    macdHistRef.current?.applyOptions({ visible: !isRsi });

    if (!indicators || normalized.length === 0) {
      rsiSeriesRef.current?.setData([]);
      macdLineRef.current?.setData([]);
      macdSignalRef.current?.setData([]);
      macdHistRef.current?.setData([]);
      return;
    }

    if (isRsi) {
      rsiSeriesRef.current?.setData(buildLineData(normalized, indicators.rsi14));
      macdLineRef.current?.setData([]);
      macdSignalRef.current?.setData([]);
      macdHistRef.current?.setData([]);
    } else {
      rsiSeriesRef.current?.setData([]);
      macdLineRef.current?.setData(buildLineData(normalized, indicators.macd));
      macdSignalRef.current?.setData(buildLineData(normalized, indicators.macd_signal));
      const histData: HistogramData<Time>[] = [];
      for (const item of normalized) {
        const v = indicators.macd_hist[item.origIndex];
        if (typeof v === "number" && Number.isFinite(v)) {
          histData.push({
            time: item.chartTime,
            value: v,
            color: v >= 0 ? "rgba(16, 185, 129, 0.55)" : "rgba(244, 63, 94, 0.55)",
          });
        }
      }
      macdHistRef.current?.setData(histData);
    }
  }, [normalized, indicators, subPane]);

  // Update signal markers using LWC v5 createSeriesMarkers primitive
  useEffect(() => {
    const plugin = markersPluginRef.current;
    if (!plugin) return;

    if (!overlayConfig.markers || normalized.length === 0 || signals.length === 0) {
      plugin.setMarkers([]);
      return;
    }

    const firstTime = normalized[0]?.chartTime ?? 0;
    const lastTime = normalized[normalized.length - 1]?.chartTime ?? 0;

    const findNearestBarTime = (createdMs: number): UTCTimestamp | null => {
      const target = toChartIstTimestamp(Math.floor(createdMs / 1000));
      if (target < firstTime - 3600 || target > lastTime + 3600) return null;
      let best: UTCTimestamp | null = null;
      let bestDiff = Number.POSITIVE_INFINITY;
      for (const n of normalized) {
        const diff = Math.abs(n.chartTime - target);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = n.chartTime;
        }
      }
      return best;
    };

    const markers: SeriesMarker<Time>[] = [];
    for (const sig of signals) {
      if (sig.symbol !== symbol) continue;
      const barTime = findNearestBarTime(sig.created_at_ms);
      if (barTime === null) continue;
      const isLong = sig.direction === "LONG";
      markers.push({
        time: barTime,
        position: isLong ? "belowBar" : "aboveBar",
        shape: isLong ? "arrowUp" : "arrowDown",
        color: isLong ? "#10b981" : "#f43f5e",
        text: isLong ? "L" : "S",
      });
    }
    markers.sort((a, b) => Number(a.time) - Number(b.time));
    plugin.setMarkers(markers);
  }, [normalized, signals, symbol, overlayConfig.markers]);

  // Update price lines: ORB, CPR/Pivots, and Active Setup (Entry/SL/T1/T2)
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) return;

    for (const line of priceLinesRef.current) {
      candleSeries.removePriceLine(line);
    }
    priceLinesRef.current = [];

    const addLine = (price: number | null | undefined, color: string, title: string, style: LineStyle): void => {
      if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) return;
      priceLinesRef.current.push(
        candleSeries.createPriceLine({
          price,
          color,
          lineWidth: 1,
          lineStyle: style,
          axisLabelVisible: true,
          title,
        }),
      );
    };

    if (overlayConfig.orb && overlays?.orb_15m) {
      addLine(overlays.orb_15m.high, "#38bdf8", "ORB H", LineStyle.Dashed);
      addLine(overlays.orb_15m.low, "#38bdf8", "ORB L", LineStyle.Dashed);
    }

    if (overlayConfig.cpr && overlays?.cpr) {
      addLine(overlays.cpr.tc, "#a78bfa", "TC", LineStyle.Dotted);
      addLine(overlays.cpr.pivot, "#c084fc", "P", LineStyle.Dotted);
      addLine(overlays.cpr.bc, "#a78bfa", "BC", LineStyle.Dotted);
      addLine(overlays.cpr.r1, "rgba(244,63,94,0.7)", "R1", LineStyle.SparseDotted);
      addLine(overlays.cpr.s1, "rgba(16,185,129,0.7)", "S1", LineStyle.SparseDotted);
    }

    if (activeSetup) {
      addLine(activeSetup.entry_zone.ref, "#38bdf8", "ENTRY", LineStyle.Solid);
      addLine(activeSetup.stop_loss, "#f43f5e", "SL", LineStyle.Dashed);
      addLine(activeSetup.target_1, "#10b981", "T1", LineStyle.Dashed);
      addLine(activeSetup.target_2, "#34d399", "T2", LineStyle.Dotted);
    }
  }, [overlays, overlayConfig.orb, overlayConfig.cpr, activeSetup]);

  const activeBar = readout ?? (
    normalized.length > 0
      ? (() => {
          const last = normalized[normalized.length - 1];
          if (!last) return null;
          return {
            open: last.bar.open,
            high: last.bar.high,
            low: last.bar.low,
            close: last.bar.close,
            volume: last.bar.volume,
            timeLabel: formatChartUtcSecAsIst(last.chartTime),
          };
        })()
      : null
  );

  return (
    <div className="relative w-full h-full min-h-[380px] rounded-lg overflow-hidden border border-[#1f2937] bg-[#0d121a]">
      {/* OHLCV Legend Readout */}
      {activeBar && (
        <div className="absolute top-2 left-2.5 z-10 pointer-events-none flex flex-wrap items-center gap-x-3 gap-y-0.5 px-2.5 py-1 rounded bg-[#0b0e14]/82 border border-[#1f2937]/80 text-[11px] backdrop-blur-sm">
          <span className="num font-semibold text-[#e5e7eb]">
            {symbol} · {timeframe}
          </span>
          <span className="num text-[#94a3b8]">{activeBar.timeLabel}</span>
          <span className="num text-[#94a3b8]">
            O <span className="text-[#e5e7eb]">{formatPrice(activeBar.open)}</span>
          </span>
          <span className="num text-[#94a3b8]">
            H <span className="text-emerald-400">{formatPrice(activeBar.high)}</span>
          </span>
          <span className="num text-[#94a3b8]">
            L <span className="text-rose-400">{formatPrice(activeBar.low)}</span>
          </span>
          <span className="num text-[#94a3b8]">
            C{" "}
            <span className={activeBar.close >= activeBar.open ? "text-emerald-400" : "text-rose-400"}>
              {formatPrice(activeBar.close)}
            </span>
          </span>
          <span className="num text-[#94a3b8]">
            Vol <span className="text-[#e5e7eb]">{formatIndianCompact(activeBar.volume)}</span>
          </span>
        </div>
      )}

      {bars.length === 0 && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#0d121a]/90 text-sm text-[#94a3b8]">
          No intraday candles available for {symbol} ({exchange} · {timeframe})
        </div>
      )}

      <div ref={containerRef} className="w-full h-full min-h-[380px]" />
    </div>
  );
}
