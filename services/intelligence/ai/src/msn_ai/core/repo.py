"""Locate repo-level source directories (`agents/`, `data/`) that the service loads at runtime.

Resolution order: explicit path (settings / env, e.g. MSN_AGENTS_DIR, MSN_DATA_DIR) → walk up from this file to the
first directory that contains `<name>/<marker>` (works from a source checkout and from an editable install).
A deployed service without the repo checkout must set the env var.
"""
from __future__ import annotations

from pathlib import Path


class RepoDirNotFound(FileNotFoundError):
    pass


def find_repo_dir(name: str, marker: str, explicit: str | Path | None = None, start: Path | None = None) -> Path:
    if explicit:
        p = Path(explicit).expanduser().resolve()
        if not (p / marker).exists():
            raise RepoDirNotFound(f"{p} does not look like the {name}/ directory (missing {marker})")
        return p
    here = (start or Path(__file__)).resolve()
    for d in [here, *here.parents]:
        cand = d / name
        if (cand / marker).exists():
            return cand
    raise RepoDirNotFound(f"cannot locate the repo {name}/ directory from {here} (set MSN_{name.upper()}_DIR)")
