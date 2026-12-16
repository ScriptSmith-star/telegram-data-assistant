from __future__ import annotations

import hashlib
import math
import re
import secrets
from datetime import datetime
from typing import Any

from pydantic import ValidationError

from ledgerclean.models import COLUMN_ALIASES, CleanOrder, QuarantineRecord

MIN_PROD_SALT_CHARS = 32
DEFAULT_QUARANTINE_TTL_DAYS = 30
MIN_QUARANTINE_TTL_DAYS = 1
MAX_QUARANTINE_TTL_DAYS = 3650

_DISALLOWED_SALT_FRAGMENTS = (
    "local-dev-salt-override-in-prod",
    "change-me",
    "change_me",
    "changeme",
    "replace-with",
    "replace_with",
    "placeholder",
    "example",
    "sample",
    "default-salt",
    "test-salt",
    "dev-salt",
    "password",
    "your-salt",
)

# Explicit non-PII allowlist for diagnostic fields retained in quarantine_rows
_SAFE_QUARANTINE_FIELDS = frozenset(
    {
        "order_id",
        "order_date",
        "sku",
        "product_name",
        "category",
        "region",
        "channel",
        "quantity",
        "amount",
        "currency",
        "status",
    }
)

_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$")
_SLASH_DATE_RE = re.compile(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_EMAIL_INLINE_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_CARD_INLINE_RE = re.compile(r"\b[3-6](?:[ -]?\d){12,18}\b")
_PHONE_INLINE_RE = re.compile(r"(?<!\d)(?:\+?\d[\d\s().-]{7,18}\d)(?!\d)")
_COMPACT_PHONE_RE = re.compile(r"(?<![A-Za-z0-9])(?:00[1-9]\d{8,12}|0[1-9]\d{8,9})(?![A-Za-z0-9])")
_IPV4_INLINE_RE = re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b")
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
_PURE_NUM_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$")
_VALID_STATUSES = {"paid", "pending", "refunded", "cancelled"}


def validate_pii_salt(salt: str, *, env: str) -> None:
    """Validate PII pseudonymization salt. Fails closed in staging/production."""
    env_lower = env.strip().lower()
    is_strict = env_lower in ("production", "staging")
    cleaned = salt.strip()
    if not cleaned:
        raise ValueError("LEDGERCLEAN_PII_SALT must not be empty.")
    lower = cleaned.lower()
    if "local-dev-salt-override-in-prod" in lower:
        raise ValueError(
            "Hardcoded legacy dev salt is rejected. Provide a random salt via LEDGERCLEAN_PII_SALT."
        )
    if is_strict:
        if len(cleaned) < MIN_PROD_SALT_CHARS:
            raise ValueError(
                f"LEDGERCLEAN_PII_SALT must be at least {MIN_PROD_SALT_CHARS} characters in {env_lower} "
                '(generate with: python3 -c "import secrets; print(secrets.token_hex(32))").'
            )
        if any(frag in lower for frag in _DISALLOWED_SALT_FRAGMENTS):
            raise ValueError(
                f"LEDGERCLEAN_PII_SALT must not contain a default or placeholder value in {env_lower}."
            )
        if len(set(cleaned)) < 8:
            raise ValueError(
                f"LEDGERCLEAN_PII_SALT has insufficient randomness (need >= 8 distinct characters) in {env_lower}."
            )


def resolve_pii_salt(salt: str | None, *, env: str) -> tuple[str, bool]:
    """Return (salt, is_ephemeral). Never falls back to a hardcoded literal salt."""
    env_lower = env.strip().lower()
    is_strict = env_lower in ("production", "staging")
    if salt is None or not salt.strip():
        if is_strict:
            raise ValueError(
                f"LEDGERCLEAN_PII_SALT is required in {env_lower}. "
                'Generate one with: python3 -c "import secrets; print(secrets.token_hex(32))".'
            )
        # Development/test ephemeral salt: no hardcoded secret exists in source code.
        return secrets.token_hex(32), True
    cleaned = salt.strip()
    validate_pii_salt(cleaned, env=env_lower)
    return cleaned, False


def _replace_phone_if_likely(match: re.Match[str]) -> str:
    token = match.group(0)
    # Do not redact ISO dates like 2026-10-03 or plain numeric amounts/order IDs
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", token.strip()):
        return token
    digits = re.sub(r"\D", "", token)
    if 9 <= len(digits) <= 15 and any(ch in token for ch in ("+", " ", "-", "(", ")")):
        return "[REDACTED_PHONE]"
    return token


def validate_quarantine_ttl_days(ttl_days: int) -> int:
    if isinstance(ttl_days, bool) or not isinstance(ttl_days, int):
        raise ValueError("quarantine_ttl_days must be an integer.")
    if ttl_days < MIN_QUARANTINE_TTL_DAYS or ttl_days > MAX_QUARANTINE_TTL_DAYS:
        raise ValueError(
            f"quarantine_ttl_days must be between {MIN_QUARANTINE_TTL_DAYS} and {MAX_QUARANTINE_TTL_DAYS}."
        )
    return ttl_days


def scrub_pii_text(text: str) -> str:
    """Remove inline emails, card numbers, phone numbers (separated or leading-zero compact), and IPv4 addresses."""
    if not text:
        return text
    out = _EMAIL_INLINE_RE.sub(
        lambda m: m.group(0)
        if ("***" in m.group(0) or m.group(0).startswith("*@"))
        else "[REDACTED_EMAIL]",
        text,
    )
    out = _CARD_INLINE_RE.sub("[REDACTED_CARD]", out)
    out = _PHONE_INLINE_RE.sub(_replace_phone_if_likely, out)
    out = _COMPACT_PHONE_RE.sub("[REDACTED_PHONE]", out)
    out = _IPV4_INLINE_RE.sub("[REDACTED_IP]", out)
    return out


def scrub_secrets_and_pii(text: str) -> str:
    """Scrub credentials/tokens as well as raw PII from logs and persisted error messages."""
    if not text:
        return text
    out = _TG_URL_RE.sub(r"\1bot[REDACTED]", text)
    out = _TG_TOKEN_RE.sub("[REDACTED_BOT_TOKEN]", out)
    out = _AUTH_SCHEME_RE.sub(r"\1 [REDACTED]", out)
    out = _KV_SECRET_RE.sub(r"\1\2[REDACTED]", out)
    return scrub_pii_text(out)


def contains_raw_pii(text: str) -> bool:
    """Detect likely unmasked email addresses (ignoring masked '***' forms), cards, phones, or IPv4 addresses."""
    if not text:
        return False
    for m in _EMAIL_INLINE_RE.finditer(text):
        token = m.group(0)
        local, domain = token.split("@", 1)
        if "***" in local or "***" in domain or local == "*":
            continue
        return True
    if _CARD_INLINE_RE.search(text):
        return True
    for m in _PHONE_INLINE_RE.finditer(text):
        if _replace_phone_if_likely(m) == "[REDACTED_PHONE]":
            return True
    if _COMPACT_PHONE_RE.search(text):
        return True
    return bool(_IPV4_INLINE_RE.search(text))


def sanitize_quarantine_payload(raw: dict[str, Any], *, pii_salt: str) -> dict[str, Any]:
    """Strip PII and unexpected columns before persisting a quarantined row.

    Only allowlisted non-PII diagnostic fields, a scrubbed/truncated note,
    and masked/pseudonymized email (when valid) are retained. Raw PII and
    raw malformed JSONL lines are never persisted.
    """
    if "__parse_error__" in raw:
        raw_line = str(raw.get("__raw__", ""))
        return {
            "parse_error": scrub_pii_text(str(raw["__parse_error__"]))[:200],
            "raw_length": len(raw_line),
            "raw_sha256_12": hashlib.sha256(raw_line.encode("utf-8", errors="replace")).hexdigest()[:12],
        }

    canon = canonicalize_row(raw)
    sanitized: dict[str, Any] = {}
    redacted_fields: list[str] = []

    for key, val in canon.items():
        if key in _SAFE_QUARANTINE_FIELDS:
            sanitized[key] = scrub_pii_text(str(val).strip())[:120]
        elif key == "note":
            sanitized["note"] = scrub_pii_text(str(val).strip())[:160]
        elif key == "customer_email":
            email_str = str(val).strip()
            if not email_str:
                sanitized["customer_email"] = ""
            elif _EMAIL_RE.match(email_str):
                masked, chash = mask_and_hash_email(email_str, pii_salt)
                sanitized["email_masked"] = masked
                sanitized["customer_hash"] = chash
            else:
                sanitized["customer_email"] = "[REDACTED_INVALID_EMAIL]"
            redacted_fields.append("customer_email")
        else:
            if str(val).strip() != "":
                redacted_fields.append(key)

    if redacted_fields:
        sanitized["redacted_fields"] = sorted(set(redacted_fields))
    return sanitized


def neutralize_csv_cell(value: object) -> str:
    """Protect against CWE-1236 spreadsheet formula injection while keeping pure numbers intact."""
    if value is None:
        return ""
    if isinstance(value, (int, float)):
        return str(value)
    text = str(value)
    if text and text[0] in ("=", "+", "-", "@", "\t", "\r") and not _PURE_NUM_RE.match(text):
        return "'" + text
    return text


def canonicalize_row(raw: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in raw.items():
        norm_key = re.sub(r"[\s\-]+", "_", str(k).strip().lower())
        target = COLUMN_ALIASES.get(norm_key, norm_key)
        if target not in out or str(out[target]).strip() == "":
            out[target] = v
    return out


def parse_money(raw: object) -> float | None:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return float(raw) if math.isfinite(float(raw)) else None
    s = str(raw).strip().replace("\u00a0", " ")
    if not s:
        return None
    s = re.sub(r"[$€£¥]", "", s)
    s = re.sub(r"\b(USD|EUR|GBP|JPY|CHF|CAD|AUD|TRY|AED|IRR)\b", "", s, flags=re.IGNORECASE)
    s = s.replace(" ", "").strip()
    if not s or not re.search(r"\d", s) or not re.match(r"^[+-]?[\d.,]+$", s):
        return None
    last_dot = s.rfind(".")
    last_comma = s.rfind(",")
    if last_dot != -1 and last_comma != -1:
        s = s.replace(",", "") if last_dot > last_comma else s.replace(".", "").replace(",", ".")
    elif last_comma != -1:
        parts = s.split(",")
        if len(parts) == 2 and len(parts[1]) in (1, 2):
            s = f"{parts[0]}.{parts[1]}"
        elif all(len(p) == 3 for p in parts[1:]):
            s = "".join(parts)
        else:
            return None
    elif last_dot != -1:
        parts = s.split(".")
        if len(parts) > 2:
            if all(len(p) == 3 for p in parts[1:]):
                s = "".join(parts)
            else:
                return None
    try:
        val = float(s)
    except ValueError:
        return None
    return val if math.isfinite(val) else None


def detect_date_preference(raw_dates: list[str]) -> bool:
    """Returns True if MDY is inferred over DMY for slash-separated dates."""
    dmy = 0
    mdy = 0
    for v in raw_dates:
        m = _SLASH_DATE_RE.match(v.strip())
        if not m:
            continue
        a, b = int(m.group(1)), int(m.group(2))
        if a > 12 >= b:
            dmy += 1
        elif b > 12 >= a:
            mdy += 1
    return mdy > dmy


def parse_date(raw: object, *, prefer_mdy: bool = False) -> datetime | None:
    t = str(raw).strip()
    if not t:
        return None
    m_iso = _ISO_DATE_RE.match(t)
    if m_iso:
        try:
            return datetime(int(m_iso.group(1)), int(m_iso.group(2)), int(m_iso.group(3)))
        except ValueError:
            return None
    m_sl = _SLASH_DATE_RE.match(t)
    if m_sl:
        a, b, yr = int(m_sl.group(1)), int(m_sl.group(2)), int(m_sl.group(3))
        if yr < 100:
            yr += 2000
        month, day = (a, b) if prefer_mdy else (b, a)
        try:
            return datetime(yr, month, day)
        except ValueError:
            return None
    return None


def mask_and_hash_email(email: str, salt: str) -> tuple[str, str]:
    """Return (masked_email, salted_sha256_pseudonym).

    Note: This is deterministic pseudonymization (not full anonymization);
    protect and rotate LEDGERCLEAN_PII_SALT accordingly.
    """
    normalized = email.strip().lower()
    local, domain = normalized.split("@", 1)
    if len(local) <= 1:
        masked_local = "*"
    elif len(local) == 2:
        masked_local = f"{local[0]}*"
    else:
        masked_local = f"{local[0]}***{local[-1]}"
    domain_parts = domain.split(".")
    if len(domain_parts) >= 2:
        masked_domain = f"{domain_parts[0][0]}***.{'.'.join(domain_parts[1:])}"
    else:
        masked_domain = "***"
    digest = hashlib.sha256(f"{salt}:{normalized}".encode()).hexdigest()[:24]
    return f"{masked_local}@{masked_domain}", f"cust_{digest}"


def transform_rows(
    rows: list[tuple[int, dict[str, Any]]],
    *,
    source_file: str,
    fx_rates: dict[str, float],
    pii_salt: str,
) -> tuple[list[CleanOrder], list[QuarantineRecord]]:
    canon_rows = [(num, raw, canonicalize_row(raw)) for num, raw in rows]
    raw_dates = [str(c.get("order_date", "")) for _, _, c in canon_rows]
    prefer_mdy = detect_date_preference(raw_dates)

    clean: list[CleanOrder] = []
    quarantine: list[QuarantineRecord] = []

    def fail(num: int, raw: dict[str, Any], code: str, detail: str) -> None:
        quarantine.append(
            QuarantineRecord(
                source_file=source_file,
                row_number=num,
                reason_code=code,
                reason_detail=scrub_pii_text(detail)[:240],
                raw=sanitize_quarantine_payload(raw, pii_salt=pii_salt),
            )
        )

    for num, raw, c in canon_rows:
        if "__parse_error__" in raw:
            fail(num, raw, "PARSE_ERROR", str(raw["__parse_error__"]))
            continue

        order_id = str(c.get("order_id", "")).strip()
        if not order_id:
            fail(num, raw, "MISSING_ORDER_ID", "order_id is empty")
            continue

        dt = parse_date(c.get("order_date", ""), prefer_mdy=prefer_mdy)
        if dt is None or dt.year < 2000 or dt.year > 2100:
            fail(num, raw, "INVALID_DATE", f"Unparseable or out-of-range date: {c.get('order_date')!r}")
            continue

        amount = parse_money(c.get("amount", ""))
        if amount is None or amount <= 0:
            fail(num, raw, "INVALID_AMOUNT", f"Invalid or non-positive amount: {c.get('amount')!r}")
            continue

        qty_raw = c.get("quantity", "")
        try:
            qty = int(float(str(qty_raw).strip()))
        except ValueError:
            fail(num, raw, "INVALID_QUANTITY", f"Invalid quantity: {qty_raw!r}")
            continue
        if qty < 1:
            fail(num, raw, "INVALID_QUANTITY", f"Quantity must be >= 1, got {qty}")
            continue

        currency = str(c.get("currency", "USD")).strip().upper() or "USD"
        rate_per_usd = fx_rates.get(currency)
        if rate_per_usd is None or rate_per_usd <= 0:
            fail(num, raw, "UNSUPPORTED_CURRENCY", f"Unknown currency code: {currency}")
            continue

        raw_email = str(c.get("customer_email", "")).strip()
        customer_hash: str | None = None
        email_masked: str | None = None
        if raw_email:
            if not _EMAIL_RE.match(raw_email):
                # Never echo malformed email text into quarantine or logs
                fail(num, raw, "INVALID_EMAIL", "Malformed email address (value redacted)")
                continue
            email_masked, customer_hash = mask_and_hash_email(raw_email, pii_salt)

        status = str(c.get("status", "paid")).strip().lower() or "paid"
        if status not in _VALID_STATUSES:
            fail(num, raw, "INVALID_STATUS", f"Unsupported status: {status!r}")
            continue

        fx_to_usd = 1.0 / rate_per_usd
        amount_usd = round(amount * fx_to_usd, 2)
        quarter = ((dt.month - 1) // 3) + 1
        safe_note = scrub_pii_text(str(c.get("note", "")).strip())

        try:
            order = CleanOrder(
                order_id=order_id,
                date_key=dt.strftime("%Y-%m-%d"),
                year=dt.year,
                month=dt.month,
                day=dt.day,
                quarter=quarter,
                year_month=dt.strftime("%Y-%m"),
                customer_hash=customer_hash,
                email_masked=email_masked,
                sku=str(c.get("sku", "")).strip() or "UNKNOWN",
                product_name=str(c.get("product_name", "")).strip() or str(c.get("sku", "Unknown")).strip(),
                category=str(c.get("category", "")).strip() or "Uncategorized",
                region=str(c.get("region", "")).strip().upper() or "GLOBAL",
                channel=str(c.get("channel", "")).strip().lower() or "direct",
                quantity=qty,
                original_amount=round(amount, 4),
                currency=currency,
                fx_rate_to_usd=round(fx_to_usd, 8),
                amount_usd=amount_usd,
                status=status,  # type: ignore[arg-type]
                note=safe_note,
                source_file=source_file,
            )
        except ValidationError as exc:
            fail(num, raw, "VALIDATION_ERROR", str(exc).splitlines()[0])
            continue

        clean.append(order)

    return clean, quarantine
