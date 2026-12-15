from __future__ import annotations

from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    database_path: str = Field(default="./data/marketpulse.db", min_length=1)
    provider: Literal["mock", "live"] = "mock"
    api_key: str = ""
    rate_limit_per_min: int = Field(default=60, ge=1, le=10_000)
    max_upload_bytes: int = Field(default=2_097_152, ge=1024, le=20_971_520)
    max_stored_rows: int = Field(default=10_000, ge=10, le=100_000)
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    host: str = "127.0.0.1"
    port: int = Field(default=8000, ge=0, le=65_535)
    cors_origins: str = ""

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]
