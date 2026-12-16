from __future__ import annotations

import hmac
import ipaddress
import json
import re
import secrets
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import asdict
from typing import Any, Literal

from fastapi import Depends, FastAPI, File, Header, Query, Request, Response, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException

from marketpulse import __version__
from marketpulse.analytics import compute_correlation_matrix, compute_series_analytics
from marketpulse.assets import ASSETS, convert_via_usd, get_asset, normalize_symbol
from marketpulse.config import Settings
from marketpulse.db import Database, SnapshotRecord
from marketpulse.errors import AppError, generate_error_id, utc_now_iso
from marketpulse.logging_utils import configure_logging, redact_secrets
from marketpulse.market_client import (
    BaseMarketClient,
    LiveMarketClient,
    MockMarketClient,
    ProviderError,
    ResilientMarketClient,
)
from marketpulse.profiler import (
    aggregate_rows,
    profile_csv_bytes,
    profile_json_records,
    render_summary_csv,
)
from marketpulse.rate_limit import TokenBucketRateLimiter
from marketpulse.schemas import (
    AggregateRequest,
    ConvertRequest,
    ProfileJsonRequest,
    SnapshotIngestRequest,
)

_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SAFE_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")


def _safe_filename(name: str | None) -> str:
    raw = (name or "upload.csv").replace("\\", "/").split("/")[-1]
    cleaned = _SAFE_FILENAME_RE.sub("_", raw).strip("._")
    return cleaned[:100] or "upload.csv"


def _resolve_client_ip(request: Request, cfg: Settings) -> str:
    peer = request.client.host if request.client and request.client.host else "unknown"
    if not cfg.trust_proxy_headers or peer == "unknown":
        return peer
    trusted = cfg.trusted_proxy_networks
    is_trusted = False
    if trusted == "*":
        is_trusted = True
    else:
        try:
            peer_ip = ipaddress.ip_address(peer)
            is_trusted = any(peer_ip in net for net in trusted)
        except ValueError:
            is_trusted = False
    if not is_trusted:
        return peer
    xff = request.headers.get("x-forwarded-for", "")
    if xff:
        first = xff.split(",")[0].strip()
        if first:
            return first
    xri = request.headers.get("x-real-ip", "").strip()
    return xri or peer


def _error_payload(
    *,
    error_id: str,
    code: str,
    message: str,
    request_id: str,
    now_ms: int,
    details: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "error_id": error_id,
        "code": code,
        "message": message,
        "request_id": request_id,
        "timestamp": utc_now_iso(now_ms),
    }
    if details:
        body["details"] = details
    return body


