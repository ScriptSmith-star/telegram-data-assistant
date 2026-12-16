from __future__ import annotations

import ipaddress
from typing import Literal

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

MIN_PROD_API_KEY_CHARS = 32

_DISALLOWED_KEY_FRAGMENTS = (
    "changeme",
    "change-me",
    "change_me",
    "replace-with",
    "replace_with",
    "your-api-key",
    "your_api_key",
    "placeholder",
    "example",
    "sample",
    "default",
    "password",
    "demo-key",
    "test-key",
    "secret-key",
)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_env: Literal["development", "test", "staging", "production"] = "development"
    database_path: str = Field(default="./data/marketpulse.db", min_length=1)
    # Fail-safe default applied in _validate_security: "live" in staging/production,
    # "mock" in development/test when not explicitly provided.
    provider: Literal["mock", "live"] = "live"
    api_key: str = ""
    enable_docs: bool | None = None
    rate_limit_per_min: int = Field(default=60, ge=1, le=10_000)
    rate_limit_max_buckets: int = Field(default=10_000, ge=1, le=500_000)
    rate_limit_idle_ttl_sec: float = Field(default=600.0, ge=1.0, le=86_400.0)
    max_upload_bytes: int = Field(default=2_097_152, ge=1024, le=20_971_520)
    max_profile_json_bytes: int = Field(default=5_242_880, ge=1024, le=52_428_800)
    max_stored_rows: int = Field(default=10_000, ge=10, le=100_000)
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    host: str = "127.0.0.1"
    port: int = Field(default=8000, ge=0, le=65_535)
    cors_origins: str = ""
    trust_proxy_headers: bool = False
    trusted_proxy_hosts: str = "127.0.0.1,::1"

    @property
    def is_strict_env(self) -> bool:
        return self.app_env in ("staging", "production")

    @property
    def docs_enabled(self) -> bool:
        if self.enable_docs is not None:
            return self.enable_docs
        return not self.is_strict_env

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def trusted_proxy_networks(
        self,
    ) -> list[ipaddress.IPv4Network | ipaddress.IPv6Network] | Literal["*"]:
        entries = [e.strip() for e in self.trusted_proxy_hosts.split(",") if e.strip()]
        if "*" in entries:
            return "*"
        nets: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
        for entry in entries:
            nets.append(ipaddress.ip_network(entry, strict=False))
        return nets

    @model_validator(mode="after")
    def _validate_security(self) -> Settings:
        if "provider" not in self.model_fields_set:
            self.provider = "live" if self.is_strict_env else "mock"

        if self.trust_proxy_headers:
            # Validate syntax of trusted_proxy_hosts eagerly on startup.
            for entry in (e.strip() for e in self.trusted_proxy_hosts.split(",") if e.strip()):
                if entry != "*":
                    try:
                        ipaddress.ip_network(entry, strict=False)
                    except ValueError as exc:
                        raise ValueError(f"Invalid TRUSTED_PROXY_HOSTS entry: {entry!r}") from exc

        key = self.api_key.strip()
        self.api_key = key
        if self.is_strict_env:
            if self.provider == "mock":
                raise ValueError(
                    f"PROVIDER=mock is not permitted when APP_ENV={self.app_env}. "
                    "Use PROVIDER=live (the default in staging/production) or APP_ENV=development for offline demos."
                )
            if not key:
                raise ValueError(
                    f"API_KEY is required when APP_ENV={self.app_env}. "
                    'Generate one with: python3 -c "import secrets; print(secrets.token_urlsafe(32))".'
                )
            if len(key) < MIN_PROD_API_KEY_CHARS:
                raise ValueError(
                    f"API_KEY must be at least {MIN_PROD_API_KEY_CHARS} characters when APP_ENV={self.app_env}."
                )
            lower = key.lower()
            if any(frag in lower for frag in _DISALLOWED_KEY_FRAGMENTS):
                raise ValueError(
                    f"API_KEY must not use a sample or placeholder value when APP_ENV={self.app_env}."
                )
            if len(set(key)) < 8:
                raise ValueError(
                    f"API_KEY has insufficient randomness (need >= 8 distinct characters) when APP_ENV={self.app_env}."
                )
        return self
