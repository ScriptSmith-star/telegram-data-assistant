#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PYTHON="${PYTHON:-}"
if [[ -z "$PYTHON" ]]; then
  if [[ -x "$ROOT/.venv/bin/python" ]]; then
    PYTHON="$ROOT/.venv/bin/python"
    RUFF="$ROOT/.venv/bin/ruff"
    MYPY="$ROOT/.venv/bin/mypy"
    PYTEST="$ROOT/.venv/bin/pytest"
    PIPAUDIT="$ROOT/.venv/bin/pip-audit"
  else
    PYTHON="$(command -v python3)"
    RUFF="ruff"
    MYPY="mypy"
    PYTEST="pytest"
    PIPAUDIT="pip-audit"
  fi
else
  BIN_DIR="$(dirname "$PYTHON")"
  RUFF="$BIN_DIR/ruff"
  MYPY="$BIN_DIR/mypy"
  PYTEST="$BIN_DIR/pytest"
  PIPAUDIT="$BIN_DIR/pip-audit"
fi

echo "=== [1/6] Core Bot: Telegram Data Assistant (TypeScript / Node.js) ==="
npm run typecheck
npm run lint
npm run build
npm test
npm run smoke
npm audit --audit-level=low

echo ""
echo "=== [2/6] Companion Module: MarketPulse API (Python / FastAPI) ==="
(
  cd "$ROOT/projects/marketpulse-api"
  "$RUFF" check .
  "$MYPY" marketpulse tests
  PYTHONPATH=. "$PYTEST" -q
  "$PYTHON" scripts/demo.py > /dev/null
)

echo ""
echo "=== [3/6] Companion Module: LedgerClean ETL (Python / CLI / SQLite) ==="
(
  cd "$ROOT/projects/ledgerclean-etl"
  "$RUFF" check .
  "$MYPY" ledgerclean tests
  PYTHONPATH=. "$PYTEST" -q
)

echo ""
echo "=== [4/6] Cross-Module Integration (ETL -> API -> Bot Simulator) ==="
"$PYTHON" scripts/integration-check.py

echo ""
echo "=== [5/6] Security & Hygiene Scanner ==="
"$PYTHON" scripts/security-check.py

echo ""
echo "=== [6/6] Python Dependency Vulnerability Audit (pip-audit) ==="
if command -v "$PIPAUDIT" >/dev/null 2>&1 || [[ -x "$PIPAUDIT" ]]; then
  "$PIPAUDIT" --vulnerability-service pypi \
    --requirement projects/marketpulse-api/requirements.txt \
    --requirement projects/ledgerclean-etl/requirements.txt \
    --progress-spinner off
else
  echo "SKIP: pip-audit not installed locally (enforced in GitHub Actions CI)."
fi

echo ""
echo "ALL CHECKS PASSED."
