"""Framework-free HTTP primitives: Request / Response, routes with ``{param}`` patterns, JSON helpers."""
from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any
from urllib.parse import parse_qs, urlsplit

from app.auth.scopes import Principal


@dataclass
class Request:
    method: str
    url: str
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""
    path_params: dict[str, str] = field(default_factory=dict)

    @property
    def path(self) -> str:
        return urlsplit(self.url).path

    @property
    def query(self) -> dict[str, str]:
        return {k: v[-1] for k, v in parse_qs(urlsplit(self.url).query, keep_blank_values=True).items()}

    def header(self, name: str) -> str | None:
        name = name.lower()
        return next((v for k, v in self.headers.items() if k.lower() == name), None)

    def int_param(self, name: str) -> int:
        return int(self.path_params[name])

    def json(self) -> Any:
        if not self.body:
            return {}
        try:
            return json.loads(self.body)
        except ValueError as exc:
            raise HTTPError(400, "invalid_json", str(exc)) from exc


@dataclass
class Response:
    status: int
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""
    #: streamed body (consumed once); when set, ``body`` is ignored by servers
    stream: Iterator[bytes] | None = None

    def content(self) -> bytes:
        if self.stream is not None:
            self.body, self.stream = b"".join(self.stream), None
        return self.body

    def json(self) -> Any:
        return json.loads(self.content())


class HTTPError(Exception):
    def __init__(self, status: int, code: str, detail: Any = None) -> None:
        super().__init__(code)
        self.status, self.code, self.detail = status, code, detail


def _default(o: object) -> str:
    if isinstance(o, Decimal):
        return str(o)
    raise TypeError(f"{type(o).__name__} is not JSON serializable")


def json_response(status: int, payload: Any) -> Response:
    body = json.dumps(payload, default=_default, separators=(",", ":"), ensure_ascii=False).encode()
    return Response(status, {"content-type": "application/json"}, body)


def error_response(status: int, code: str, detail: Any = None) -> Response:
    payload: dict[str, Any] = {"error": code}
    if detail is not None:
        payload["detail"] = detail
    return json_response(status, payload)


@dataclass(frozen=True)
class Context:
    conn: sqlite3.Connection
    principal: Principal | None = None

    @property
    def org_id(self) -> int:
        if self.principal is None:
            raise HTTPError(401, "unauthorized")
        return self.principal.org_id


Handler = Callable[[Context, Request], Response]
_PARAM = re.compile(r"\{(\w+)\}")


@dataclass(frozen=True)
class Route:
    """``pattern`` like ``/items/{item_id}``; params named ``*_id`` only match digits. ``scope`` None = public."""
    method: str
    pattern: str
    handler: Handler
    scope: str | None = None

    @property
    def regex(self) -> re.Pattern[str]:
        def repl(m: re.Match[str]) -> str:
            name = m.group(1)
            return f"(?P<{name}>\\d+)" if name.endswith("_id") else f"(?P<{name}>[^/]+)"
        return re.compile("^" + _PARAM.sub(repl, self.pattern) + "$")

    @property
    def params(self) -> tuple[str, ...]:
        return tuple(_PARAM.findall(self.pattern))

    def match(self, path: str) -> dict[str, str] | None:
        m = self.regex.match(path)
        return m.groupdict() if m else None
