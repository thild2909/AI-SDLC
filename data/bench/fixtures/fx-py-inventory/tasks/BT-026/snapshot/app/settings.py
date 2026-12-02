"""Runtime settings (environment variables prefixed ``INVENTORY_``, optionally from ``.env``)."""
from __future__ import annotations

from app.vendor.modelkit import BaseSettings, validator


class Settings(BaseSettings):
    db_path: str = "var/inventory.db"
    host: str = "127.0.0.1"
    port: int = 8000
    page_size: int = 50
    debug: bool = False

    class Config:
        env_prefix = "INVENTORY_"
        env_file = ".env"

    @validator("page_size")
    def _page_size_bounds(cls, v: int) -> int:
        if not 1 <= v <= 500:
            raise ValueError("page_size must be between 1 and 500")
        return v


def get_settings() -> Settings:
    return Settings()
