from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, Field

OrderStatus = Literal["paid", "pending", "refunded", "cancelled"]

# Maps messy source column names -> canonical field name
COLUMN_ALIASES: dict[str, str] = {
    "order_id": "order_id",
    "orderid": "order_id",
    "id": "order_id",
    "invoice_id": "order_id",
    "order_date": "order_date",
    "orderdate": "order_date",
    "date": "order_date",
    "created_at": "order_date",
    "customer_email": "customer_email",
    "cust_email": "customer_email",
    "email": "customer_email",
    "buyer_email": "customer_email",
    "sku": "sku",
    "product_id": "sku",
    "item_code": "sku",
    "product": "product_name",
    "product_name": "product_name",
    "item": "product_name",
    "category": "category",
    "dept": "category",
    "region": "region",
    "territory": "region",
    "channel": "channel",
    "source_channel": "channel",
    "qty": "quantity",
    "quantity": "quantity",
    "units": "quantity",
    "amount": "amount",
    "total_amount": "amount",
    "total": "amount",
    "revenue": "amount",
    "price": "amount",
    "currency": "currency",
    "ccy": "currency",
    "status": "status",
    "state": "status",
    "note": "note",
    "notes": "note",
    "memo": "note",
}


class CleanOrder(BaseModel):
    order_id: str = Field(..., min_length=1, max_length=64)
    date_key: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    year: int
    month: int
    day: int
    quarter: int
    year_month: str
    customer_hash: str | None = None
    email_masked: str | None = None
    sku: str = Field(..., min_length=1, max_length=64)
    product_name: str = Field(..., min_length=1, max_length=128)
    category: str = Field(..., min_length=1, max_length=64)
    region: str = Field(..., min_length=1, max_length=32)
    channel: str = Field(..., min_length=1, max_length=32)
    quantity: int = Field(..., ge=1, le=1_000_000)
    original_amount: float = Field(..., gt=0, le=1e12)
    currency: str = Field(..., min_length=3, max_length=3)
    fx_rate_to_usd: float = Field(..., gt=0)
    amount_usd: float = Field(..., gt=0)
    status: OrderStatus = "paid"
    note: str = ""
    source_file: str


@dataclass(frozen=True)
class QuarantineRecord:
    source_file: str
    row_number: int
    reason_code: str
    reason_detail: str
    raw: dict[str, object]
