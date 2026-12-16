# syntax=docker/dockerfile:1
FROM python:3.11-slim AS runner

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    APP_ENV=production \
    PROVIDER=live \
    DATABASE_PATH=/app/data/marketpulse.db \
    HOST=0.0.0.0 \
    PORT=8000

WORKDIR /app

RUN groupadd --system app && useradd --system --gid app app \
    && mkdir -p /app/data && chown -R app:app /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY --chown=app:app migrations ./migrations
COPY --chown=app:app marketpulse ./marketpulse

USER app
EXPOSE 8000
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import os, urllib.request; p=os.getenv('PORT','8000'); r=urllib.request.urlopen(f'http://127.0.0.1:{p}/health', timeout=3); exit(0 if r.status==200 else 1)"

CMD ["python", "-m", "marketpulse"]
