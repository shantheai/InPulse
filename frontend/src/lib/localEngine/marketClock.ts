import type { MarketClockInfo, MarketState } from "../../types/contracts";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const HOLIDAYS_2026: Readonly<Record<string, string>> = {
  "2026-01-26": "Republic Day",
  "2026-03-03": "Holi",
  "2026-03-26": "Shri Ram Navami",
  "2026-03-31": "Mahavir Jayanti",
  "2026-04-03": "Good Friday",
  "2026-04-14": "Dr. B.R. Ambedkar Jayanti",
  "2026-05-01": "Maharashtra Day",
  "2026-05-28": "Bakri Id",
  "2026-06-26": "Muharram",
  "2026-09-14": "Ganesh Chaturthi",
  "2026-10-02": "Mahatma Gandhi Jayanti",
  "2026-10-20": "Dussehra",
  "2026-11-10": "Diwali-Balipratipada",
  "2026-11-24": "Prakash Gurpurb Sri Guru Nanak Dev",
  "2026-12-25": "Christmas",
};

function toIstDate(nowMs: number): Date {
  return new Date(nowMs + IST_OFFSET_MS);
}

export function formatIstIso(nowMs: number): string {
  const ist = toIstDate(nowMs);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const d = String(ist.getUTCDate()).padStart(2, "0");
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const mm = String(ist.getUTCMinutes()).padStart(2, "0");
  const ss = String(ist.getUTCSeconds()).padStart(2, "0");
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}+05:30`;
}

export function istDateKey(nowMs: number): string {
  const ist = toIstDate(nowMs);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const d = String(ist.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getMarketClock(nowMs: number = Date.now()): MarketClockInfo {
  const ist = toIstDate(nowMs);
  const day = ist.getUTCDay(); // 0=Sun, 6=Sat
  const dateKey = istDateKey(nowMs);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const seconds = ist.getUTCSeconds();
  const totalSec = minutes * 60 + seconds;
  const holidayName = HOLIDAYS_2026[dateKey] ?? null;

  let marketState: MarketState = "CLOSED";
  let subPhase = "POST_MARKET";
  let isOpen = false;
  let elapsedMin = 0;
  let countdownSec = 0;
  let countdownLabel = "Opens 09:15 IST";

  const preOpenStart = 9 * 60 * 60;
  const openStart = (9 * 60 + 15) * 60;
  const closeStart = (15 * 60 + 30) * 60;
  const postEnd = (16 * 60) * 60;

  if (day === 0 || day === 6) {
    marketState = "WEEKEND";
    subPhase = day === 6 ? "SATURDAY" : "SUNDAY";
    const daysToMon = day === 6 ? 2 : 1;
    countdownSec = Math.max(0, daysToMon * 86400 - totalSec + openStart);
    countdownLabel = "Opens Mon 09:15 IST";
  } else if (holidayName) {
    marketState = "HOLIDAY";
    subPhase = "EXCHANGE_HOLIDAY";
    countdownSec = Math.max(0, 86400 - totalSec + openStart);
    countdownLabel = `Holiday: ${holidayName}`;
  } else if (totalSec >= preOpenStart && totalSec < openStart) {
    marketState = "PRE_OPEN";
    subPhase = totalSec < preOpenStart + 480 ? "ORDER_ENTRY" : "MATCHING";
    countdownSec = openStart - totalSec;
    countdownLabel = "Market open in";
  } else if (totalSec >= openStart && totalSec < closeStart) {
    marketState = "OPEN";
    isOpen = true;
    elapsedMin = Math.floor((totalSec - openStart) / 60);
    subPhase = totalSec >= (15 * 60 + 15) * 60 ? "CLOSING_WINDOW" : "CONTINUOUS";
    countdownSec = closeStart - totalSec;
    countdownLabel = "Closes in";
  } else if (totalSec >= closeStart && totalSec < postEnd) {
    marketState = "CLOSING";
    subPhase = "CAS_POST_CLOSE";
    countdownSec = postEnd - totalSec;
    countdownLabel = "Post-close ends in";
  } else {
    marketState = "CLOSED";
    subPhase = totalSec < preOpenStart ? "PRE_SESSION" : "POST_MARKET";
    countdownSec = totalSec < preOpenStart ? openStart - totalSec : 86400 - totalSec + openStart;
    countdownLabel = totalSec < preOpenStart ? "Opens in" : "Next open in";
  }

  return {
    market_state: marketState,
    market_sub_phase: subPhase,
    session_regime: isOpen ? (elapsedMin < 15 ? "OPENING_RANGE" : elapsedMin > 345 ? "CLOSING_DRIVE" : "INTRADAY") : "OFF_HOURS",
    is_continuous_open: isOpen,
    ist_now: formatIstIso(nowMs),
    utc_now: new Date(nowMs).toISOString(),
    next_open_at_ist: null,
    countdown_label: countdownLabel,
    countdown_sec: Math.max(0, Math.floor(countdownSec)),
    session_elapsed_minutes: elapsedMin,
    holiday_name: holidayName,
    special_session_label: null,
  };
}
