"""GET /healthz through the app on the database configured by the settings (.env / defaults); 200 required."""
from __future__ import annotations

import sys

sys.path.insert(0, ".")

from app.db import connect  # noqa: E402
from app.main import create_app  # noqa: E402
from app.settings import get_settings  # noqa: E402

db = get_settings().db_path
r = create_app(connect(db)).request("GET", "/healthz")
print(f"GET /healthz on {db} -> {r.status} {r.content().decode()}")
sys.exit(0 if r.status == 200 else 1)
