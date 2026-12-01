"""ERD extractor on the real migrations + synthetic edge cases."""
from __future__ import annotations

from pathlib import Path

import pytest

from msn_ai.architecture.extractors.reader import RepoReader, RepoReadError
from msn_ai.architecture.extractors.sql import extract_erd, parse_migrations, schema_to_model, split_top, strip_sql


def test_real_migrations(repo: RepoReader) -> None:
    model, schema, files = extract_erd(repo)
    assert files[0].endswith("0000_foundation.sql") and files == sorted(files)
    assert len(schema.tables) > 30 and schema.warnings == []
    wi = schema.tables["work.work_items"]
    assert wi.primary_key == ["work_item_id"]
    cols = wi.columns
    assert cols["work_item_id"].pk and not cols["tenant_id"].nullable and cols["description"].default == "''"
    assert cols["created_at"].type == "timestamptz" and cols["created_at"].default == "now()"
    assert cols["ambiguity_score"].nullable and cols["ambiguity_score"].type == "numeric"
    assert "status" in cols and "risk_tier" in cols  # columns after CHECKs with nested parens / literals
    sv = schema.tables["work.spec_versions"]
    assert sv.primary_key == ["spec_id", "version"] and sv.checks >= 1
    assert schema.tables["work.tasks"].columns["task_id"].pk
    # ALTER TABLE … ADD COLUMN IF NOT EXISTS (0016)
    inv = schema.tables["tools.invocations"].columns
    assert inv["fencing_token"].type == "bigint" and inv["fencing_token"].default == "0" and not inv["fencing_token"].nullable
    assert any(f.endswith("0016_tools.sql") for f in schema.tables["tools.invocations"].files)
    # FKs: inline REFERENCES without column resolve to the target PK
    ids = {e.id for e in model.edges}
    assert "fk:core.projects(tenant_id)->core.tenants" in ids
    assert "fk:work.specs(work_item_id)->work.work_items" in ids
    proj = next(n for n in model.nodes if n.id == "table:core.projects")
    tcol = next(c for c in proj.attributes["columns"] if c["name"] == "tenant_id")
    assert tcol["references"] == "core.tenants(tenant_id)"
    fk = next(e for e in model.edges if e.id == "fk:core.projects(tenant_id)->core.tenants")
    assert fk.from_ == "table:core.projects" and fk.attributes == {"columns": ["tenant_id"], "refColumns": ["tenant_id"]}
    assert proj.group == "core" and proj.attributes["files"][0].endswith("0000_foundation.sql")
    # vector + array types
    types = {c.type for t in schema.tables.values() for c in t.columns.values()}
    assert any(t.startswith("vector(") for t in types) and "text[]" in types


SYN = """
-- comment with CREATE TABLE fake.x (a int);
/* block CREATE TABLE fake.y (b int); */
CREATE TABLE IF NOT EXISTS app.users (
  user_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK (email ~ '^[^@,()]+@[^@]+$'),
  "Display Name" varchar(200),
  score numeric(10, 2) DEFAULT (round((1.5)::numeric, 2)),
  tags text[] NOT NULL DEFAULT '{}',
  embedding vector(256),
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TABLE app.orders (
  order_id bigint GENERATED ALWAYS AS IDENTITY,
  user_id uuid NOT NULL REFERENCES app.users(user_id) ON DELETE CASCADE,
  note text DEFAULT 'a, b; (c)',
  shop_id int,
  CONSTRAINT orders_pk PRIMARY KEY (order_id),
  CHECK (note IS NULL OR (length(note) > 0 AND note <> ')')),
  UNIQUE (user_id, order_id)
);
CREATE TABLE plain (id int PRIMARY KEY, parent int REFERENCES plain);
DO $$ BEGIN
  CREATE TABLE ignored.inside_do (x int);
END $$;
CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $fn$ SELECT 1; $fn$;
ALTER TABLE app.orders ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'new', DROP COLUMN shop_id;
ALTER TABLE IF EXISTS app.orders ADD CONSTRAINT orders_user_fk FOREIGN KEY (user_id, order_id) REFERENCES app.users (user_id, user_id);
ALTER TABLE app.users RENAME COLUMN score TO rating;
CREATE TABLE gone (x int); DROP TABLE IF EXISTS gone;
"""


def test_synthetic_edge_cases() -> None:
    s = parse_migrations([("m/0001.sql", SYN)])
    assert sorted(s.tables) == ["app.orders", "app.users", "public.plain"]
    u = s.tables["app.users"].columns
    assert list(u) == ["user_id", "email", "Display Name", "rating", "tags", "embedding", "created_at"]
    assert u["user_id"].pk and u["user_id"].default == "gen_random_uuid()"
    assert u["email"].unique and not u["email"].nullable
    assert u["Display Name"].type == "varchar(200)" and u["rating"].type == "numeric(10, 2)"
    assert u["tags"].type == "text[]" and u["tags"].default == "'{}'" and u["embedding"].type == "vector(256)"
    assert u["created_at"].type == "timestamp with time zone"
    o = s.tables["app.orders"]
    assert o.primary_key == ["order_id"] and list(o.columns) == ["order_id", "user_id", "note", "status"]
    assert o.columns["note"].default == "'a, b; (c)'" and o.columns["status"].default == "'new'"
    assert o.uniques == [["user_id", "order_id"]] and o.checks == 1
    assert [(f.columns, f.ref_table, f.ref_columns, f.name) for f in o.foreign_keys] == [
        (["user_id"], "app.users", ["user_id"], None), (["user_id", "order_id"], "app.users", ["user_id", "user_id"], "orders_user_fk")]
    m = schema_to_model(s)
    ids = {e.id for e in m.edges}
    assert ids == {"fk:app.orders(user_id)->app.users", "fk:app.orders(user_id,order_id)->app.users",
                   "fk:public.plain(parent)->public.plain"}
    plain = next(n for n in m.nodes if n.id == "table:public.plain")
    assert next(c for c in plain.attributes["columns"] if c["name"] == "parent")["references"] == "public.plain(id)"


def test_unknown_fk_target_is_a_warning() -> None:
    s = parse_migrations([("a.sql", "CREATE TABLE a.t (x int REFERENCES b.missing);")])
    m = schema_to_model(s)
    assert m.edges == [] and any("unknown table b.missing" in w for w in s.warnings)


def test_lexing_helpers() -> None:
    assert strip_sql("select '--not a comment' -- real\n") == "select '--not a comment' \n"
    assert split_top("a (1, 2), 'x, y', b") == ["a (1, 2)", "'x, y'", "b"]
    assert "$BODY$" in strip_sql("DO $$ x; y; $$;")


def test_reader_refuses_escapes(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_text("ok")
    r = RepoReader(tmp_path)
    assert r.read("a.txt") == "ok"
    for bad in ("../x", "/etc/passwd", "C:/Windows/win.ini", "sub/../../x"):
        with pytest.raises(RepoReadError):
            r.read(bad)
    (tmp_path / "big.txt").write_text("x" * 100)
    with pytest.raises(RepoReadError):
        RepoReader(tmp_path, max_file_bytes=10).read("big.txt")
    assert len(r.digest()) == 64 and r.files_read == ["a.txt"]
