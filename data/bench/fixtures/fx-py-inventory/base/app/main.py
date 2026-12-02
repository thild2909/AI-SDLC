"""The application: routing, authentication, error mapping. ``App`` is also a WSGI callable."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable, Iterable
from typing import Any

from app.api import all_routes
from app.auth.scopes import authenticate
from app.http import Context, HTTPError, Request, Response, Route, error_response
from app.vendor.modelkit import ValidationError

_REASONS = {200: "OK", 201: "Created", 204: "No Content", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
            404: "Not Found", 405: "Method Not Allowed", 409: "Conflict", 422: "Unprocessable Entity",
            500: "Internal Server Error", 503: "Service Unavailable"}


class App:
    def __init__(self, conn: sqlite3.Connection, routes: list[Route] | None = None) -> None:
        self.conn = conn
        self.routes: list[Route] = routes if routes is not None else all_routes()

    def handle(self, req: Request) -> Response:
        path = req.path
        allowed: list[str] = []
        for route in self.routes:
            params = route.match(path)
            if params is None:
                continue
            if route.method != req.method:
                allowed.append(route.method)
                continue
            req.path_params = params
            principal = None
            if route.scope is not None:
                principal = authenticate(self.conn, req.header("authorization"))
                if principal is None:
                    return error_response(401, "unauthorized")
                if route.scope not in principal.scopes:
                    return error_response(403, "forbidden", f"requires scope {route.scope}")
            try:
                return route.handler(Context(self.conn, principal), req)
            except HTTPError as exc:
                return error_response(exc.status, exc.code, exc.detail)
            except ValidationError as exc:
                return error_response(422, "validation_error", exc.errors)
        if allowed:
            resp = error_response(405, "method_not_allowed")
            resp.headers["allow"] = ", ".join(sorted(set(allowed)))
            return resp
        return error_response(404, "route_not_found")

    def request(self, method: str, url: str, *, token: str | None = None, body: Any = None,
                headers: dict[str, str] | None = None) -> Response:
        """Convenience for tests and tools: build a Request, handle it."""
        h = dict(headers or {})
        if token is not None:
            h["Authorization"] = f"Bearer {token}"
        raw = b""
        if body is not None:
            raw = body if isinstance(body, bytes) else json.dumps(body).encode()
            h.setdefault("Content-Type", "application/json")
        return self.handle(Request(method, url, h, raw))

    # ------------------------------------------------------------------ WSGI
    def __call__(self, environ: dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
        length = int(environ.get("CONTENT_LENGTH") or 0)
        body = environ["wsgi.input"].read(length) if length else b""
        headers = {k[5:].replace("_", "-").lower(): str(v) for k, v in environ.items() if k.startswith("HTTP_")}
        if environ.get("CONTENT_TYPE"):
            headers["content-type"] = str(environ["CONTENT_TYPE"])
        url = str(environ.get("PATH_INFO") or "/")
        if environ.get("QUERY_STRING"):
            url += "?" + str(environ["QUERY_STRING"])
        resp = self.handle(Request(str(environ["REQUEST_METHOD"]), url, headers, body))
        start_response(f"{resp.status} {_REASONS.get(resp.status, 'Unknown')}", list(resp.headers.items()))
        return resp.stream if resp.stream is not None else [resp.body]


def create_app(conn: sqlite3.Connection) -> App:
    return App(conn)
