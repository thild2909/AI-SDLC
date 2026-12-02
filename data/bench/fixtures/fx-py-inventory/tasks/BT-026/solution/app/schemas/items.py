"""Item schemas."""
from __future__ import annotations

from decimal import Decimal

from app.vendor.modelkit import BaseModel, ConfigDict, field_validator


def _check_cost(v: Decimal | None) -> Decimal | None:
    if v is None:
        return v
    if v < 0:
        raise ValueError("unit_cost must not be negative")
    exponent = v.as_tuple().exponent
    if isinstance(exponent, int) and exponent < -4:
        raise ValueError("unit_cost has at most 4 decimals")
    return v


class ItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    sku: str
    name: str
    unit_cost: Decimal
    supplier_id: int | None = None


class ItemCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    sku: str
    name: str
    unit_cost: Decimal
    supplier_id: int | None = None

    @field_validator("sku")
    @classmethod
    def _sku(cls, v: str) -> str:
        if not v:
            raise ValueError("sku must not be empty")
        return v.upper()

    @field_validator("unit_cost")
    @classmethod
    def _unit_cost(cls, v: Decimal) -> Decimal | None:
        return _check_cost(v)


class ItemPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str | None = None
    unit_cost: Decimal | None = None

    @field_validator("unit_cost")
    @classmethod
    def _unit_cost(cls, v: Decimal | None) -> Decimal | None:
        return _check_cost(v)
