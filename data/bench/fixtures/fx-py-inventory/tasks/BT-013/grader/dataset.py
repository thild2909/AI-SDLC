"""Deterministic suppliers dataset (stands in for the 1.2M-row production table; sized to keep checks fast)."""
from __future__ import annotations

import sqlite3

FIRST = ["Ana", "Bob", "Chen", "Dara", "Emeka", "Fatima", "Goran", "Hana", "Ivan", "Joana"]
MIDDLE = ["Maria", "Lee", "De", "Van", ""]
LAST = ["Silva", "O'Neil", "Nakamura", "Kowalski", "Okafor", "Haddad", "Novak", "Jensen", "Petrov", "Costa"]


def contact_name(i: int) -> str:
    f, m, last = FIRST[i % 10], MIDDLE[(i // 10) % 5], LAST[(i // 50) % 10]
    kind = i % 7
    if kind == 0:
        return f  # single token
    if kind == 1:
        return f"  {f}  {last}  "  # padded
    return " ".join(x for x in (f, m, last) if x)


def expected_split(name: str) -> tuple[str, str]:
    first, _, last = name.strip().rpartition(" ")
    return (last, "") if not first else (first.strip(), last.strip())


def seed_suppliers(conn: sqlite3.Connection, rows: int) -> None:
    conn.execute("BEGIN")
    conn.executemany("INSERT INTO suppliers (org_id, name, contact_name, email, created_at) "
                     "VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')",
                     ((1 + i % 3, f"Supplier {i}", contact_name(i), f"s{i}@example.test") for i in range(rows)))
    conn.execute("COMMIT")
