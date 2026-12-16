from __future__ import annotations

import csv
import io
import math
import re
import statistics
from collections import Counter
from datetime import datetime
from typing import Any, Literal

from marketpulse.errors import AppError

MAX_ROWS = 100_000
MISSING_TOKENS = {"", "na", "n/a", "null", "none", "nan", "-", "—"}
BOOL_TOKENS = {"true", "false", "yes", "no", "y", "n", "1", "0"}
DELIMITERS = (",", ";", "\t", "|")

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{1,2}-\d{1,2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?$")
_SLASH_DATE_RE = re.compile(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$")
_PURE_NUM_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$")

InferredType = Literal["number", "date", "boolean", "text"]


def is_missing(value: str) -> bool:
    return value.strip().lower() in MISSING_TOKENS


def neutralize_csv_cell(value: str | int | float | None) -> str:
    """Protect against CWE-1236 spreadsheet formula injection while keeping pure numbers intact."""
    if value is None:
        return ""
    if isinstance(value, (int, float)):
        return str(value)
    text = str(value)
    if text and text[0] in ("=", "+", "-", "@", "\t", "\r") and not _PURE_NUM_RE.match(text):
        return "'" + text
    return text


def detect_binary_or_decode(raw: bytes) -> str:
    if b"\x00" in raw:
        raise AppError("INVALID_FILE", "Binary file detected. Please upload a plain-text CSV/TSV file.")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise AppError("INVALID_ENCODING", "File is not valid UTF-8 text.") from exc
    sample = text[:4096]
    if sample:
        ctrl = sum(1 for ch in sample if ord(ch) < 32 and ch not in ("\n", "\r", "\t"))
        if ctrl / len(sample) > 0.15:
            raise AppError("INVALID_FILE", "File appears to be binary rather than CSV text.")
    return text


def detect_delimiter(text: str) -> str:
    lines = [ln for ln in text.splitlines() if ln.strip()][:20]
    if not lines:
        return ","
    best = ","
    best_score = -1.0
    for delim in DELIMITERS:
        counts: list[int] = []
        for ln in lines:
            in_quotes = False
            cnt = 0
            for ch in ln:
                if ch == '"':
                    in_quotes = not in_quotes
                elif ch == delim and not in_quotes:
                    cnt += 1
            counts.append(cnt)
        if not counts or max(counts) == 0:
            continue
        avg = statistics.fmean(counts)
        var = statistics.pvariance(counts)
        score = avg - var * 2.0
        if score > best_score:
            best_score = score
            best = delim
    return best


def parse_number(raw: str) -> float | None:
    s = raw.strip().replace("\u00a0", " ")
    if not s:
        return None
    neg = False
    if s.startswith("(") and s.endswith(")"):
        neg = True
        s = s[1:-1]
    s = re.sub(r"[$€£¥]", "", s)
    s = re.sub(r"\b(USD|EUR|GBP|IRR|AED|TRY|CAD|AUD|CHF|JPY)\b", "", s, flags=re.IGNORECASE)
    s = s.replace(" ", "")
    if s.endswith("%"):
        s = s[:-1]
    s = s.strip()
    if not s or not re.search(r"\d", s):
        return None
    if not re.match(r"^[+-]?[\d.,]+$", s):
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
    if not math.isfinite(val):
        return None
    return -val if neg else val


def _parse_date_list(values: list[str]) -> list[datetime] | None:
    iso_only = 0
    slash_dmy_only = 0
    slash_mdy_only = 0
    slash_total = 0

    for v in values:
        t = v.strip()
        if _ISO_DATE_RE.match(t):
            iso_only += 1
            continue
        m = _SLASH_DATE_RE.match(t)
        if m:
            slash_total += 1
            a, b = int(m.group(1)), int(m.group(2))
            if a > 12 >= b:
                slash_dmy_only += 1
            elif b > 12 >= a:
                slash_mdy_only += 1

    if iso_only + slash_total == 0:
        return None

    prefer_mdy = slash_mdy_only > slash_dmy_only
    parsed: list[datetime] = []
    for v in values:
        t = v.strip()
        if _ISO_DATE_RE.match(t):
            try:
                parsed.append(datetime.fromisoformat(t[:10]))
            except ValueError:
                continue
            continue
        m = _SLASH_DATE_RE.match(t)
        if m:
            a, b, yr = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if yr < 100:
                yr += 2000
            month, day = (a, b) if prefer_mdy else (b, a)
            try:
                parsed.append(datetime(yr, month, day))
            except ValueError:
                continue
    return parsed


def _percentile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    idx = (len(sorted_vals) - 1) * p
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (idx - lo)


def _infer_has_header(rows: list[list[str]]) -> bool:
    if len(rows) < 2:
        return False
    first = [c.strip() for c in rows[0]]
    if any(c == "" for c in first):
        return False
    if len({c.lower() for c in first}) != len(first):
        return False
    first_num = sum(1 for c in first if parse_number(c) is not None)
    sample_rows = rows[1:6]
    sample_num = sum(1 for r in sample_rows for c in r if parse_number(c.strip()) is not None)
    sample_total = max(1, sum(len(r) for r in sample_rows))
    if first_num == 0 and sample_num / sample_total >= 0.2:
        return True
    return first_num == 0 and any(" " in c or "_" in c or "-" in c for c in first)


def profile_table(
    headers: list[str],
    data_rows: list[list[str]],
    *,
    filename: str,
    delimiter: str = ",",
    has_header: bool = True,
) -> tuple[dict[str, Any], list[dict[str, str]]]:
    col_count = len(headers)
    if col_count == 0:
        raise AppError("EMPTY_DATASET", "No columns detected in dataset.")

    # Deduplicate headers cleanly
    seen_headers: Counter[str] = Counter()
    clean_headers: list[str] = []
    for i, h in enumerate(headers):
        base = h.strip() or f"col_{i + 1}"
        seen_headers[base] += 1
        clean_headers.append(base if seen_headers[base] == 1 else f"{base}_{seen_headers[base]}")

    normalized: list[list[str]] = []
    for r in data_rows:
        if all(c.strip() == "" for c in r):
            continue
        padded = [c.strip() for c in r[:col_count]] + [""] * max(0, col_count - len(r))
        normalized.append(padded)

    rows_count = len(normalized)
    if rows_count > MAX_ROWS:
        raise AppError("TOO_MANY_ROWS", f"Dataset exceeds maximum of {MAX_ROWS:,} rows.")

    seen_rows: set[tuple[str, ...]] = set()
    dup_rows = 0
    for r in normalized:
        key = tuple(r)
        if key in seen_rows:
            dup_rows += 1
        else:
            seen_rows.add(key)

    columns_summary: list[dict[str, Any]] = []
    insights: list[str] = []

    for ci, name in enumerate(clean_headers):
        col_vals = [r[ci] for r in normalized]
        non_null = [v for v in col_vals if not is_missing(v)]
        missing_count = rows_count - len(non_null)
        missing_pct = round((missing_count / rows_count) * 100.0, 2) if rows_count else 0.0
        unique_count = len(set(non_null))

        inferred: InferredType = "text"
        numeric_stats: dict[str, Any] | None = None
        date_stats: dict[str, str] | None = None
        top_values = [{"value": val, "count": cnt} for val, cnt in Counter(non_null).most_common(10)]

        if non_null:
            n_non = len(non_null)
            bool_hits = sum(1 for v in non_null if v.strip().lower() in BOOL_TOKENS)
            parsed_nums = [parse_number(v) for v in non_null]
            valid_nums = [x for x in parsed_nums if x is not None]
            parsed_dates = _parse_date_list(non_null)

            lower_set = {v.lower() for v in non_null}
            if bool_hits / n_non >= 0.9 and not (len(valid_nums) == n_non and not lower_set.issubset({"0", "1"})):
                if (lower_set.issubset({"0", "1"}) and len(set(non_null)) <= 2) or lower_set.issubset(
                    BOOL_TOKENS - {"0", "1"}
                ):
                    inferred = "boolean"
                elif len(valid_nums) / n_non >= 0.85:
                    inferred = "number"
            elif parsed_dates is not None and len(parsed_dates) / n_non >= 0.85:
                inferred = "date"
            elif len(valid_nums) / n_non >= 0.85:
                inferred = "number"

            if inferred == "number" and valid_nums:
                sv = sorted(valid_nums)
                mean_v = statistics.fmean(sv)
                std_v = statistics.stdev(sv) if len(sv) > 1 else 0.0
                p25 = _percentile(sv, 0.25)
                p75 = _percentile(sv, 0.75)
                p95 = _percentile(sv, 0.95)
                iqr = p75 - p25
                z_out = sum(1 for x in sv if std_v > 0 and abs(x - mean_v) > 3.0 * std_v)
                iqr_out = sum(1 for x in sv if iqr > 0 and (x < p25 - 1.5 * iqr or x > p75 + 1.5 * iqr))
                numeric_stats = {
                    "min": round(sv[0], 4),
                    "max": round(sv[-1], 4),
                    "sum": round(sum(sv), 4),
                    "mean": round(mean_v, 4),
                    "median": round(statistics.median(sv), 4),
                    "std_dev": round(std_v, 4),
                    "p25": round(p25, 4),
                    "p75": round(p75, 4),
                    "p95": round(p95, 4),
                    "iqr": round(iqr, 4),
                    "z_outliers": z_out,
                    "iqr_outliers": iqr_out,
                }
                if z_out > 0:
                    insights.append(f"Column '{name}' has {z_out} extreme outlier(s) beyond 3 standard deviations (max={sv[-1]:,.2f}).")
            elif inferred == "date" and parsed_dates:
                ds = sorted(parsed_dates)
                date_stats = {"min": ds[0].strftime("%Y-%m-%d"), "max": ds[-1].strftime("%Y-%m-%d")}

        if missing_pct >= 10.0:
            insights.append(f"Column '{name}' is missing {missing_pct:.1f}% of values ({missing_count}/{rows_count}).")
        if rows_count >= 10 and unique_count == 1 and non_null:
            insights.append(f"Column '{name}' is constant ('{non_null[0]}').")

        columns_summary.append(
            {
                "name": name,
                "inferred_type": inferred,
                "missing_count": missing_count,
                "missing_pct": missing_pct,
                "unique_count": unique_count,
                "numeric": numeric_stats,
                "date": date_stats,
                "top_values": top_values,
            }
        )

    if dup_rows > 0:
        insights.insert(0, f"Found {dup_rows} exact duplicate row(s) out of {rows_count}.")
    if not insights:
        insights.append("No major data-quality anomalies detected (no duplicates, low missingness, no 3-sigma outliers).")

    summary: dict[str, Any] = {
        "filename": filename,
        "rows_count": rows_count,
        "columns_count": col_count,
        "duplicate_rows": dup_rows,
        "delimiter": delimiter,
        "has_header": has_header,
        "columns": columns_summary,
        "insights": insights,
    }
    row_dicts = [dict(zip(clean_headers, r, strict=True)) for r in normalized]
    return summary, row_dicts


def profile_csv_bytes(raw: bytes, filename: str) -> tuple[dict[str, Any], list[dict[str, str]]]:
    text = detect_binary_or_decode(raw)
    if not text.strip():
        raise AppError("EMPTY_FILE", "Uploaded CSV file is empty.")
    delim = detect_delimiter(text)
    reader = csv.reader(io.StringIO(text), delimiter=delim)
    rows = [r for r in reader if any(c.strip() != "" for c in r)]
    if not rows:
        raise AppError("EMPTY_FILE", "No data rows found in CSV.")
    has_header = _infer_has_header(rows)
    if has_header:
        headers, data = rows[0], rows[1:]
    else:
        width = max(len(r) for r in rows)
        headers, data = [f"col_{i + 1}" for i in range(width)], rows
    return profile_table(headers, data, filename=filename, delimiter=delim, has_header=has_header)


def profile_json_records(
    records: list[dict[str, Any]], filename: str = "payload.json"
) -> tuple[dict[str, Any], list[dict[str, str]]]:
    if not records:
        raise AppError("EMPTY_DATASET", "JSON records array must not be empty.")
    headers: list[str] = []
    seen: set[str] = set()
    for rec in records:
        for k in rec:
            ks = str(k)
            if ks not in seen:
                seen.add(ks)
                headers.append(ks)
    rows = [["" if rec.get(h) is None else str(rec.get(h)) for h in headers] for rec in records]
    return profile_table(headers, rows, filename=filename, delimiter="json", has_header=True)


def aggregate_rows(
    rows: list[dict[str, str]],
    group_by: str,
    metric: str | None = None,
    ops: list[Literal["count", "sum", "mean", "min", "max", "median"]] | None = None,
) -> list[dict[str, Any]]:
    if not rows:
        return []
    if group_by not in rows[0]:
        raise AppError("UNKNOWN_COLUMN", f"Column '{group_by}' does not exist in dataset.", status_code=400)
    if metric is not None and metric not in rows[0]:
        raise AppError("UNKNOWN_COLUMN", f"Metric column '{metric}' does not exist in dataset.", status_code=400)

    active_ops = ops or (["count", "sum", "mean"] if metric else ["count"])
    groups: dict[str, list[dict[str, str]]] = {}
    for row in rows:
        key = row.get(group_by, "").strip() or "(missing)"
        groups.setdefault(key, []).append(row)

    results: list[dict[str, Any]] = []
    for key, items in groups.items():
        entry: dict[str, Any] = {group_by: key}
        if "count" in active_ops:
            entry["count"] = len(items)
        if metric is not None:
            nums = [n for it in items if (n := parse_number(it.get(metric, ""))) is not None]
            if "sum" in active_ops:
                entry["sum"] = round(sum(nums), 4) if nums else 0.0
            if "mean" in active_ops:
                entry["mean"] = round(statistics.fmean(nums), 4) if nums else None
            if "min" in active_ops:
                entry["min"] = round(min(nums), 4) if nums else None
            if "max" in active_ops:
                entry["max"] = round(max(nums), 4) if nums else None
            if "median" in active_ops:
                entry["median"] = round(statistics.median(nums), 4) if nums else None
        results.append(entry)

    sort_key = "sum" if (metric and "sum" in active_ops) else "count"
    results.sort(key=lambda r: float(r.get(sort_key) or 0.0), reverse=True)
    return results


def render_summary_csv(summary: dict[str, Any]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "column",
            "inferred_type",
            "missing_count",
            "missing_pct",
            "unique_count",
            "min",
            "max",
            "mean",
            "median",
            "std_dev",
            "p95",
            "z_outliers",
            "top_value",
        ]
    )
    for col in summary.get("columns", []):
        num = col.get("numeric") or {}
        top = col["top_values"][0]["value"] if col.get("top_values") else ""
        writer.writerow(
            [
                neutralize_csv_cell(col["name"]),
                neutralize_csv_cell(col["inferred_type"]),
                col["missing_count"],
                col["missing_pct"],
                col["unique_count"],
                num.get("min", ""),
                num.get("max", ""),
                num.get("mean", ""),
                num.get("median", ""),
                num.get("std_dev", ""),
                num.get("p95", ""),
                num.get("z_outliers", ""),
                neutralize_csv_cell(top),
            ]
        )
    return buf.getvalue()
