#!/usr/bin/env python3
"""Static security & repository hygiene checks across all 3 portfolio projects."""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

SKIP_DIRS = {
    ".git",
    ".venv",
    "node_modules",
    "dist",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "out",
    "data",
}

TEXT_EXTS = {
    ".ts", ".js", ".mjs", ".cjs", ".py", ".sql", ".sh", ".yml", ".yaml",
    ".json", ".toml", ".md", ".txt", ".csv", ".jsonl", ".env", ".example",
    ".html", ".css", ".editorconfig",
}

FORBIDDEN_FILES = {".env", ".env.local", ".env.production", "id_rsa", "id_ed25519"}
FORBIDDEN_EXTS = {".db", ".sqlite", ".sqlite3", ".pem", ".key", ".p12", ".pfx"}

SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("AWS Access Key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("GitHub Classic PAT", re.compile(r"\bghp_[A-Za-z0-9]{36}\b")),
    ("GitHub Fine-Grained PAT", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{40,}\b")),
    ("OpenAI-style Key", re.compile(r"\bsk-[A-Za-z0-9]{32,}\b")),
    ("Private Key Block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("Telegram Bot Token", re.compile(r"\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b")),
]

# Synthetic test fixtures explicitly allowed in tests/
ALLOWED_TEST_SNIPPETS = (
    "123456789:ABC",
    "123456:ABC",
    "12345678:AA",
    "999999999:AA",
    "000000000:AA",
)

TODO_RE = re.compile(r"\b(TODO|FIXME|XXX|HACK)\b")
CORE_CODE_ROOTS = (
    ROOT / "src",
    ROOT / "projects" / "marketpulse-api" / "marketpulse",
    ROOT / "projects" / "ledgerclean-etl" / "ledgerclean",
)


def iter_files() -> list[Path]:
    found: list[Path] = []
    for path in ROOT.rglob("*"):
        if any(part in SKIP_DIRS for part in path.relative_to(ROOT).parts):
            continue
        if path.is_file():
            found.append(path)
    return sorted(found)


def main() -> int:
    issues: list[str] = []
    files = iter_files()

    for path in files:
        rel = str(path.relative_to(ROOT))
        if path.name in FORBIDDEN_FILES or path.suffix.lower() in FORBIDDEN_EXTS:
            issues.append(f"[FORBIDDEN FILE] {rel}")
            continue

        if path.suffix.lower() not in TEXT_EXTS and path.name not in ("Dockerfile", "Makefile", ".gitignore", ".dockerignore"):
            continue
        if path.name == "package-lock.json":
            continue
        if rel == "scripts/security-check.py":
            continue

        try:
            content = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        is_test_or_doc = ("/tests/" in f"/{rel}" or rel.startswith("tests/") or rel.endswith(".md"))
        for label, pat in SECRET_PATTERNS:
            for m in pat.finditer(content):
                snippet = m.group(0)
                if is_test_or_doc and any(snippet.startswith(prefix) for prefix in ALLOWED_TEST_SNIPPETS):
                    continue
                if label == "Telegram Bot Token" and is_test_or_doc and "EXAMPLE" in snippet.upper():
                    continue
                if label == "Telegram Bot Token" and "ABCDEFGHIJKLMNOPQRSTUVWXYZ" in snippet:
                    continue
                line_no = content.count("\n", 0, m.start()) + 1
                issues.append(f"[SECRET:{label}] {rel}:{line_no}")

    # Guard against hardcoded legacy ETL salt outside validator/tests/docs
    legacy_salt = "local-dev-salt-override-in-prod"
    for code_root in CORE_CODE_ROOTS:
        if not code_root.exists():
            continue
        for path in sorted(code_root.rglob("*")):
            if any(part in SKIP_DIRS for part in path.parts) or not path.is_file():
                continue
            if path.suffix not in (".ts", ".py"):
                continue
            rel_code = str(path.relative_to(ROOT))
            text = path.read_text(encoding="utf-8", errors="ignore")
            if legacy_salt in text and rel_code != "projects/ledgerclean-etl/ledgerclean/transform.py":
                issues.append(f"[HARDCODED_SALT] {rel_code} references legacy dev salt")
            for idx, line in enumerate(text.splitlines(), start=1):
                if TODO_RE.search(line):
                    issues.append(f"[TODO/STUB] {rel_code}:{idx}: {line.strip()[:80]}")

    # Guard against deprecated Node base images across ALL Dockerfiles in the repo
    for df_path in sorted(ROOT.rglob("Dockerfile*")):
        if any(part in SKIP_DIRS for part in df_path.parts) or not df_path.is_file():
            continue
        df_text = df_path.read_text(encoding="utf-8", errors="ignore")
        if re.search(r"FROM\s+node:(16|18|20)\b", df_text):
            issues.append(f"[DOCKER] {df_path.relative_to(ROOT)} uses deprecated Node base image (require Node 24+)")

    # Check Dockerfiles run as non-root USER
    dockerfiles = [
        (ROOT / "Dockerfile", True),
        (ROOT / "projects" / "marketpulse-api" / "Dockerfile", True),
        (ROOT / "projects" / "ledgerclean-etl" / "Dockerfile", False),
    ]
    for df, needs_healthcheck in dockerfiles:
        if not df.exists():
            issues.append(f"[DOCKER] Missing {df.relative_to(ROOT)}")
            continue
        text = df.read_text(encoding="utf-8")
        if not re.search(r"^\s*USER\s+(?!root\b)\S+", text, re.MULTILINE):
            issues.append(f"[DOCKER] Missing non-root USER in {df.relative_to(ROOT)}")
        if needs_healthcheck and "HEALTHCHECK" not in text:
            issues.append(f"[DOCKER] Missing HEALTHCHECK in {df.relative_to(ROOT)}")

    # Check required security/hygiene files exist
    for req in (".env.example", "projects/marketpulse-api/.env.example", "projects/ledgerclean-etl/.env.example", ".gitignore"):
        if not (ROOT / req).exists():
            issues.append(f"[HYGIENE] Missing {req}")

    if issues:
        print(f"Security & hygiene check FAILED ({len(issues)} issue(s)):", file=sys.stderr)
        for item in issues:
            print(f"  - {item}", file=sys.stderr)
        return 1

    print(f"Security & hygiene check PASSED ({len(files)} files scanned, 0 issues).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
