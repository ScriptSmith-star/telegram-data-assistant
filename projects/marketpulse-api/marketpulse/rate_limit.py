from __future__ import annotations

import math
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass


@dataclass
class _Bucket:
    tokens: float
    last_refill_ms: int
    last_seen_ms: int


class TokenBucketRateLimiter:
    """Bounded in-memory per-key token bucket rate limiter with idle-TTL & LRU eviction.

    NOTE: Intended for single-process deployments. Multi-worker deployments should
    share rate-limit state in Redis or an upstream reverse proxy / API gateway.
    """

    def __init__(
        self,
        rate_per_min: int,
        clock_ms: Callable[[], int] | None = None,
        *,
        max_buckets: int = 10_000,
        idle_ttl_sec: float = 600.0,
    ) -> None:
        self.capacity = float(max(1, rate_per_min))
        self.refill_per_ms = self.capacity / 60_000.0
        self.max_buckets = max(1, max_buckets)
        self.idle_ttl_ms = max(1, int(idle_ttl_sec * 1000))
        self._clock_ms = clock_ms or (lambda: int(time.time() * 1000))
        self._buckets: OrderedDict[str, _Bucket] = OrderedDict()
        self._ops = 0

    @property
    def bucket_count(self) -> int:
        return len(self._buckets)

    def prune(self, now_ms: int | None = None) -> int:
        now = self._clock_ms() if now_ms is None else now_ms
        removed = 0
        # OrderedDict is kept in ascending last_seen_ms order via move_to_end.
        while self._buckets:
            oldest_key, oldest_bucket = next(iter(self._buckets.items()))
            if now - oldest_bucket.last_seen_ms >= self.idle_ttl_ms:
                self._buckets.pop(oldest_key)
                removed += 1
            else:
                break
        return removed

    def allow(self, key: str) -> tuple[bool, int]:
        """Return (allowed, retry_after_seconds)."""
        now = self._clock_ms()
        self._ops += 1
        if self._ops % 256 == 0:
            self.prune(now)

        bucket = self._buckets.get(key)
        if bucket is None:
            if len(self._buckets) >= self.max_buckets:
                self.prune(now)
            while len(self._buckets) >= self.max_buckets:
                self._buckets.popitem(last=False)
            bucket = _Bucket(tokens=self.capacity, last_refill_ms=now, last_seen_ms=now)
            self._buckets[key] = bucket
        else:
            elapsed = max(0, now - bucket.last_refill_ms)
            if elapsed > 0:
                bucket.tokens = min(self.capacity, bucket.tokens + elapsed * self.refill_per_ms)
                bucket.last_refill_ms = now
            bucket.last_seen_ms = now
            self._buckets.move_to_end(key)

        if bucket.tokens >= 1.0:
            bucket.tokens -= 1.0
            return True, 0

        needed = 1.0 - bucket.tokens
        retry_after_sec = max(1, math.ceil((needed / self.refill_per_ms) / 1000.0))
        return False, retry_after_sec
