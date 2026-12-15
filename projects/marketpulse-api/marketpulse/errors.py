from __future__ import annotations

import secrets
from datetime import UTC, datetime
from typing import Any

ERROR_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"


def generate_error_id(prefix: str = "MP") -> str:
    body = "".join(secrets.choice(ERROR_ALPHABET) for _ in range(6))
    return f"{prefix}-{body}"


def utc_now_iso(now_ms: int | None = None) -> str:
    if now_ms is None:
        return datetime.now(UTC).isoformat().replace("+00:00", "Z")
    return datetime.fromtimestamp(now_ms / 1000, tz=UTC).isoformat().replace("+00:00", "Z")


class AppError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int = 400,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}
