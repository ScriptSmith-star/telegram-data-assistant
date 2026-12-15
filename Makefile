.PHONY: verify bot-test bot-smoke bot-sim bot-build api-test api-demo api-run etl-test etl-demo integration security media clean

PYTHON ?= $(shell [ -x .venv/bin/python ] && echo .venv/bin/python || command -v python3)
RUFF   ?= $(shell [ -x .venv/bin/ruff ] && echo .venv/bin/ruff || echo ruff)
MYPY   ?= $(shell [ -x .venv/bin/mypy ] && echo .venv/bin/mypy || echo mypy)
PYTEST ?= $(shell [ -x .venv/bin/pytest ] && echo .venv/bin/pytest || echo pytest)

verify:
	bash scripts/verify-all.sh

bot-test:
	npm run typecheck && npm run lint && npm test

bot-smoke:
	npm run smoke

bot-sim:
	npm run simulate

bot-build:
	npm run build

api-test:
	cd projects/marketpulse-api && ../../$(RUFF) check . && ../../$(MYPY) marketpulse && PYTHONPATH=. ../../$(PYTEST) -v

api-demo:
	cd projects/marketpulse-api && ../../$(PYTHON) scripts/demo.py

api-run:
	cd projects/marketpulse-api && ../../$(PYTHON) -m marketpulse

etl-test:
	cd projects/ledgerclean-etl && ../../$(RUFF) check . && ../../$(MYPY) ledgerclean && PYTHONPATH=. ../../$(PYTEST) -v

etl-demo:
	cd projects/ledgerclean-etl && PYTHONPATH=. ../../$(PYTHON) -m ledgerclean ingest --input samples --db ./data/warehouse.db && PYTHONPATH=. ../../$(PYTHON) -m ledgerclean report --db ./data/warehouse.db --out ./out && PYTHONPATH=. ../../$(PYTHON) -m ledgerclean verify --db ./data/warehouse.db

integration:
	$(PYTHON) scripts/integration-check.py

security:
	$(PYTHON) scripts/security-check.py

media:
	$(PYTHON) scripts/render_demo_media.py

clean:
	rm -rf dist data out projects/marketpulse-api/data projects/ledgerclean-etl/data projects/ledgerclean-etl/out
