"""Stock movement and stock level schemas."""
from __future__ import annotations

from typing import Literal

from app.vendor.modelkit import BaseModel, validator


class MovementOut(BaseModel):
    class Config:
        orm_mode = True

    id: int
    item_id: int
    warehouse: str
    kind: str
    quantity: int
    reason: str | None = None
    created_at: str


class StockOut(BaseModel):
    class Config:
        orm_mode = True

    warehouse: str
    quantity: int
    reserved: int
    available: int


class MovementCreate(BaseModel):
    class Config:
        extra = "forbid"
        anystr_strip_whitespace = True

    warehouse: str
    kind: Literal["receipt", "sale", "adjustment"]
    quantity: int
    reason: str | None = None

    @validator("quantity")
    def _non_zero(cls, v: int) -> int:
        if v == 0:
            raise ValueError("quantity must not be zero")
        return v
