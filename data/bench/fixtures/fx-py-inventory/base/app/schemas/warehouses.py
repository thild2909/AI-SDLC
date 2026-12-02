"""Warehouse schemas."""
from __future__ import annotations

from app.vendor.modelkit import BaseModel, ConfigDict, field_validator


class WarehouseOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    code: str
    name: str


class WarehouseCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    code: str
    name: str

    @field_validator("code")
    @classmethod
    def _code(cls, v: str) -> str:
        if not v:
            raise ValueError("code must not be empty")
        return v.upper()
