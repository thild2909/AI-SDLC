"""Supplier schemas."""
from __future__ import annotations

from app.vendor.modelkit import BaseModel, validator


class SupplierOut(BaseModel):
    class Config:
        orm_mode = True

    id: int
    name: str
    contact_name: str
    email: str | None = None


class SupplierCreate(BaseModel):
    class Config:
        extra = "forbid"
        anystr_strip_whitespace = True

    name: str
    contact_name: str
    email: str | None = None

    @validator("contact_name")
    def _contact(cls, v: str) -> str:
        if not v:
            raise ValueError("contact_name must not be empty")
        return v


class SupplierPatch(BaseModel):
    class Config:
        extra = "forbid"
        anystr_strip_whitespace = True

    name: str | None = None
    contact_name: str | None = None
    email: str | None = None
