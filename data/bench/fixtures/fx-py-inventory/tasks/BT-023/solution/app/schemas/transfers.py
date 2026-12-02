"""Transfer schemas."""
from __future__ import annotations

from app.vendor.modelkit import BaseModel, ConfigDict, field_validator


class TransferCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    item_id: int
    from_warehouse: str
    to_warehouse: str
    quantity: int

    @field_validator("quantity")
    @classmethod
    def _positive(cls, v: int) -> int:
        if v <= 0:
            raise ValueError("quantity must be positive")
        return v


class TransferReceive(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    quantity_received: int
    reason: str | None = None


class TransferOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    item_id: int
    from_warehouse: str
    to_warehouse: str
    quantity: int
    quantity_received: int | None = None
    status: str
    approved_by: str | None = None
    loss_reason: str | None = None
