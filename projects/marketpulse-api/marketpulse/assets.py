from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

AssetKind = Literal["crypto", "fiat"]


@dataclass(frozen=True)
class AssetInfo:
    symbol: str
    name: str
    kind: AssetKind
    base_price: float  # USD per 1 coin (crypto), units per 1 USD (fiat)
    coingecko_id: str | None = None


ASSETS: tuple[AssetInfo, ...] = (
    AssetInfo("BTC", "Bitcoin", "crypto", 65_000.0, "bitcoin"),
    AssetInfo("ETH", "Ethereum", "crypto", 3_200.0, "ethereum"),
    AssetInfo("SOL", "Solana", "crypto", 145.0, "solana"),
    AssetInfo("TON", "Toncoin", "crypto", 5.4, "the-open-network"),
    AssetInfo("BNB", "BNB", "crypto", 590.0, "binancecoin"),
    AssetInfo("XRP", "XRP", "crypto", 0.62, "ripple"),
    AssetInfo("DOGE", "Dogecoin", "crypto", 0.145, "dogecoin"),
    AssetInfo("ADA", "Cardano", "crypto", 0.48, "cardano"),
    AssetInfo("USD", "US Dollar", "fiat", 1.0),
    AssetInfo("EUR", "Euro", "fiat", 0.92),
    AssetInfo("GBP", "British Pound", "fiat", 0.79),
    AssetInfo("JPY", "Japanese Yen", "fiat", 152.0),
    AssetInfo("CHF", "Swiss Franc", "fiat", 0.88),
    AssetInfo("CAD", "Canadian Dollar", "fiat", 1.36),
    AssetInfo("AUD", "Australian Dollar", "fiat", 1.52),
    AssetInfo("TRY", "Turkish Lira", "fiat", 34.5),
    AssetInfo("AED", "UAE Dirham", "fiat", 3.6725),
    AssetInfo("IRR", "Iranian Rial", "fiat", 600_000.0),
)

ASSETS_BY_SYMBOL: dict[str, AssetInfo] = {a.symbol: a for a in ASSETS}
_CLEAN_RE = re.compile(r"[^A-Z0-9]")


def normalize_symbol(raw: str) -> str:
    return _CLEAN_RE.sub("", raw.strip().upper())


def get_asset(symbol: str) -> AssetInfo | None:
    return ASSETS_BY_SYMBOL.get(normalize_symbol(symbol))


def usd_per_unit(asset: AssetInfo, price: float) -> float:
    if asset.symbol == "USD":
        return 1.0
    if asset.kind == "crypto":
        return price
    return 1.0 / price


def convert_via_usd(
    amount: float,
    from_asset: AssetInfo,
    from_price: float,
    to_asset: AssetInfo,
    to_price: float,
) -> float:
    if from_asset.symbol == to_asset.symbol:
        return amount
    return (amount * usd_per_unit(from_asset, from_price)) / usd_per_unit(to_asset, to_price)
