"""Unit tests for TokenBucketRateLimiter, TTLCache, and CircuitBreaker."""

from __future__ import annotations

import asyncio

import pytest

from backend.ingestion.base import CircuitOpenError
from backend.ingestion.guards import CircuitBreaker, TokenBucketRateLimiter, TTLCache


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def test_token_bucket_burst_and_refill() -> None:
    clk = FakeClock(0.0)
    limiter = TokenBucketRateLimiter(
        limits={"nse": {"rate_per_sec": 2.0, "burst": 3.0}},
        clock=clk,
    )
    assert limiter.try_acquire("nse") is True
    assert limiter.try_acquire("nse") is True
    assert limiter.try_acquire("nse") is True
    assert limiter.try_acquire("nse") is False

    # Hosts are isolated
    assert limiter.try_acquire("yahoo") is True

    # Half a second at 2 tokens/sec refills 1 token
    clk.advance(0.5)
    assert limiter.available_tokens("nse") == pytest.approx(1.0)
    assert limiter.try_acquire("nse") is True
    assert limiter.try_acquire("nse") is False

    # Refill is capped at burst
    clk.advance(10.0)
    assert limiter.available_tokens("nse") == pytest.approx(3.0)


async def test_token_bucket_async_acquire_respects_max_wait() -> None:
    clk = FakeClock(0.0)
    limiter = TokenBucketRateLimiter(
        limits={"bse": {"rate_per_sec": 1.0, "burst": 1.0}},
        clock=clk,
    )
    assert await limiter.acquire("bse") is True
    # Deficit is 1.0s; max_wait=0.2s must fail fast without hanging
    assert await limiter.acquire("bse", max_wait_sec=0.2) is False


async def test_token_bucket_async_acquire_waits_for_real_refill() -> None:
    limiter = TokenBucketRateLimiter(
        limits={"fast": {"rate_per_sec": 50.0, "burst": 1.0}},
    )
    assert await limiter.acquire("fast") is True
    t0 = asyncio.get_running_loop().time()
    assert await limiter.acquire("fast", max_wait_sec=1.0) is True
    elapsed = asyncio.get_running_loop().time() - t0
    assert elapsed >= 0.015


def test_ttl_cache_expiry_metrics_bypass_and_prefix_clear() -> None:
    clk = FakeClock(10.0)
    cache = TTLCache(default_ttl_sec=5.0, max_size=3, clock=clk)

    # Miss on empty
    assert cache.get("nse:a") == (False, None)

    cache.set("nse:a", {"v": 1})
    cache.set("nse:b", {"v": 2}, ttl_sec=2.0)
    cache.set("yahoo:c", {"v": 3}, ttl_sec=10.0)

    # Hit
    assert cache.get("nse:a") == (True, {"v": 1})
    # Manual bypass counts as miss and skips cached entry
    assert cache.get("nse:a", bypass=True) == (False, None)

    # Per-key expiry
    clk.advance(2.5)
    assert cache.get("nse:b") == (False, None)
    assert cache.get_stale("nse:b") == (False, None)  # deleted upon expired get
    assert cache.get("nse:a") == (True, {"v": 1})

    # LRU eviction on max_size=3
    cache.set("nse:d", {"v": 4})
    cache.set("yahoo:e", {"v": 5})
    assert cache.stats()["size"] == 3

    # Prefix clear only evicts matching keys
    evicted = cache.clear(prefix="nse:")
    assert evicted >= 1
    assert cache.get("nse:d") == (False, None)

    stats = cache.stats()
    assert stats["hits"] == 2
    assert stats["misses"] >= 3
    assert stats["hit_rate_pct"] is not None


def test_circuit_breaker_transitions_and_exponential_backoff() -> None:
    clk = FakeClock(0.0)
    wall = [1_700_000_000_000]

    cb = CircuitBreaker(
        provider="nse",
        failure_threshold=3,
        cooldown_steps_sec=[30, 60, 120, 300],
        clock=clk,
        wall_clock_ms=lambda: wall[0],
    )
    assert cb.state == "CLOSED"
    assert cb.allow_request() is True

    # Two failures keep circuit CLOSED
    cb.record_failure("timeout 1", latency_ms=100.0)
    cb.record_failure("timeout 2", latency_ms=200.0)
    assert cb.state == "CLOSED"

    # Third consecutive failure trips CLOSED -> OPEN (30s cooldown)
    cb.record_failure("HTTP 403", latency_ms=50.0)
    assert cb.state == "OPEN"
    assert cb.allow_request() is False
    snap = cb.snapshot()
    assert snap.circuit_state == "OPEN"
    assert snap.consecutive_failures == 3
    assert snap.cooldown_remaining_sec == pytest.approx(30.0)
    assert snap.last_error_message == "HTTP 403"

    # Advance past 30s -> HALF_OPEN allows exactly one probe
    clk.advance(30.1)
    assert cb.allow_request() is True
    assert cb.state == "HALF_OPEN"
    assert cb.allow_request() is False  # concurrent probe blocked

    # Failed probe re-opens with escalated 60s cooldown
    cb.record_failure("still 403", latency_ms=40.0)
    assert cb.state == "OPEN"
    assert cb.snapshot().cooldown_remaining_sec == pytest.approx(60.0)

    # Escalate through 120s -> 300s -> capped at 300s
    for expected in (120.0, 300.0, 300.0):
        clk.advance(301.0)
        assert cb.allow_request() is True
        cb.record_failure("still failing", latency_ms=40.0)
        assert cb.snapshot().cooldown_remaining_sec == pytest.approx(expected)

    # Successful probe transitions HALF_OPEN -> CLOSED and resets cooldown step
    clk.advance(301.0)
    assert cb.allow_request() is True
    cb.record_success(latency_ms=80.0)
    snap_ok = cb.snapshot(cache_hit_rate_pct=62.5)
    assert snap_ok.circuit_state == "CLOSED"
    assert snap_ok.consecutive_failures == 0
    assert snap_ok.cooldown_remaining_sec == 0.0
    assert snap_ok.cache_hit_rate_pct == 62.5
    assert snap_ok.last_success_ms == wall[0]


async def test_circuit_breaker_execute_raises_fast_when_open() -> None:
    clk = FakeClock(0.0)
    cb = CircuitBreaker(provider="bse", failure_threshold=1, cooldown_steps_sec=[30], clock=clk)

    async def boom() -> str:
        raise RuntimeError("403 Akamai")

    with pytest.raises(RuntimeError):
        await cb.execute(boom)
    assert cb.state == "OPEN"

    with pytest.raises(CircuitOpenError):
        await cb.execute(boom)
