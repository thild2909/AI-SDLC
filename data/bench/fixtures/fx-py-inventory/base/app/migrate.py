"""Migration runner.

    python -m app.migrate up [--to REV]      apply pending revisions up to the deploy head (or REV, may be manual)
    python -m app.migrate down [--to REV]    revert the latest revision (or every revision after REV; "base" = all)
    python -m app.migrate status             applied / pending revisions
    (all commands accept --db PATH; default: settings.db_path, i.e. $INVENTORY_DB_PATH or .env)
"""
from __future__ import annotations

import argparse
import importlib
import pkgutil
import re
import sqlite3
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from types import ModuleType

from app import migrations as _package
from app.clock import now_iso
from app.db import connect

_NAME = re.compile(r"^m(\d{4})_\w+$")


class MigrationError(RuntimeError):
    pass


@dataclass(frozen=True)
class Migration:
    revision: str
    down_revision: str | None
    manual: bool
    name: str
    module: ModuleType

    def up(self, conn: sqlite3.Connection) -> None:
        self.module.up(conn)

    def down(self, conn: sqlite3.Connection) -> None:
        self.module.down(conn)


def discover() -> list[Migration]:
    """Every migration module, ordered; the down_revision chain is validated."""
    found: list[Migration] = []
    for info in pkgutil.iter_modules(_package.__path__):
        m = _NAME.match(info.name)
        if not m:
            continue
        mod = importlib.import_module(f"{_package.__name__}.{info.name}")
        rev = str(getattr(mod, "revision", ""))
        if rev != m.group(1):
            raise MigrationError(f"{info.name}: revision {rev!r} does not match the file number {m.group(1)}")
        found.append(Migration(rev, getattr(mod, "down_revision", None), bool(getattr(mod, "manual", False)),
                               info.name, mod))
    found.sort(key=lambda x: x.revision)
    prev: str | None = None
    for mig in found:
        if mig.down_revision != prev:
            raise MigrationError(f"{mig.name}: down_revision {mig.down_revision!r} != previous revision {prev!r}")
        prev = mig.revision
    return found


def default_head(migs: Sequence[Migration] | None = None) -> str | None:
    """The last revision a plain ``up`` applies (everything before the first manual revision)."""
    head: str | None = None
    for mig in migs if migs is not None else discover():
        if mig.manual:
            break
        head = mig.revision
    return head


def _ensure_table(conn: sqlite3.Connection) -> None:
    conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (revision TEXT PRIMARY KEY, applied_at TEXT NOT NULL)")


def applied(conn: sqlite3.Connection) -> list[str]:
    _ensure_table(conn)
    return [r[0] for r in conn.execute("SELECT revision FROM schema_migrations ORDER BY revision")]


def current(conn: sqlite3.Connection) -> str | None:
    revs = applied(conn)
    return revs[-1] if revs else None


def _run(conn: sqlite3.Connection, mig: Migration, direction: str) -> None:
    conn.execute("BEGIN")
    try:
        if direction == "up":
            mig.up(conn)
            conn.execute("INSERT INTO schema_migrations (revision, applied_at) VALUES (?, ?)", (mig.revision, now_iso()))
        else:
            mig.down(conn)
            conn.execute("DELETE FROM schema_migrations WHERE revision = ?", (mig.revision,))
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")


def upgrade(conn: sqlite3.Connection, target: str | None = None) -> list[str]:
    """Apply pending revisions up to ``target`` (default: the deploy head). Returns the revisions applied."""
    migs = discover()
    if target is not None and target not in {m.revision for m in migs}:
        raise MigrationError(f"unknown revision {target!r}")
    done = set(applied(conn))
    out: list[str] = []
    for mig in migs:
        if target is None and mig.manual:
            break
        if mig.revision not in done:
            _run(conn, mig, "up")
            out.append(mig.revision)
        if mig.revision == target:
            break
    return out


def downgrade(conn: sqlite3.Connection, target: str | None = None) -> list[str]:
    """Revert the latest revision, or every applied revision after ``target`` ("base" = all)."""
    migs = {m.revision: m for m in discover()}
    revs = applied(conn)
    if target is None:
        revs = revs[-1:]
    else:
        revs = [r for r in revs if target == "base" or r > target]
    out: list[str] = []
    for rev in reversed(revs):
        if rev not in migs:
            raise MigrationError(f"applied revision {rev} has no migration module")
        _run(conn, migs[rev], "down")
        out.append(rev)
    return out


def main(argv: Sequence[str] | None = None) -> int:
    from app.settings import get_settings

    p = argparse.ArgumentParser(prog="python -m app.migrate", description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("command", choices=("up", "down", "status"))
    p.add_argument("--db", default=None, help="sqlite database path (default: settings.db_path)")
    p.add_argument("--to", default=None, help="target revision")
    ns = p.parse_args(argv)
    conn = connect(ns.db or get_settings().db_path)
    try:
        if ns.command == "up":
            done = upgrade(conn, ns.to)
            print("applied: " + (", ".join(done) or "nothing (up to date)"))
        elif ns.command == "down":
            done = downgrade(conn, ns.to)
            print("reverted: " + (", ".join(done) or "nothing"))
        else:
            have = set(applied(conn))
            head = default_head()
            for mig in discover():
                state = "applied" if mig.revision in have else "pending"
                flag = " (manual)" if mig.manual else ""
                print(f"{mig.revision} {mig.name} {state}{flag}")
            print(f"deploy head: {head}; current: {current(conn)}")
    except MigrationError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
