"""Apply db/postgres/migrations/*.sql to PostgreSQL (fix-forward, hash-chained) and db/neo4j/*.cypher to Neo4j.

Usage:
  python tools/migrate.py            # uses MSN_DATABASE_URL (default: local compose)
  python tools/migrate.py --neo4j    # also apply Neo4j constraints
"""
from __future__ import annotations

import argparse
import hashlib
import os
import pathlib
import sys

import psycopg

ROOT = pathlib.Path(__file__).resolve().parent.parent
MIGRATIONS = ROOT / "db" / "postgres" / "migrations"
NEO4J = ROOT / "db" / "neo4j"
DEFAULT_URL = "postgresql://msn:msn_dev_password@localhost:15432/msn"


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def migrate_postgres(url: str) -> list[str]:
    applied_now: list[str] = []
    with psycopg.connect(url, autocommit=False) as conn:
        conn.execute(
            """CREATE TABLE IF NOT EXISTS public.schema_migrations (
                 id text PRIMARY KEY, checksum text NOT NULL, chain_hash text NOT NULL,
                 applied_at timestamptz NOT NULL DEFAULT now())"""
        )
        conn.commit()
        rows = conn.execute("SELECT id, checksum, chain_hash FROM public.schema_migrations ORDER BY id").fetchall()
        applied = {r[0]: (r[1], r[2]) for r in rows}
        prev = "genesis"
        for path in sorted(MIGRATIONS.glob("[0-9][0-9][0-9][0-9]_*.sql")):
            sql = path.read_text(encoding="utf-8")
            checksum = sha256(sql)
            chain = sha256(prev + checksum)
            if path.name in applied:
                if applied[path.name][0] != checksum:
                    raise SystemExit(f"migration {path.name} changed after being applied (fix-forward only)")
                prev = applied[path.name][1]
                continue
            with conn.transaction():
                conn.execute(sql)  # type: ignore[arg-type]
                conn.execute(
                    "INSERT INTO public.schema_migrations (id, checksum, chain_hash) VALUES (%s,%s,%s)",
                    (path.name, checksum, chain),
                )
            prev = chain
            applied_now.append(path.name)
    return applied_now


def migrate_neo4j(uri: str, user: str, password: str) -> int:
    from neo4j import GraphDatabase

    count = 0
    with GraphDatabase.driver(uri, auth=(user, password)) as driver:
        for path in sorted(NEO4J.glob("*.cypher")):
            body = "\n".join(
                line for line in path.read_text(encoding="utf-8").splitlines() if not line.lstrip().startswith("//")
            )
            for stmt in [s.strip() for s in body.split(";") if s.strip()]:
                driver.execute_query(stmt)
                count += 1
    return count


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--neo4j", action="store_true")
    args = ap.parse_args()
    url = os.environ.get("MSN_DATABASE_URL", DEFAULT_URL)
    done = migrate_postgres(url)
    print(f"postgres: applied {len(done)} migration(s): {', '.join(done) or '-'}")
    if args.neo4j:
        n = migrate_neo4j(
            os.environ.get("MSN_NEO4J_URI", "bolt://localhost:7687"),
            os.environ.get("MSN_NEO4J_USER", "neo4j"),
            os.environ.get("MSN_NEO4J_PASSWORD", "msn_dev_password"),
        )
        print(f"neo4j: applied {n} statement(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
