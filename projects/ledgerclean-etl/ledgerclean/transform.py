from __future__ import annotations

import hashlib
import math
import re
from datetime import datetime
from typing import Any

from pydantic import ValidationError

from ledgerclean.models import COLUMN_ALIASES, CleanOrder, QuarantineRecord

_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$")
_SLASH_DATE_RE = re.compile(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_PURE_NUM_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$")
_VALID_STATUSES = {"paid", "pending", "refunded", "cancelled"}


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
                reason_detail=detail,
                raw=dict(raw),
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
                fail(num, raw, "INVALID_EMAIL", f"Malformed email address: {raw_email!r}")
                continue
            email_masked, customer_hash = mask_and_hash_email(raw_email, pii_salt)

        status = str(c.get("status", "paid")).strip().lower() or "paid"
        if status not in _VALID_STATUSES:
            fail(num, raw, "INVALID_STATUS", f"Unsupported status: {status!r}")
            continue

        fx_to_usd = 1.0 / rate_per_usd
        amount_usd = round(amount * fx_to_usd, 2)
        quarter = ((dt.month - 1) // 3) + 1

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
                note=str(c.get("note", "")).strip(),
                source_file=source_file,
            )
        except ValidationError as exc:
            fail(num, raw, "VALIDATION_ERROR", str(exc).splitlines()[0])
            continue

        clean.append(order)

    return clean, quarantine
