import os, sys
from sqlalchemy import create_engine

DATABASE_URL = os.environ.get("DATABASE_URL")


def get_session(
    readonly: bool = False,
):
    engine = create_engine(DATABASE_URL or "sqlite://")
    return engine


class _Internal:
    pass
