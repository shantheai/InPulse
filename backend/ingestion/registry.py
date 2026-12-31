"""Scalable Pluggable Data-Provider Registry & Data Provenance Safeguards.

Addresses production licensing honesty:
- Separates legal official EOD sources (NSE Bhavcopy / EQUITY_L) from temporary
  research fallbacks (Yahoo Finance) and licensed real-time broker/exchange feeds.
- Zero hardcoded credentials: broker/exchange adapters auto-activate only when
  the user explicitly sets environment variables.
"""

from __future__ import annotations

import os
from dataclasses import asdict, dataclass
from typing import Any


@dataclass(frozen=True)
class DataProviderSpec:
    provider_id: str
    name: str
    tier: str  # FREE_OFFICIAL | FREE_RESEARCH | FREE_BROKER_API | COMMERCIAL_LICENSED | OFFLINE_REPLAY
    is_live_capable: bool
    redistribution_safe: bool
    cost_label: str
    env_keys_required: tuple[str, ...]
    provenance_note: str

    def to_status_dict(self) -> dict[str, Any]:
        configured = (
            True
            if not self.env_keys_required
            else all(bool(os.environ.get(k, "").strip()) for k in self.env_keys_required)
        )
        d = asdict(self)
        d["configured"] = configured
        d["status"] = "READY" if configured else "AWAITING_API_KEY"
        return d


PROVIDER_SPECS: tuple[DataProviderSpec, ...] = (
    DataProviderSpec(
        provider_id="NSE_BHAVCOPY_EOD",
        name="NSE Official Bhavcopy & EQUITY_L Master",
        tier="FREE_OFFICIAL",
        is_live_capable=False,
        redistribution_safe=True,
        cost_label="₹0 / month",
        env_keys_required=(),
        provenance_note="Official daily EOD archives & 2,669-equity security master (research & EOD screening).",
    ),
    DataProviderSpec(
        provider_id="HISTORICAL_REPLAY",
        name="Deterministic Historical Replay Engine",
        tier="OFFLINE_REPLAY",
        is_live_capable=False,
        redistribution_safe=True,
        cost_label="₹0 / month",
        env_keys_required=(),
        provenance_note="Always labeled is_live=False; ideal for offline testing, backtesting & CI.",
    ),
    DataProviderSpec(
        provider_id="YAHOO_FALLBACK",
        name="Yahoo Finance Public Research Fallback",
        tier="FREE_RESEARCH",
        is_live_capable=False,
        redistribution_safe=False,
        cost_label="₹0 / month (personal research)",
        env_keys_required=(),
        provenance_note="Personal research fallback only; .BO/^BSESN flagged 15m delayed. Do not redistribute commercially.",
    ),
    DataProviderSpec(
        provider_id="ANGEL_ONE_SMARTAPI",
        name="Angel One SmartAPI (WebSocket L1)",
        tier="FREE_BROKER_API",
        is_live_capable=True,
        redistribution_safe=False,
        cost_label="₹0 API (broker account)",
        env_keys_required=("ANGEL_API_KEY", "ANGEL_CLIENT_CODE"),
        provenance_note="Plug-in live feed adapter for personal trading with your own broker credentials.",
    ),
    DataProviderSpec(
        provider_id="UPSTOX_V2",
        name="Upstox Developer API v2",
        tier="FREE_BROKER_API",
        is_live_capable=True,
        redistribution_safe=False,
        cost_label="₹0 API (broker account)",
        env_keys_required=("UPSTOX_ACCESS_TOKEN",),
        provenance_note="Plug-in live NSE/BSE feed adapter for personal account sessions.",
    ),
    DataProviderSpec(
        provider_id="FYERS_V3",
        name="FYERS Standard API v3",
        tier="FREE_BROKER_API",
        is_live_capable=True,
        redistribution_safe=False,
        cost_label="₹0 API (broker account)",
        env_keys_required=("FYERS_APP_ID", "FYERS_ACCESS_TOKEN"),
        provenance_note="Plug-in live intraday data adapter using official OAuth token.",
    ),
    DataProviderSpec(
        provider_id="LICENSED_NSE_L1",
        name="Licensed NSE/BSE Snapshot L1 Feed",
        tier="COMMERCIAL_LICENSED",
        is_live_capable=True,
        redistribution_safe=True,
        cost_label="₹23.45L/yr+ (exchange tariff)",
        env_keys_required=("NSE_LICENSED_FEED_URL", "NSE_LICENSED_API_KEY"),
        provenance_note="Required before launching a public commercial multi-user real-time platform.",
    ),
)


def list_provider_statuses() -> list[dict[str, Any]]:
    return [spec.to_status_dict() for spec in PROVIDER_SPECS]
