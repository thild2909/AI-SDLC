"""Numbered migration modules ``mNNNN_<name>.py``, applied by ``python -m app.migrate``.

Each module defines::

    revision = "0003"            # 4 digits, equal to the file number
    down_revision = "0002"       # previous revision (None for the first)
    manual = False               # True: never applied by a plain `up`; only with `up --to <revision>`

    def up(conn: sqlite3.Connection) -> None: ...
    def down(conn: sqlite3.Connection) -> None: ...

``up`` / ``down`` run inside one transaction opened by the runner: use ``conn.execute`` (never ``executescript``,
which commits). A plain ``up`` stops before the first ``manual`` revision (the deploy "head").
"""
