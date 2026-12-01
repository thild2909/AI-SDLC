from fastapi import APIRouter, Depends
from ..db.session import get_session

router = APIRouter(prefix="/items")


@router.get("/{item_id}")
def read_item(item_id: int, s=Depends(get_session)):
    return {"id": item_id}


@router.post("/")
def create_item(payload: dict):
    """Create an item.

def fake_in_docstring():
    pass
"""
    return payload


class ItemService:
    def list(self):
        return []

    def _private(self):
        return None
