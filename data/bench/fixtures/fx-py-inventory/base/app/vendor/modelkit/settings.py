"""modelkit.settings - environment-backed settings models (2.x API)."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, ClassVar

from . import BaseModel, ConfigDict


class SettingsConfigDict(ConfigDict, total=False):
    env_prefix: str
    env_file: str | None


def read_env_file(path: Path) -> dict[str, str]:
    """KEY=VALUE lines; blank lines and # comments ignored; surrounding quotes stripped."""
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        out[key.strip()] = value.strip().strip("'\"")
    return out


class BaseSettings(BaseModel):
    """Field values come from (highest first): keyword arguments, the environment, the env file, defaults."""
    model_config: ClassVar[SettingsConfigDict] = SettingsConfigDict(env_prefix="", env_file=None)

    def __init__(self, **values: Any) -> None:
        cfg: Any = self.model_config
        prefix = str(cfg.get("env_prefix") or "")
        env_file = cfg.get("env_file")
        file_values = read_env_file(Path(env_file)) if env_file else {}
        data: dict[str, Any] = {}
        for name in self.model_fields:
            key = (prefix + name).upper()
            if key in os.environ:
                data[name] = os.environ[key]
            elif key in file_values:
                data[name] = file_values[key]
        data.update(values)
        super().__init__(**data)
