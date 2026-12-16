from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class ConvertRequest(BaseModel):
    amount: float = Field(..., gt=0, le=1e15)
    from_symbol: str = Field(..., min_length=1, max_length=16, alias="from")
    to_symbol: str = Field(..., min_length=1, max_length=16, alias="to")

    model_config = {"populate_by_name": True}


class SnapshotItemIn(BaseModel):
    symbol: str = Field(..., min_length=1, max_length=16)
    price: float = Field(..., gt=0)
    quote: str = Field(default="USD", min_length=1, max_length=16)
    source: str = Field(default="external", min_length=1, max_length=32)
    ts_ms: int = Field(..., gt=0)


class SnapshotIngestRequest(BaseModel):
    snapshots: list[SnapshotItemIn] = Field(..., min_length=1, max_length=5_000)


class ProfileJsonRequest(BaseModel):
    filename: str = Field(default="payload.json", min_length=1, max_length=128)
    records: list[dict[str, Any]] = Field(..., min_length=1, max_length=50_000)


AggOp = Literal["count", "sum", "mean", "min", "max", "median"]


class AggregateRequest(BaseModel):
    group_by: str = Field(..., min_length=1, max_length=128)
    metric: str | None = Field(default=None, max_length=128)
    ops: list[AggOp] | None = None
