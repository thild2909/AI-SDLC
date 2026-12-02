from __future__ import annotations

from app.db import connect
from app.main import App, create_app


def test_healthz_ok_at_head(app: App) -> None:
    r = app.request("GET", "/healthz")
    assert r.status == 200
    assert r.json()["status"] == "ok"


def test_healthz_503_without_migrations() -> None:
    r = create_app(connect(":memory:")).request("GET", "/healthz")
    assert r.status == 503


def test_unknown_route_and_method(app: App) -> None:
    assert app.request("GET", "/nope").status == 404
    r = app.request("DELETE", "/healthz")
    assert r.status == 405
    assert r.headers["allow"] == "GET"