def create_app(
    settings: Settings | None = None,
    *,
    upstream_client: BaseMarketClient | None = None,
    clock_ms: Callable[[], int] | None = None,
) -> FastAPI:
    cfg = settings or Settings()
    now_fn = clock_ms or (lambda: int(time.time() * 1000))
    logger = configure_logging(cfg.log_level)
    if cfg.is_strict_env and not cfg.api_key:
        raise ValueError(f"API_KEY is required when APP_ENV={cfg.app_env}.")
    if not cfg.api_key:
        logger.warning(
            "MarketPulse API starting WITHOUT API_KEY authentication (allowed only in development/test)"
        )
    db = Database(cfg.database_path)
    db.migrate()

    upstream: BaseMarketClient
    if upstream_client is not None:
        upstream = upstream_client
    elif cfg.provider == "live":
        upstream = LiveMarketClient(clock_ms=now_fn)
    else:
        upstream = MockMarketClient(clock_ms=now_fn)

    market = ResilientMarketClient(upstream, db, clock_ms=now_fn)
    limiter = TokenBucketRateLimiter(
        cfg.rate_limit_per_min,
        clock_ms=now_fn,
        max_buckets=cfg.rate_limit_max_buckets,
        idle_ttl_sec=cfg.rate_limit_idle_ttl_sec,
    )
    started_at_ms = now_fn()
    metrics = {"requests_total": 0, "requests_5xx": 0, "requests_429": 0, "requests_401": 0}

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        logger.info("MarketPulse API starting", extra={"extra_data": {"provider": upstream.name, "db": cfg.database_path}})
        yield
        db.close()
        logger.info("MarketPulse API stopped")

    app = FastAPI(
        title="MarketPulse API",
        version=__version__,
        description="Resilient market/FX quotes, time-series analytics, and CSV/JSON data-profiling service.",
        docs_url="/docs" if cfg.docs_enabled else None,
        redoc_url="/redoc" if cfg.docs_enabled else None,
        openapi_url="/openapi.json" if cfg.docs_enabled else None,
        lifespan=lifespan,
    )
    app.state.db = db
    app.state.market = market
    app.state.settings = cfg
    app.state.limiter = limiter

    if cfg.cors_origin_list:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=cfg.cors_origin_list,
            allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
            allow_headers=["Content-Type", "X-API-Key", "X-Request-ID"],
        )

    @app.middleware("http")
    async def request_context_middleware(request: Request, call_next: Callable[[Request], Any]) -> Response:
        raw_req_id = request.headers.get("x-request-id", "")
        req_id = raw_req_id if _SAFE_REQUEST_ID_RE.match(raw_req_id) else secrets.token_hex(8)
        request.state.request_id = req_id
        t0 = time.perf_counter()
        metrics["requests_total"] += 1

        # Rate limit all non-health API calls (never trusting spoofed forwarded headers
        # unless TRUST_PROXY_HEADERS=true and the direct peer is in TRUSTED_PROXY_HOSTS).
        if request.url.path != "/health":
            client_ip = _resolve_client_ip(request, cfg)
            allowed, retry_after = limiter.allow(client_ip)
            if not allowed:
                metrics["requests_429"] += 1
                err_id = generate_error_id()
                return JSONResponse(
                    status_code=429,
                    headers={
                        "Retry-After": str(retry_after),
                        "X-Request-ID": req_id,
                        "X-Content-Type-Options": "nosniff",
                    },
                    content=_error_payload(
                        error_id=err_id,
                        code="RATE_LIMITED",
                        message=f"Rate limit exceeded. Retry in {retry_after}s.",
                        request_id=req_id,
                        now_ms=now_fn(),
                    ),
                )

        response: Response = await call_next(request)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        response.headers["X-Request-ID"] = req_id
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "no-referrer"
        if not request.url.path.startswith(("/docs", "/redoc")):
            response.headers["Cache-Control"] = "no-store"

        if response.status_code >= 500:
            metrics["requests_5xx"] += 1
        elif response.status_code == 401:
            metrics["requests_401"] += 1

        logger.info(
            "http_request",
            extra={
                "extra_data": {
                    "request_id": req_id,
                    "method": request.method,
                    "path": request.url.path,
                    "status": response.status_code,
                    "duration_ms": elapsed_ms,
                }
            },
        )
        return response

    @app.exception_handler(AppError)
    async def handle_app_error(request: Request, exc: AppError) -> JSONResponse:
        req_id = getattr(request.state, "request_id", secrets.token_hex(8))
        err_id = generate_error_id()
        now = now_fn()
        safe_msg = redact_secrets(exc.message)
        if exc.status_code >= 500:
            db.record_event(ts_ms=now, level="ERROR", event_type=exc.code, error_id=err_id, request_id=req_id, message=safe_msg)
        return JSONResponse(
            status_code=exc.status_code,
            headers={"X-Content-Type-Options": "nosniff", "X-Request-ID": req_id},
            content=_error_payload(error_id=err_id, code=exc.code, message=safe_msg, request_id=req_id, now_ms=now, details=exc.details),
        )

    @app.exception_handler(ProviderError)
    async def handle_provider_error(request: Request, exc: ProviderError) -> JSONResponse:
        req_id = getattr(request.state, "request_id", secrets.token_hex(8))
        err_id = generate_error_id()
        now = now_fn()
        safe_msg = redact_secrets(str(exc))
        logger.warning("Upstream provider error", extra={"extra_data": {"error_id": err_id, "request_id": req_id, "detail": safe_msg}})
        db.record_event(ts_ms=now, level="ERROR", event_type="PROVIDER_UNAVAILABLE", error_id=err_id, request_id=req_id, message=safe_msg)
        return JSONResponse(
            status_code=503,
            headers={"X-Content-Type-Options": "nosniff", "X-Request-ID": req_id},
            content=_error_payload(
                error_id=err_id,
                code="PROVIDER_UNAVAILABLE",
                message="Market data provider is temporarily unavailable. Please try again later.",
                request_id=req_id,
                now_ms=now,
            ),
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        req_id = getattr(request.state, "request_id", secrets.token_hex(8))
        err_id = generate_error_id()
        issues = [{"loc": [str(p) for p in e.get("loc", ())], "msg": redact_secrets(str(e.get("msg", "")))} for e in exc.errors()]
        return JSONResponse(
            status_code=422,
            headers={"X-Content-Type-Options": "nosniff", "X-Request-ID": req_id},
            content=_error_payload(
                error_id=err_id,
                code="VALIDATION_ERROR",
                message="Request validation failed.",
                request_id=req_id,
                now_ms=now_fn(),
                details={"issues": issues},
            ),
        )

    @app.exception_handler(StarletteHTTPException)
    async def handle_http_exception(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        req_id = getattr(request.state, "request_id", secrets.token_hex(8))
        err_id = generate_error_id()
        return JSONResponse(
            status_code=exc.status_code,
            headers={"X-Content-Type-Options": "nosniff", "X-Request-ID": req_id},
            content=_error_payload(
                error_id=err_id,
                code=f"HTTP_{exc.status_code}",
                message=redact_secrets(str(exc.detail)),
                request_id=req_id,
                now_ms=now_fn(),
            ),
        )

    @app.exception_handler(Exception)
    async def handle_unexpected(request: Request, exc: Exception) -> JSONResponse:
        req_id = getattr(request.state, "request_id", secrets.token_hex(8))
        err_id = generate_error_id()
        now = now_fn()
        logger.exception("Unhandled error", extra={"extra_data": {"error_id": err_id, "request_id": req_id}})
        db.record_event(
            ts_ms=now,
            level="ERROR",
            event_type="INTERNAL_ERROR",
            error_id=err_id,
            request_id=req_id,
            message=type(exc).__name__,
        )
        return JSONResponse(
            status_code=500,
            headers={"X-Content-Type-Options": "nosniff", "X-Request-ID": req_id},
            content=_error_payload(
                error_id=err_id,
                code="INTERNAL_ERROR",
                message=f"An unexpected error occurred. Reference: {err_id}",
                request_id=req_id,
                now_ms=now,
            ),
        )

    def require_api_key(x_api_key: str | None = Header(default=None, alias="X-API-Key")) -> None:
        if not cfg.api_key:
            return
        if not x_api_key or not hmac.compare_digest(x_api_key.encode("utf-8"), cfg.api_key.encode("utf-8")):
            raise AppError("UNAUTHORIZED", "Valid X-API-Key header is required.", status_code=401)

    auth_dep = [Depends(require_api_key)]

    @app.get("/health", tags=["system"])
    def health() -> JSONResponse:
        db_ok = db.health_check()
        p_status = market.status()
        status_str = "error" if not db_ok else ("ok" if p_status["circuit_state"] == "closed" else "degraded")
        code = 200 if db_ok else 503
        return JSONResponse(
            status_code=code,
            content={
                "status": status_str,
                "version": __version__,
                "uptime_sec": max(0, (now_fn() - started_at_ms) // 1000),
                "db": "ok" if db_ok else "error",
                "db_size_bytes": db.size_bytes(),
                "provider": p_status,
                "auth_enabled": bool(cfg.api_key),
                "ts": utc_now_iso(now_fn()),
            },
        )

    @app.get("/metrics", tags=["system"], dependencies=auth_dep)
    def get_metrics() -> dict[str, Any]:
        return {
            **metrics,
            "datasets_count": db.count_datasets(),
            "provider": market.status(),
            "uptime_sec": max(0, (now_fn() - started_at_ms) // 1000),
        }

    @app.get("/api/v1/assets", tags=["market"], dependencies=auth_dep)
    def list_assets() -> dict[str, Any]:
        return {
            "count": len(ASSETS),
            "assets": [{"symbol": a.symbol, "name": a.name, "kind": a.kind} for a in ASSETS],
        }

    @app.get("/api/v1/quotes", tags=["market"], dependencies=auth_dep)
    async def get_quotes(
        symbols: str = Query(..., min_length=1, description="Comma-separated asset symbols, e.g. BTC,ETH,EUR"),
        refresh: bool = Query(default=False),
    ) -> dict[str, Any]:
        raw_syms = [normalize_symbol(s) for s in symbols.split(",") if s.strip()]
        if not raw_syms or len(raw_syms) > 25:
            raise AppError("INVALID_SYMBOLS", "Provide between 1 and 25 symbols.")
        unknown = [s for s in raw_syms if get_asset(s) is None]
        if unknown:
            raise AppError("UNKNOWN_SYMBOL", f"Unsupported symbol(s): {', '.join(unknown)}", status_code=404)
        quotes = await market.get_quotes(raw_syms, force_refresh=refresh)
        return {
            "count": len(quotes),
            "is_demo": market.upstream.is_demo,
            "quotes": [asdict(quotes[s]) for s in raw_syms if s in quotes],
        }

    @app.post("/api/v1/convert", tags=["market"], dependencies=auth_dep)
    async def convert(body: ConvertRequest) -> dict[str, Any]:
        from_asset = get_asset(body.from_symbol)
        to_asset = get_asset(body.to_symbol)
        if from_asset is None or to_asset is None:
            raise AppError("UNKNOWN_SYMBOL", "One or both currency symbols are unsupported.", status_code=404)
        quotes = await market.get_quotes([from_asset.symbol, to_asset.symbol])
        fq = quotes[from_asset.symbol]
        tq = quotes[to_asset.symbol]
        converted = convert_via_usd(body.amount, from_asset, fq.price, to_asset, tq.price)
        return {
            "amount": body.amount,
            "from": from_asset.symbol,
            "to": to_asset.symbol,
            "result": round(converted, 6),
            "rate": round(converted / body.amount, 8),
            "is_demo": fq.is_demo or tq.is_demo,
            "is_stale": fq.is_stale or tq.is_stale,
        }

    @app.post("/api/v1/snapshots/ingest", tags=["market"], dependencies=auth_dep)
    def ingest_snapshots(body: SnapshotIngestRequest) -> dict[str, Any]:
        records: list[SnapshotRecord] = []
        for item in body.snapshots:
            sym = normalize_symbol(item.symbol)
            if get_asset(sym) is None:
                raise AppError("UNKNOWN_SYMBOL", f"Unsupported symbol: {item.symbol}", status_code=400)
            records.append(SnapshotRecord(sym, item.price, normalize_symbol(item.quote), item.source, item.ts_ms))
        inserted = db.insert_snapshots(records)
        return {"received": len(records), "inserted": inserted, "duplicates_ignored": len(records) - inserted}

    @app.get("/api/v1/analytics/correlation", tags=["analytics"], dependencies=auth_dep)
    async def correlation(
        symbols: str = Query(..., description="Comma-separated symbols (2-10)"),
        window: Literal["24h", "7d"] = Query(default="7d"),
    ) -> dict[str, Any]:
        raw_syms = list(dict.fromkeys(normalize_symbol(s) for s in symbols.split(",") if s.strip()))
        if len(raw_syms) < 2 or len(raw_syms) > 10:
            raise AppError("INVALID_SYMBOLS", "Provide between 2 and 10 unique symbols.")
        for s in raw_syms:
            if get_asset(s) is None:
                raise AppError("UNKNOWN_SYMBOL", f"Unsupported symbol: {s}", status_code=404)
        hours = 24 if window == "24h" else 168
        series = {s: await market.get_history(s, hours) for s in raw_syms}
        bucket_ms = 3_600_000 if window == "24h" else 4 * 3_600_000
        return {"window": window, **compute_correlation_matrix(series, bucket_ms=bucket_ms)}

    @app.get("/api/v1/analytics/{symbol}", tags=["analytics"], dependencies=auth_dep)
    async def symbol_analytics(
        symbol: str,
        window: Literal["24h", "7d"] = Query(default="24h"),
    ) -> dict[str, Any]:
        asset = get_asset(symbol)
        if asset is None:
            raise AppError("UNKNOWN_SYMBOL", f"Unsupported symbol: {symbol}", status_code=404)
        hours = 24 if window == "24h" else 168
        points = await market.get_history(asset.symbol, hours)
        return compute_series_analytics(asset.symbol, points, window)

    @app.post("/api/v1/datasets/upload", tags=["datasets"], status_code=201, dependencies=auth_dep)
    async def upload_dataset(file: UploadFile = File(...)) -> dict[str, Any]:  # noqa: B008
        raw = await file.read(cfg.max_upload_bytes + 1)
        if len(raw) > cfg.max_upload_bytes:
            raise AppError(
                "FILE_TOO_LARGE",
                f"File exceeds maximum allowed size of {cfg.max_upload_bytes} bytes.",
                status_code=413,
            )
        fname = _safe_filename(file.filename)
        summary, row_dicts = profile_csv_bytes(raw, fname)
        dataset_id = f"ds_{secrets.token_hex(6)}"
        stored_rows = row_dicts[: cfg.max_stored_rows]
        summary["stored_rows_for_aggregation"] = len(stored_rows)
        db.save_dataset(
            dataset_id=dataset_id,
            filename=fname,
            rows_count=summary["rows_count"],
            columns_count=summary["columns_count"],
            duplicate_rows=summary["duplicate_rows"],
            delimiter=summary["delimiter"],
            summary=summary,
            stored_rows=stored_rows,
            created_at_ms=now_fn(),
        )
        return {"id": dataset_id, **summary}

    @app.post(
        "/api/v1/datasets/profile-json",
        tags=["datasets"],
        status_code=201,
        dependencies=auth_dep,
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {"application/json": {"schema": ProfileJsonRequest.model_json_schema()}},
            }
        },
    )
    async def profile_json(request: Request) -> dict[str, Any]:
        raw_cl = request.headers.get("content-length")
        if raw_cl is not None:
            try:
                cl = int(raw_cl)
            except ValueError as exc:
                raise AppError("INVALID_CONTENT_LENGTH", "Invalid Content-Length header.", status_code=400) from exc
            if cl < 0:
                raise AppError("INVALID_CONTENT_LENGTH", "Invalid Content-Length header.", status_code=400)
            if cl > cfg.max_profile_json_bytes:
                raise AppError(
                    "PAYLOAD_TOO_LARGE",
                    f"JSON payload exceeds maximum allowed size of {cfg.max_profile_json_bytes} bytes.",
                    status_code=413,
                )
        chunks: list[bytes] = []
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > cfg.max_profile_json_bytes:
                raise AppError(
                    "PAYLOAD_TOO_LARGE",
                    f"JSON payload exceeds maximum allowed size of {cfg.max_profile_json_bytes} bytes.",
                    status_code=413,
                )
            chunks.append(chunk)
        raw_bytes = b"".join(chunks)
        try:
            body = ProfileJsonRequest.model_validate_json(raw_bytes)
        except ValidationError as exc:
            raise RequestValidationError(exc.errors()) from exc
        fname = _safe_filename(body.filename)
        summary, row_dicts = profile_json_records(body.records, fname)
        dataset_id = f"ds_{secrets.token_hex(6)}"
        stored_rows = row_dicts[: cfg.max_stored_rows]
        summary["stored_rows_for_aggregation"] = len(stored_rows)
        db.save_dataset(
            dataset_id=dataset_id,
            filename=fname,
            rows_count=summary["rows_count"],
            columns_count=summary["columns_count"],
            duplicate_rows=summary["duplicate_rows"],
            delimiter=summary["delimiter"],
            summary=summary,
            stored_rows=stored_rows,
            created_at_ms=now_fn(),
        )
        return {"id": dataset_id, **summary}

    @app.get("/api/v1/datasets", tags=["datasets"], dependencies=auth_dep)
    def list_datasets(
        limit: int = Query(default=20, ge=1, le=100),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        items, total = db.list_datasets(limit=limit, offset=offset)
        return {"total": total, "limit": limit, "offset": offset, "items": items}

    @app.get("/api/v1/datasets/{dataset_id}", tags=["datasets"], dependencies=auth_dep)
    def get_dataset(dataset_id: str) -> dict[str, Any]:
        ds = db.get_dataset(dataset_id)
        if ds is None:
            raise AppError("NOT_FOUND", f"Dataset '{dataset_id}' not found.", status_code=404)
        return ds

    @app.post("/api/v1/datasets/{dataset_id}/aggregate", tags=["datasets"], dependencies=auth_dep)
    def aggregate_dataset(dataset_id: str, body: AggregateRequest) -> dict[str, Any]:
        ds = db.get_dataset(dataset_id)
        if ds is None:
            raise AppError("NOT_FOUND", f"Dataset '{dataset_id}' not found.", status_code=404)
        rows = db.get_dataset_rows(dataset_id)
        groups = aggregate_rows(rows, body.group_by, body.metric, body.ops)
        return {"dataset_id": dataset_id, "group_by": body.group_by, "metric": body.metric, "groups": groups}

    @app.get("/api/v1/datasets/{dataset_id}/export", tags=["datasets"], dependencies=auth_dep)
    def export_dataset(
        dataset_id: str,
        fmt: Literal["csv", "json"] = Query(default="csv", alias="format"),
    ) -> Response:
        ds = db.get_dataset(dataset_id)
        if ds is None:
            raise AppError("NOT_FOUND", f"Dataset '{dataset_id}' not found.", status_code=404)
        stem = _safe_filename(ds["filename"]).rsplit(".", 1)[0]
        if fmt == "json":
            return Response(
                content=json.dumps(ds["summary"], indent=2),
                media_type="application/json",
                headers={"Content-Disposition": f'attachment; filename="{stem}-summary.json"'},
            )
        csv_body = render_summary_csv(ds["summary"])
        return Response(
            content=csv_body,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{stem}-summary.csv"'},
        )

    @app.delete("/api/v1/datasets/{dataset_id}", tags=["datasets"], dependencies=auth_dep)
    def delete_dataset(dataset_id: str) -> dict[str, Any]:
        if not db.delete_dataset(dataset_id):
            raise AppError("NOT_FOUND", f"Dataset '{dataset_id}' not found.", status_code=404)
        return {"deleted": True, "id": dataset_id}

    @app.get("/api/v1/errors", tags=["system"], dependencies=auth_dep)
    def recent_errors(limit: int = Query(default=20, ge=1, le=100)) -> dict[str, Any]:
        items = db.list_recent_errors(limit=limit)
        return {"count": len(items), "errors": items}

    return app
