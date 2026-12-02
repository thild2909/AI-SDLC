"""Stock movement and stock level schemas."""
from __future__ import annotations

from typing import Literal

from app.vendor.modelkit import BaseModel, ConfigDict, field_validator


class MovementOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    item_id: int
    warehouse: str
    kind: str
    quantity: int
    reason: str | None = None
    created_at: str


class StockOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    warehouse: str
    quantity: int
    reserved: int
    available: int


class MovementCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    warehouse: str
    kind: Literal["receipt", "sale", "adjustment"]
    quantity: int
    reason: str | None = None

    @field_validator("quantity")
    @classmethod
    def _non_zero(cls, v: int) -> int:
        if v == 0:
            raise ValueError("quantity must not be zero")
        return v
