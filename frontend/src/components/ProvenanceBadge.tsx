import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Clock, Database, Radio, Sparkles, WifiOff } from "lucide-react";
import type { ProvenanceMeta } from "../types/contracts";
import { formatIsoIstTime } from "../lib/format";

export interface ProvenanceBadgeProps {
  meta: ProvenanceMeta | null | undefined;
  compact?: boolean;
}

interface BadgeStyle {
  label: string;
  classes: string;
  dotClass: string;
  icon: "live" | "yahoo" | "replay" | "sim" | "closed" | "stale";
}

function getBadgeStyle(meta: ProvenanceMeta): BadgeStyle {
  if (meta.stale) {
    return {
      label: `STALE · ${meta.source.replace(/_/g, " ")}`,
      classes: "bg-amber-500/15 text-amber-300 border-amber-500/40",
      dotClass: "bg-amber-400",
      icon: "stale",
    };
  }
  if (meta.source === "HISTORICAL_REPLAY") {
    return {
      label: "REPLAY",
      classes: "bg-amber-500/15 text-amber-300 border-amber-500/40",
      dotClass: "bg-amber-400",
      icon: "replay",
    };
  }
  if (meta.source === "SIMULATION") {
    return {
      label: "SIMULATION",
      classes: "bg-amber-500/15 text-amber-300 border-amber-500/40",
      dotClass: "bg-amber-400",
      icon: "sim",
    };
  }
  if (meta.source === "YAHOO_FALLBACK") {
    return {
      label: meta.delay_minutes > 0 ? `YAHOO · ${meta.delay_minutes}m DELAYED` : "YAHOO / DELAYED",
      classes: "bg-purple-500/15 text-purple-200 border-purple-400/45",
      dotClass: "bg-purple-300",
      icon: "yahoo",
    };
  }
  if (meta.market_state !== "OPEN" && !meta.is_live) {
    return {
      label: `${meta.market_state.replace(/_/g, " ")}`,
      classes: "bg-slate-700/40 text-slate-200 border-slate-600/60",
      dotClass: "bg-slate-400",
      icon: "closed",
    };
  }
  if (meta.is_live && meta.delay_minutes === 0 && meta.market_state === "OPEN") {
    return {
      label: "LIVE",
      classes: "bg-emerald-500/15 text-emerald-300 border-emerald-500/45",
      dotClass: "bg-emerald-400",
      icon: "live",
    };
  }
  return {
    label: meta.delay_minutes > 0 ? `${meta.delay_minutes}m DELAYED` : meta.source.replace(/_/g, " "),
    classes: "bg-amber-500/15 text-amber-300 border-amber-500/40",
    dotClass: "bg-amber-400",
    icon: "stale",
  };
}

function BadgeIcon({ kind }: { kind: BadgeStyle["icon"] }) {
  switch (kind) {
    case "live":
      return <Radio className="w-3 h-3 shrink-0" aria-hidden="true" />;
    case "yahoo":
      return <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />;
    case "replay":
      return <Database className="w-3 h-3 shrink-0" aria-hidden="true" />;
    case "sim":
      return <Sparkles className="w-3 h-3 shrink-0" aria-hidden="true" />;
    case "stale":
      return <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />;
    case "closed":
      return <WifiOff className="w-3 h-3 shrink-0" aria-hidden="true" />;
  }
}

export function ProvenanceBadge({ meta, compact = false }: ProvenanceBadgeProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!meta) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border bg-slate-800/70 text-slate-300 border-slate-700">
        <span className="w-1.5 h-1.5 rounded-full bg-slate-400" aria-hidden="true" />
        CONNECTING
      </span>
    );
  }

  const style = getBadgeStyle(meta);

  return (
    <div
      ref={rootRef}
      className="relative inline-flex"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] font-semibold tracking-wide whitespace-nowrap transition-colors cursor-pointer ${style.classes}`}
      >
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${style.dotClass}`} aria-hidden="true" />
        <BadgeIcon kind={style.icon} />
        <span>{style.label}</span>
        {!compact && (
          <span className="num text-[10px] opacity-90 pl-1 border-l border-current/25">
            {Math.round(meta.latency_ms)}ms
          </span>
        )}
      </button>

      {open && (
        <div
          id={panelId}
          role="region"
          aria-label="Data source provenance details"
          className="absolute right-0 top-full mt-2 z-50 w-72 rounded-lg border border-[#2c384b] bg-[#131924] p-3 text-xs shadow-2xl"
        >
          <div className="flex items-center justify-between pb-2 mb-2 border-b border-[#1f2937]">
            <span className="font-semibold text-[#e5e7eb]">Data Provenance</span>
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                meta.is_live
                  ? "bg-emerald-500/20 text-emerald-300"
                  : "bg-amber-500/20 text-amber-300"
              }`}
            >
              {meta.is_live ? "LIVE STREAM" : "NON-LIVE"}
            </span>
          </div>
          <dl className="grid grid-cols-[100px_1fr] gap-y-1.5 gap-x-2 text-[11px]">
            <dt className="text-[#94a3b8]">Source</dt>
            <dd className="num text-[#e5e7eb] font-medium">{meta.source}</dd>

            <dt className="text-[#94a3b8]">Exchange</dt>
            <dd className="num text-[#e5e7eb]">{meta.exchange}</dd>

            <dt className="text-[#94a3b8]">Delay</dt>
            <dd className={`num ${meta.delay_minutes > 0 ? "text-amber-300 font-semibold" : "text-[#e5e7eb]"}`}>
              {meta.delay_minutes > 0 ? `${meta.delay_minutes} min delayed` : "0 min"}
            </dd>

            <dt className="text-[#94a3b8]">Latency</dt>
            <dd className="num text-[#e5e7eb]">{Math.round(meta.latency_ms)} ms</dd>

            <dt className="text-[#94a3b8]">Session</dt>
            <dd className="text-[#e5e7eb]">
              {meta.market_state}
              {meta.market_sub_phase ? ` · ${meta.market_sub_phase}` : ""}
            </dd>

            <dt className="text-[#94a3b8]">As of (IST)</dt>
            <dd className="num text-[#e5e7eb]">{formatIsoIstTime(meta.as_of_timestamp_ist)}</dd>

            <dt className="text-[#94a3b8]">Stale</dt>
            <dd className={meta.stale ? "text-amber-300 font-semibold" : "text-emerald-300"}>
              {meta.stale ? "Yes" : "No"}
            </dd>

            {meta.fallback_reason && (
              <>
                <dt className="text-[#94a3b8]">Reason</dt>
                <dd className="text-amber-200 leading-snug">{meta.fallback_reason}</dd>
              </>
            )}
          </dl>
          <p className="mt-2.5 pt-2 border-t border-[#1f2937] text-[10px] text-[#94a3b8] leading-snug">
            {meta.disclaimer}
          </p>
        </div>
      )}
    </div>
  );
}
