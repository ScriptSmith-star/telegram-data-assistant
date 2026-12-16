from __future__ import annotations

import json
import logging
import re
from datetime import UTC, datetime
from typing import Any

_SENSITIVE_KEYS = frozenset(
    {
        "api_key",
        "apikey",
        "x-api-key",
        "x_api_key",
        "authorization",
        "proxy-authorization",
        "bot_token",
        "bottoken",
        "token",
        "access_token",
        "refresh_token",
        "webhook_secret",
        "webhooksecret",
        "x-telegram-bot-api-secret-token",
        "session_secret",
        "sessionsecret",
        "password",
        "passwd",
        "pwd",
        "secret",
        "pii_salt",
        "cookie",
        "set-cookie",
        "private_key",
    }
)

_TG_URL_RE = re.compile(r"(https?://api\.telegram\.org/(?:file/)?)bot\d{5,15}:[A-Za-z0-9_-]{8,}", re.IGNORECASE)
_TG_TOKEN_RE = re.compile(r"\b\d{6,15}:AA[A-Za-z0-9_-]{20,}\b")
_AUTH_SCHEME_RE = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}", re.IGNORECASE)
_KV_SECRET_RE = re.compile(
    r"\b(x-telegram-bot-api-secret-token|x-api-key|api[_-]?key|authorization|webhook[_-]?secret|"
    r"bot[_-]?token|session[_-]?secret|access[_-]?token|refresh[_-]?token|pii[_-]?salt|"
    r"password|passwd|pwd|secret|token)(\s*[:=]\s*)"
    r"(?:\"[^\"\r\n]{6,}\"|'[^'\r\n]{6,}'|[^\s,'\";\]}\r\n]{6,})",
    re.IGNORECASE,
)
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_CARD_RE = re.compile(r"\b[3-6](?:[ -]?\d){12,18}\b")
_PHONE_RE = re.compile(r"(?<!\d)(?:\+?\d[\d\s().-]{7,18}\d)(?!\d)")
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MAX_DEPTH = 10


def _is_sensitive_key(key: str) -> bool:
    lower = key.lower()
    if lower in _SENSITIVE_KEYS:
        return True
    compact = re.sub(r"[^a-z0-9]", "", lower)
    return (
        compact in _SENSITIVE_KEYS
        or compact.endswith(("secret", "password", "passwd", "apikey", "bottoken", "piisalt"))
    )


def redact_secrets(text: str) -> str:
    if not text:
        return text
    out = _TG_URL_RE.sub(r"\1bot[REDACTED]", text)
    out = _TG_TOKEN_RE.sub("[REDACTED_BOT_TOKEN]", out)
    out = _AUTH_SCHEME_RE.sub(r"\1 [REDACTED]", out)
    out = _KV_SECRET_RE.sub(r"\1\2[REDACTED]", out)

    def _mask_email(m: re.Match[str]) -> str:
        val = m.group(0)
        local, _, domain = val.partition("@")
        if "***" in local or "***" in domain or local == "*":
            return val
        return "[REDACTED_EMAIL]"

    out = _EMAIL_RE.sub(_mask_email, out)
    out = _CARD_RE.sub("[REDACTED_CARD]", out)

    def _mask_phone(m: re.Match[str]) -> str:
        tok = m.group(0)
        if _ISO_DATE_RE.match(tok.strip()):
            return tok
        digits = re.sub(r"\D", "", tok)
        if 9 <= len(digits) <= 15 and any(ch in tok for ch in "+- ()"):
            return "[REDACTED_PHONE]"
        return tok

    return _PHONE_RE.sub(_mask_phone, out)


def redact_value(value: Any, depth: int = 0) -> Any:
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return redact_secrets(value)
    if depth >= _MAX_DEPTH:
        return "[REDACTED_DEPTH]"
    if isinstance(value, dict):
        return {
            str(k): "[REDACTED]" if _is_sensitive_key(str(k)) else redact_value(v, depth + 1)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple, set)):
        return [redact_value(item, depth + 1) for item in value]
    return redact_secrets(str(value))


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=UTC).isoformat().replace("+00:00", "Z"),
            "level": record.levelname,
            "logger": record.name,
            "msg": redact_secrets(record.getMessage()),
        }
        extra_data = getattr(record, "extra_data", None)
        if isinstance(extra_data, dict):
            redacted_extra = redact_value(extra_data)
            if isinstance(redacted_extra, dict):
                for k, v in redacted_extra.items():
                    if k not in ("ts", "level", "logger", "msg", "exception"):
                        payload[k] = v
        if record.exc_info:
            payload["exception"] = redact_secrets(self.formatException(record.exc_info))
        return json.dumps(payload, default=str)


def configure_logging(level: str = "INFO") -> logging.Logger:
    logger = logging.getLogger("marketpulse")
    logger.setLevel(getattr(logging, level.upper(), logging.INFO))
    if not logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(JsonFormatter())
        logger.addHandler(handler)
    logger.propagate = False
    return logger
