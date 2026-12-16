.PHONY: verify bot-test bot-smoke bot-sim bot-build api-test api-demo api-run etl-test etl-demo integration security pip-audit media clean

VENV_BIN := $(abspath .venv/bin)
PYTHON   ?= $(if $(wildcard $(VENV_BIN)/python),$(VENV_BIN)/python,$(shell command -v python3))
RUFF     ?= $(if $(wildcard $(VENV_BIN)/ruff),$(VENV_BIN)/ruff,ruff)
MYPY     ?= $(if $(wildcard $(VENV_BIN)/mypy),$(VENV_BIN)/mypy,mypy)
PYTEST   ?= $(if $(wildcard $(VENV_BIN)/pytest),$(VENV_BIN)/pytest,pytest)
PIPAUDIT ?= $(if $(wildcard $(VENV_BIN)/pip-audit),$(VENV_BIN)/pip-audit,pip-audit)

verify:
	bash scripts/verify-all.sh

bot-test:
	npm run typecheck && npm run lint && npm run build && npm test

bot-smoke:
	npm run smoke

bot-sim:
	npm run simulate

bot-build:
	npm run build

api-test:
	cd projects/marketpulse-api && "$(RUFF)" check . && "$(MYPY)" marketpulse tests && PYTHONPATH=. "$(PYTEST)" -v

api-demo:
	cd projects/marketpulse-api && PYTHONPATH=. "$(PYTHON)" scripts/demo.py

api-run:
	cd projects/marketpulse-api && PYTHONPATH=. "$(PYTHON)" -m marketpulse

etl-test:
	cd projects/ledgerclean-etl && "$(RUFF)" check . && "$(MYPY)" ledgerclean tests && PYTHONPATH=. "$(PYTEST)" -v

etl-demo:
	cd projects/ledgerclean-etl && PYTHONPATH=. "$(PYTHON)" -m ledgerclean ingest --input samples --db ./data/warehouse.db && PYTHONPATH=. "$(PYTHON)" -m ledgerclean report --db ./data/warehouse.db --out ./out && PYTHONPATH=. "$(PYTHON)" -m ledgerclean verify --db ./data/warehouse.db

integration:
	"$(PYTHON)" scripts/integration-check.py

security:
	"$(PYTHON)" scripts/security-check.py

pip-audit:
	"$(PIPAUDIT)" --vulnerability-service pypi --requirement projects/marketpulse-api/requirements.txt --requirement projects/ledgerclean-etl/requirements.txt --progress-spinner off

media:
	"$(PYTHON)" scripts/render_demo_media.py

clean:
	rm -rf dist data out projects/marketpulse-api/data projects/ledgerclean-etl/data projects/ledgerclean-etl/out
