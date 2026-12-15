# syntax=docker/dockerfile:1
FROM python:3.11-slim AS runner

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    LEDGERCLEAN_ENV=production \
    LEDGERCLEAN_DB=/app/data/warehouse.db

WORKDIR /app

RUN groupadd --system app && useradd --system --gid app app \
    && mkdir -p /app/data /app/out && chown -R app:app /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY --chown=app:app migrations ./migrations
COPY --chown=app:app ledgerclean ./ledgerclean
COPY --chown=app:app samples ./samples

USER app
VOLUME ["/app/data", "/app/out"]

ENTRYPOINT ["python", "-m", "ledgerclean"]
CMD ["--help"]
