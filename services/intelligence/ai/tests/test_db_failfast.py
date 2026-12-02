"""Regression: a Postgres that accepts TCP but never answers (paused container behind Docker's port proxy) must not
hang requests / tasks forever — connections fail fast (msn_ai.core.db.connect_kwargs)."""
from __future__ import annotations

import socket
import threading
import time

import psycopg
import pytest
from psycopg_pool import ConnectionPool, PoolTimeout

from msn_ai.core.db import connect_kwargs


@pytest.fixture
def silent_server() -> tuple[str, list[socket.socket]]:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(16)
    held: list[socket.socket] = []
    stop = threading.Event()

    def accept() -> None:
        srv.settimeout(0.2)
        while not stop.is_set():
            try:
                held.append(srv.accept()[0])  # accept, never reply
            except OSError:
                continue

    t = threading.Thread(target=accept, daemon=True)
    t.start()
    url = f"postgresql://u:p@127.0.0.1:{srv.getsockname()[1]}/db"
    yield url, held
    stop.set()
    t.join(1)
    for s in held:
        s.close()
    srv.close()


def test_connect_kwargs_defaults_and_url_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MSN_DB_CONNECT_TIMEOUT_S", "7")
    kw = connect_kwargs("postgresql://u@h/db")
    assert kw["connect_timeout"] == 7 and kw["keepalives"] == 1
    kw = connect_kwargs("postgresql://u@h/db?connect_timeout=2&keepalives=0")
    assert "connect_timeout" not in kw and "keepalives" not in kw


def test_connect_to_unresponsive_server_fails_fast(silent_server: tuple[str, list[socket.socket]],
                                                   monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MSN_DB_CONNECT_TIMEOUT_S", "1")
    url, _ = silent_server
    t0 = time.monotonic()
    with pytest.raises(psycopg.OperationalError):
        psycopg.connect(url, **connect_kwargs(url))
    assert time.monotonic() - t0 < 10


def test_pool_checkout_times_out_instead_of_hanging(silent_server: tuple[str, list[socket.socket]],
                                                    monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MSN_DB_CONNECT_TIMEOUT_S", "1")
    url, _ = silent_server
    pool = ConnectionPool(url, min_size=1, max_size=1, kwargs=connect_kwargs(url), timeout=2, open=False)
    pool.open(wait=False)
    try:
        t0 = time.monotonic()
        with pytest.raises(PoolTimeout), pool.connection():
            pass
        assert time.monotonic() - t0 < 10
    finally:
        pool.close(timeout=1)
