"""Shared helpers + fixtures for the knowledge-base tests. Test modules import the fixtures explicitly: a conftest.py here
would shadow tests/knowledge/conftest.py, which sibling modules import as `conftest`."""
from __future__ import annotations

import io
import uuid
import zipfile
import zlib
from collections.abc import Callable, Iterator
from typing import Any

import pytest

_pool: Any = None


def pg_pool_or_skip() -> Any:
    """Shared psycopg pool against the local compose DB (MSN_DATABASE_URL); skips when 0050 is not applied."""
    global _pool
    if _pool is None:
        try:
            import atexit

            import psycopg
            from psycopg.rows import dict_row
            from psycopg_pool import ConnectionPool

            from msn_ai.core.settings import get_settings

            url = get_settings().database_url
            with psycopg.connect(url, connect_timeout=3) as conn:
                row = conn.execute("SELECT to_regclass('knowledge.items')").fetchone()
                if row is None or row[0] is None:
                    raise RuntimeError("schema knowledge missing (migration 0050)")
            p = ConnectionPool(url, min_size=1, max_size=3, kwargs={"row_factory": dict_row}, open=True)
            atexit.register(p.close)
        except Exception as exc:  # noqa: BLE001
            pytest.skip(f"postgres knowledge schema not reachable: {exc}")
        _pool = p
    return _pool


@pytest.fixture
def pg_pool() -> Any:
    return pg_pool_or_skip()


@pytest.fixture
def new_tenant(request: pytest.FixtureRequest) -> Iterator[Callable[[], str]]:
    """Unique tenant ids per test; Postgres rows of every tenant handed out are purged afterwards."""
    made: list[str] = []

    def factory() -> str:
        t = f"t_kb_{uuid.uuid4().hex[:10]}"
        made.append(t)
        return t

    yield factory
    if _pool is not None and made:
        from msn_ai.core.db import system_tx

        with system_tx(_pool) as conn:
            for t in made:
                for table in ("knowledge.relations", "knowledge.chunks", "knowledge.sources",
                              "knowledge.item_versions", "knowledge.items", "knowledge.code_chunks",
                              "knowledge.role_domain_access", "kg.anchors", "kg.edges", "kg.nodes"):
                    conn.execute(f"DELETE FROM {table} WHERE tenant_id = %s", (t,))  # type: ignore[arg-type]


# ---------------------------------------------------------------- document fixtures
def make_docx(paragraphs: list[tuple[str | None, str]], table: list[list[str]] | None = None) -> bytes:
    """Minimal DOCX: (style or None, text) paragraphs + optional table."""
    w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    body = []
    for style, text in paragraphs:
        ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
        body.append(f"<w:p>{ppr}<w:r><w:t>{text}</w:t></w:r></w:p>")
    if table:
        rows = "".join("<w:tr>" + "".join(f"<w:tc><w:p><w:r><w:t>{c}</w:t></w:r></w:p></w:tc>" for c in r) + "</w:tr>"
                       for r in table)
        body.append(f"<w:tbl>{rows}</w:tbl>")
    xml = f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{w}"><w:body>{"".join(body)}</w:body></w:document>'
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("word/document.xml", xml)
    return buf.getvalue()


def make_pdf(content_stream: bytes, compress: bool = True) -> bytes:
    data = zlib.compress(content_stream) if compress else content_stream
    filt = b" /Filter /FlateDecode" if compress else b""
    return (b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n2 0 obj\n<< /Length " + str(len(data)).encode()
            + filt + b" >>\nstream\n" + data + b"\nendstream\nendobj\n%%EOF\n")
