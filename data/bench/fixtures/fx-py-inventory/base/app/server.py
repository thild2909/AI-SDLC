"""Development server: ``python -m app.server`` (wsgiref, settings host/port/db_path)."""
from __future__ import annotations

from wsgiref.simple_server import make_server

from app.db import connect
from app.main import create_app
from app.settings import get_settings


def main() -> None:
    s = get_settings()
    app = create_app(connect(s.db_path))
    with make_server(s.host, s.port, app) as httpd:
        print(f"serving on http://{s.host}:{s.port}")
        httpd.serve_forever()


if __name__ == "__main__":
    main()
