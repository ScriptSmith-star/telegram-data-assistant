from __future__ import annotations

import csv
import hashlib
import io
import json
import statistics
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SUPPORTED_EXTENSIONS = {".csv", ".tsv", ".json", ".jsonl"}
DELIMITERS = (",", ";", "\t", "|")


@dataclass(frozen=True)
class ExtractedFile:
    path: Path
    filename: str
    sha256: str
    rows: list[tuple[int, dict[str, Any]]]  # (1-based row_number, raw_dict)


def _detect_delimiter(text: str) -> str:
    lines = [ln for ln in text.splitlines() if ln.strip()][:20]
    if not lines:
        return ","
    best = ","
    best_score = -1.0
    for delim in DELIMITERS:
        counts: list[int] = []
        for ln in lines:
            in_q = False
            c = 0
            for ch in ln:
                if ch == '"':
                    in_q = not in_q
                elif ch == delim and not in_q:
                    c += 1
            counts.append(c)
        if not counts or max(counts) == 0:
            continue
        score = statistics.fmean(counts) - statistics.pvariance(counts) * 2.0
        if score > best_score:
            best_score = score
            best = delim
    return best


def discover_files(input_path: Path) -> list[Path]:
    if input_path.is_file():
        return [input_path] if input_path.suffix.lower() in SUPPORTED_EXTENSIONS else []
    if not input_path.is_dir():
        return []
    return sorted(
        p for p in input_path.iterdir() if p.is_file() and p.suffix.lower() in SUPPORTED_EXTENSIONS
    )


def extract_file(path: Path) -> ExtractedFile:
    raw_bytes = path.read_bytes()
    digest = hashlib.sha256(raw_bytes).hexdigest()
    ext = path.suffix.lower()
    text = raw_bytes.decode("utf-8-sig")
    rows: list[tuple[int, dict[str, Any]]] = []

    if ext in (".csv", ".tsv"):
        delim = "\t" if ext == ".tsv" else _detect_delimiter(text)
        reader = csv.DictReader(io.StringIO(text), delimiter=delim)
        for idx, rec in enumerate(reader, start=2):
            cleaned: dict[str, Any] = {str(k).strip(): (v if v is not None else "") for k, v in rec.items() if k is not None}
            if all(str(v).strip() == "" for v in cleaned.values()):
                continue
            rows.append((idx, cleaned))
    elif ext == ".jsonl":
        for idx, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            if not stripped:
                continue
            try:
                obj = json.loads(stripped)
            except json.JSONDecodeError as exc:
                rows.append((idx, {"__parse_error__": str(exc), "__raw__": stripped}))
                continue
            if isinstance(obj, dict):
                rows.append((idx, obj))
            else:
                rows.append((idx, {"__parse_error__": "Expected JSON object", "__raw__": stripped}))
    elif ext == ".json":
        payload = json.loads(text)
        if isinstance(payload, dict) and isinstance(payload.get("records"), list):
            items = payload["records"]
        elif isinstance(payload, list):
            items = payload
        else:
            raise ValueError(f"Unsupported JSON root structure in {path.name}")
        for idx, obj in enumerate(items, start=1):
            if isinstance(obj, dict):
                rows.append((idx, obj))
    else:
        raise ValueError(f"Unsupported file extension: {ext}")

    return ExtractedFile(path=path, filename=path.name, sha256=digest, rows=rows)
