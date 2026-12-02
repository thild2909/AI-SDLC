"""Warehouse schemas."""
from __future__ import annotations

from app.vendor.modelkit import BaseModel, validator


class WarehouseOut(BaseModel):
    class Config:
        orm_mode = True

    id: int
    code: str
    name: str


class WarehouseCreate(BaseModel):
    class Config:
        extra = "forbid"
        anystr_strip_whitespace = True

    code: str
    name: str

    @validator("code")
    def _code(cls, v: str) -> str:
        if not v:
            raise ValueError("code must not be empty")
        return v.upper()
