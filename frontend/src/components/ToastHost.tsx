import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Bell, CheckCircle2, Info, X } from "lucide-react";

export type ToastKind = "alert" | "info" | "success" | "error";

export const MAX_VISIBLE_TOASTS = 3;

export interface ToastItem {
  id: string;
  title: string;
  message: string;
  kind: ToastKind;
  count?: number;
  updatedAt?: number;
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
}

export interface ToastHostProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

function toastKey(item: Pick<ToastItem, "kind" | "title" | "message">): string {
  return `${item.kind}::${item.title}::${item.message}`;
}

function ToastCard({ item, onDismiss }: { item: ToastItem; onDismiss: (id: string) => void }) {
  const [paused, setPaused] = useState(false);
  const timerRef = useRef<number | null>(null);
  const duration = item.durationMs ?? (item.kind === "error" ? 9000 : 6000);
  const repeatCount = item.count ?? 1;

  useEffect(() => {
    if (paused || duration <= 0) return;
    timerRef.current = window.setTimeout(() => onDismiss(item.id), duration);
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [duration, item.id, item.updatedAt, repeatCount, onDismiss, paused]);

  const accentClass =
    item.kind === "success"
      ? "border-l-emerald-400"
      : item.kind === "error"
        ? "border-l-rose-400"
        : item.kind === "alert"
          ? "border-l-amber-400"
          : "border-l-sky-400";

  const Icon =
    item.kind === "success"
      ? CheckCircle2
      : item.kind === "error"
        ? AlertTriangle
        : item.kind === "alert"
          ? Bell
          : Info;

  const iconColor =
    item.kind === "success"
      ? "text-emerald-400"
      : item.kind === "error"
        ? "text-rose-400"
        : item.kind === "alert"
          ? "text-amber-400"
          : "text-sky-400";

  return (
    <div
      className={`toast-popover border-l-4 ${accentClass} p-3 pointer-events-auto max-w-sm w-full`}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <div className="flex items-start gap-2.5">
        <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${iconColor}`} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <div className="text-xs font-semibold text-[#e5e7eb] leading-snug truncate">
              {item.title}
            </div>
            {repeatCount > 1 && (
              <span
                className="num shrink-0 px-1.5 py-0.5 rounded-full bg-slate-800 border border-slate-600 text-[10px] font-semibold leading-none text-[#e5e7eb]"
                aria-label={`Repeated ${repeatCount} times`}
              >
                ×{repeatCount}
              </span>
            )}
          </div>
          <div className="text-[11px] text-[#94a3b8] mt-0.5 leading-snug break-words">
            {item.message}
          </div>
          {item.actionLabel && item.onAction && (
            <button
              type="button"
              onClick={() => {
                item.onAction?.();
                onDismiss(item.id);
              }}
              className="mt-1.5 text-[11px] font-medium text-sky-400 hover:text-sky-300 underline underline-offset-2 cursor-pointer"
            >
              {item.actionLabel}
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => onDismiss(item.id)}
          aria-label={`Dismiss notification: ${item.title}`}
          className="p-1 rounded text-[#94a3b8] hover:text-[#e5e7eb] hover:bg-slate-800/80 transition-colors cursor-pointer"
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export function ToastHost({ toasts, onDismiss }: ToastHostProps) {
  const visibleToasts = useMemo(() => {
    const deduped = new Map<string, ToastItem>();
    for (const item of toasts) {
      const key = toastKey(item);
      const prev = deduped.get(key);
      if (prev) {
        deduped.delete(key);
        deduped.set(key, {
          ...item,
          id: prev.id,
          count: (prev.count ?? 1) + (item.count ?? 1),
          updatedAt: Math.max(prev.updatedAt ?? 0, item.updatedAt ?? 0),
        });
      } else {
        deduped.set(key, item);
      }
    }
    return Array.from(deduped.values()).slice(-MAX_VISIBLE_TOASTS);
  }, [toasts]);

  const latest = visibleToasts[visibleToasts.length - 1];

  return (
    <>
      <div
        aria-live="polite"
        aria-atomic="true"
        className="sr-only-status"
      >
        {latest
          ? `${latest.title}: ${latest.message}${(latest.count ?? 1) > 1 ? ` (${latest.count} times)` : ""}`
          : ""}
      </div>
      <div
        role="region"
        aria-label="Notifications"
        className="fixed bottom-16 md:bottom-auto md:top-16 right-4 left-4 md:left-auto z-[60] flex flex-col gap-2 pointer-events-none md:max-w-sm md:w-[calc(100vw-2rem)]"
      >
        {visibleToasts.map((item) => (
          <ToastCard key={item.id} item={item} onDismiss={onDismiss} />
        ))}
      </div>
    </>
  );
}
