"""Resilience guards: TokenBucketRateLimiter, TTLCache, and exponential-backoff CircuitBreaker."""

from __future__ import annotations

import asyncio
import threading
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from typing import Any, Literal, Optional, TypeVar

from backend.config import CIRCUIT_BREAKER_DEFAULTS, RATE_LIMITS
from backend.ingestion.base import CircuitOpenError
from backend.schemas import ProviderHealth

T = TypeVar("T")

CircuitState = Literal["CLOSED", "OPEN", "HALF_OPEN"]


class _BucketState:
    __slots__ = ("tokens", "last_refill")

    def __init__(self, burst: float, now: float) -> None:
        self.tokens = float(burst)
        self.last_refill = now


class TokenBucketRateLimiter:
    """Async per-host token-bucket rate limiter."""

    def __init__(
        self,
        limits: Optional[dict[str, dict[str, float]]] = None,
        default_rate_per_sec: float = 1.0,
        default_burst: float = 3.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._limits = dict(limits if limits is not None else RATE_LIMITS)
        self._default_rate = float(default_rate_per_sec)
        self._default_burst = float(default_burst)
        self._clock = clock
        self._buckets: dict[str, _BucketState] = {}
        self._lock = threading.Lock()

    def _get_params(self, host: str) -> tuple[float, float]:
        cfg = self._limits.get(host)
        if cfg is None:
            return self._default_rate, self._default_burst
        return float(cfg.get("rate_per_sec", self._default_rate)), float(
            cfg.get("burst", self._default_burst)
        )

    def _refill(self, state: _BucketState, rate: float, burst: float, now: float) -> None:
        elapsed = max(0.0, now - state.last_refill)
        if elapsed > 0.0:
            state.tokens = min(burst, state.tokens + elapsed * rate)
            state.last_refill = now

    def try_acquire(self, host: str, tokens: float = 1.0) -> bool:
        """Non-blocking token attempt. Returns True if tokens were consumed."""
        need = max(0.0, float(tokens))
        rate, burst = self._get_params(host)
        with self._lock:
            now = self._clock()
            state = self._buckets.get(host)
            if state is None:
                state = _BucketState(burst, now)
                self._buckets[host] = state
            self._refill(state, rate, burst, now)
            if state.tokens >= need:
                state.tokens -= need
                return True
            return False

    async def acquire(
        self,
        host: str,
        tokens: float = 1.0,
        max_wait_sec: Optional[float] = None,
    ) -> bool:
        """Acquire tokens, awaiting sleep outside the lock if the bucket is temporarily empty."""
        need = max(0.0, float(tokens))
        rate, burst = self._get_params(host)
        if rate <= 0.0:
            return False

        deadline = (self._clock() + max_wait_sec) if max_wait_sec is not None else None
        while True:
            with self._lock:
                now = self._clock()
                state = self._buckets.get(host)
                if state is None:
                    state = _BucketState(burst, now)
                    self._buckets[host] = state
                self._refill(state, rate, burst, now)
                if state.tokens >= need:
                    state.tokens -= need
                    return True
                deficit = need - state.tokens
                wait_sec = deficit / rate

            if deadline is not None:
                remaining = deadline - self._clock()
                if remaining <= 0.0 or wait_sec > remaining:
                    return False

            await asyncio.sleep(max(0.001, wait_sec))

    def available_tokens(self, host: str) -> float:
        """Inspect currently available tokens for a host without consuming."""
        rate, burst = self._get_params(host)
        with self._lock:
            now = self._clock()
            state = self._buckets.get(host)
            if state is None:
                return burst
            elapsed = max(0.0, now - state.last_refill)
            return min(burst, state.tokens + elapsed * rate)


class _CacheEntry:
    __slots__ = ("value", "expires_at")

    def __init__(self, value: Any, expires_at: float) -> None:
        self.value = value
        self.expires_at = expires_at


class TTLCache:
    """Thread-safe / async-safe per-key TTL cache with hit/miss metrics and prefix clearing."""

    def __init__(
        self,
        default_ttl_sec: float = 5.0,
        max_size: int = 512,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._default_ttl = float(default_ttl_sec)
        self._max_size = max(1, int(max_size))
        self._clock = clock
        self._store: OrderedDict[str, _CacheEntry] = OrderedDict()
        self._lock = threading.RLock()
        self._hits = 0
        self._misses = 0

    def get(self, key: str, bypass: bool = False) -> tuple[bool, Any]:
        """Return `(found, value)`. If `bypass=True`, counts as a miss and skips cache."""
        if bypass:
            with self._lock:
                self._misses += 1
            return False, None

        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                self._misses += 1
                return False, None
            if self._clock() >= entry.expires_at:
                del self._store[key]
                self._misses += 1
                return False, None
            self._store.move_to_end(key)
            self._hits += 1
            return True, entry.value

    def get_stale(self, key: str) -> tuple[bool, Any]:
        """Return cached value even if expired (for graceful stale fallback on upstream failure)."""
        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                return False, None
            return True, entry.value

    def set(self, key: str, value: Any, ttl_sec: Optional[float] = None) -> None:
        """Store a value with a per-key TTL (seconds)."""
        ttl = self._default_ttl if ttl_sec is None else max(0.0, float(ttl_sec))
        if ttl <= 0.0:
            self.delete(key)
            return
        with self._lock:
            expires_at = self._clock() + ttl
            if key in self._store:
                self._store.move_to_end(key)
            self._store[key] = _CacheEntry(value, expires_at)
            while len(self._store) > self._max_size:
                self._store.popitem(last=False)

    def delete(self, key: str) -> bool:
        with self._lock:
            return self._store.pop(key, None) is not None

    def clear(self, prefix: Optional[str] = None) -> int:
        """Clear all entries or only keys starting with `prefix`. Returns evicted count."""
        with self._lock:
            if prefix is None:
                count = len(self._store)
                self._store.clear()
                return count
            keys = [k for k in self._store if k.startswith(prefix)]
            for k in keys:
                del self._store[k]
            return len(keys)

    def stats(self, prefix: Optional[str] = None) -> dict[str, Any]:
        with self._lock:
            total = self._hits + self._misses
            hit_rate = round((self._hits / total) * 100.0, 2) if total > 0 else None
            size = (
                sum(1 for k in self._store if k.startswith(prefix))
                if prefix is not None
                else len(self._store)
            )
            return {
                "hits": self._hits,
                "misses": self._misses,
                "hit_rate_pct": hit_rate,
                "size": size,
            }


class CircuitBreaker:
    """Circuit breaker with CLOSED -> OPEN -> HALF_OPEN -> CLOSED and exponential cooldown."""

    def __init__(
        self,
        provider: str,
        failure_threshold: int = int(CIRCUIT_BREAKER_DEFAULTS["failure_threshold"]),
        cooldown_steps_sec: Optional[list[float]] = None,
        clock: Callable[[], float] = time.monotonic,
        wall_clock_ms: Callable[[], int] = lambda: int(time.time() * 1000),
    ) -> None:
        self.provider = provider
        self.failure_threshold = max(1, int(failure_threshold))
        steps = (
            cooldown_steps_sec
            if cooldown_steps_sec is not None
            else CIRCUIT_BREAKER_DEFAULTS["cooldown_steps_sec"]
        )
        self.cooldown_steps_sec = [max(0.0, float(s)) for s in steps] or [30.0, 60.0, 120.0, 300.0]
        self._clock = clock
        self._wall_clock_ms = wall_clock_ms

        self._lock = threading.Lock()
        self._state: CircuitState = "CLOSED"
        self._consecutive_failures = 0
        self._cooldown_step_idx = 0
        self._open_until = 0.0
        self._half_open_in_flight = False

        self._total_requests = 0
        self._total_errors = 0
        self._last_success_ms: Optional[int] = None
        self._last_error_ms: Optional[int] = None
        self._last_error_message: Optional[str] = None
        self._latency_ema_ms = 0.0
        self._latency_samples = 0

    def _current_cooldown_remaining(self, now: float) -> float:
        if self._state != "OPEN":
            return 0.0
        return max(0.0, self._open_until - now)

    @property
    def state(self) -> CircuitState:
        with self._lock:
            if self._state == "OPEN" and self._clock() >= self._open_until:
                self._state = "HALF_OPEN"
                self._half_open_in_flight = False
            return self._state

    def allow_request(self) -> bool:
        """Check whether a call may proceed. Transitions OPEN -> HALF_OPEN after cooldown."""
        with self._lock:
            now = self._clock()
            if self._state == "CLOSED":
                return True
            if self._state == "OPEN":
                if now >= self._open_until:
                    self._state = "HALF_OPEN"
                    self._half_open_in_flight = True
                    return True
                return False
            # HALF_OPEN: permit only a single concurrent probe
            if not self._half_open_in_flight:
                self._half_open_in_flight = True
                return True
            return False

    def _update_latency(self, latency_ms: float) -> None:
        safe = max(0.0, float(latency_ms))
        self._latency_samples += 1
        if self._latency_samples == 1:
            self._latency_ema_ms = safe
        else:
            alpha = 0.25
            self._latency_ema_ms = alpha * safe + (1.0 - alpha) * self._latency_ema_ms

    def record_success(self, latency_ms: float = 0.0) -> None:
        """Record a successful upstream response."""
        with self._lock:
            self._total_requests += 1
            self._consecutive_failures = 0
            self._cooldown_step_idx = 0
            self._state = "CLOSED"
            self._open_until = 0.0
            self._half_open_in_flight = False
            self._last_success_ms = self._wall_clock_ms()
            if latency_ms > 0.0 or self._latency_samples == 0:
                self._update_latency(latency_ms)

    def record_failure(self, error_message: str, latency_ms: float = 0.0) -> None:
        """Record a failed upstream response, opening/escalating the breaker when needed."""
        with self._lock:
            now = self._clock()
            self._total_requests += 1
            self._total_errors += 1
            self._consecutive_failures += 1
            self._last_error_ms = self._wall_clock_ms()
            self._last_error_message = (error_message or "Unknown error")[:240]
            if latency_ms > 0.0:
                self._update_latency(latency_ms)

            if self._state == "HALF_OPEN":
                # Escalate cooldown on failed half-open probe
                step_idx = min(self._cooldown_step_idx, len(self.cooldown_steps_sec) - 1)
                cooldown = self.cooldown_steps_sec[step_idx]
                self._cooldown_step_idx = min(
                    self._cooldown_step_idx + 1, len(self.cooldown_steps_sec) - 1
                )
                self._state = "OPEN"
                self._open_until = now + cooldown
                self._half_open_in_flight = False
            elif self._state == "CLOSED" and self._consecutive_failures >= self.failure_threshold:
                step_idx = min(self._cooldown_step_idx, len(self.cooldown_steps_sec) - 1)
                cooldown = self.cooldown_steps_sec[step_idx]
                self._cooldown_step_idx = min(
                    self._cooldown_step_idx + 1, len(self.cooldown_steps_sec) - 1
                )
                self._state = "OPEN"
                self._open_until = now + cooldown
                self._half_open_in_flight = False

    def reset(self) -> None:
        """Manually reset the breaker to CLOSED and clear cooldown escalation."""
        with self._lock:
            self._state = "CLOSED"
            self._consecutive_failures = 0
            self._cooldown_step_idx = 0
            self._open_until = 0.0
            self._half_open_in_flight = False

    async def execute(self, fn: Callable[[], Awaitable[T]]) -> T:
        """Execute an async callable protected by this circuit breaker."""
        if not self.allow_request():
            rem = self._current_cooldown_remaining(self._clock())
            raise CircuitOpenError(
                f"Provider '{self.provider}' circuit OPEN (retry in {rem:.1f}s)"
            )
        t0 = self._clock()
        try:
            result = await fn()
        except Exception as exc:
            latency_ms = (self._clock() - t0) * 1000.0
            self.record_failure(str(exc), latency_ms=latency_ms)
            raise
        latency_ms = (self._clock() - t0) * 1000.0
        self.record_success(latency_ms=latency_ms)
        return result

    def snapshot(self, cache_hit_rate_pct: Optional[float] = None) -> ProviderHealth:
        """Build a ProviderHealth schema snapshot."""
        with self._lock:
            now = self._clock()
            if self._state == "OPEN" and now >= self._open_until:
                self._state = "HALF_OPEN"
                self._half_open_in_flight = False
            cooldown_rem = round(self._current_cooldown_remaining(now), 2)
            return ProviderHealth(
                provider=self.provider,
                circuit_state=self._state,
                consecutive_failures=self._consecutive_failures,
                total_requests=self._total_requests,
                total_errors=self._total_errors,
                last_success_ms=self._last_success_ms,
                last_error_ms=self._last_error_ms,
                last_error_message=self._last_error_message,
                avg_latency_ms=round(self._latency_ema_ms, 2),
                cooldown_remaining_sec=cooldown_rem,
                cache_hit_rate_pct=cache_hit_rate_pct,
            )
