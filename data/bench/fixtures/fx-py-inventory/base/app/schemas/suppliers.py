"""Supplier schemas."""
from __future__ import annotations

from app.vendor.modelkit import BaseModel, ConfigDict, field_validator


class SupplierOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    contact_name: str
    email: str | None = None


class SupplierCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str
    contact_name: str
    email: str | None = None

    @field_validator("contact_name")
    @classmethod
    def _contact(cls, v: str) -> str:
        if not v:
            raise ValueError("contact_name must not be empty")
        return v


class SupplierPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str | None = None
    contact_name: str | None = None
    email: str | None = None
