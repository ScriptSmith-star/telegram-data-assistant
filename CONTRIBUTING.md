# Contributing

Contributions are welcome! This repository contains the core **Telegram Data Assistant** project and two companion Python 3.11+ modules, all offline-first in `development`:

1. **Telegram Data Assistant** (root — Node 24+, TypeScript strict ESM, grammY, SQLite WAL)
2. **MarketPulse API** (`projects/marketpulse-api` — companion module; Python 3.11+, FastAPI, Pydantic v2, SQLite WAL)
3. **LedgerClean ETL** (`projects/ledgerclean-etl` — companion module; Python 3.11+, CLI, Pydantic v2, SQLite star schema)

## Workflow

1. Create a focused branch (`feat/...`, `fix/...`, `docs/...`).
2. Follow `.editorconfig` and keep changes scoped.
3. Add or update automated tests for every bug fix or feature.
4. Keep offline zero-config execution working in `development` (never require API keys to run tests or demos).
5. Run the unified verification suite before opening a PR:
   ```bash
   make verify
   ```
6. Write concise Conventional Commit messages (`feat(api): ...`, `fix(etl): ...`, `docs: ...`).

## Core Conventions

- **No TODOs or stubs** in core code (`src/`, `marketpulse/`, `ledgerclean/`).
- **No secrets** (`.env`, tokens, API keys, `*.db`, `*.pem`) committed to Git. Never pass `--pii-salt` on the CLI; use `LEDGERCLEAN_PII_SALT` or `--pii-salt-file`.
- **Strict typing:** `tsc --noEmit` + ESLint `recommendedTypeChecked` for TS; `mypy --strict` (including `tests/`) + `ruff` for Python.
