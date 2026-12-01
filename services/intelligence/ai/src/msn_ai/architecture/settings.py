"""Architecture settings (env prefix MSN_ARCH_)."""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def discover_repo_root(start: Path | None = None) -> Path | None:
    """First ancestor containing both `api/proto` and `db/postgres/migrations` (the monorepo root)."""
    here = (start or Path(__file__)).resolve()
    for d in [here, *here.parents]:
        if (d / "api" / "proto").is_dir() and (d / "db" / "postgres" / "migrations").is_dir():
            return d
    return None


def _default_repos() -> dict[str, str]:
    root = discover_repo_root()
    return {"msn-aisdlc": str(root)} if root else {}


class ArchitectureSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="MSN_ARCH_", extra="ignore")

    #: repository name → local checkout path. Callers name a repository; they never pass a filesystem path.
    repos: dict[str, str] = Field(default_factory=_default_repos)
    max_spec_chars: int = 60_000


@lru_cache(maxsize=1)
def get_arch_settings() -> ArchitectureSettings:
    return ArchitectureSettings()
