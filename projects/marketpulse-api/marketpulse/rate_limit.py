from __future__ import annotations

import math
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass


@dataclass
class _Bucket:
    tokens: float
    last_refill_ms: int


class TokenBucketRateLimiter:
    def __init__(
        self,
        capacity_per_min: int,
        clock_ms: Callable[[], int] | None = None,
    ) -> None:
        self.capacity = float(max(1, capacity_per_min))
        self.refill_per_ms = self.capacity / 60_000.0
        self._clock_ms = clock_ms or (lambda: int(time.time() * 1000))
        self._buckets: dict[str, _Bucket] = {}
        self._lock = threading.Lock()

    def allow(self, key: str) -> tuple[bool, int]:
        """Returns (allowed, retry_after_seconds)."""
        now = self._clock_ms()
        with self._lock:
            bucket = self._buckets.get(key)
            if bucket is None:
                bucket = _Bucket(tokens=self.capacity, last_refill_ms=now)
                self._buckets[key] = bucket
            else:
                elapsed = max(0, now - bucket.last_refill_ms)
                if elapsed > 0:
                    bucket.tokens = min(self.capacity, bucket.tokens + elapsed * self.refill_per_ms)
                    bucket.last_refill_ms = now

            if bucket.tokens >= 1.0:
                bucket.tokens -= 1.0
                return True, 0

            needed = 1.0 - bucket.tokens
            wait_ms = needed / self.refill_per_ms
            return False, max(1, math.ceil(wait_ms / 1000.0))
