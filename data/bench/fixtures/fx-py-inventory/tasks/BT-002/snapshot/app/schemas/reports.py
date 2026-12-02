"""Report schemas."""
from __future__ import annotations

from app.vendor.modelkit import BaseModel


class ValuationLineOut(BaseModel):
    sku: str
    name: str
    quantity: int
    value: float


class ValuationOut(BaseModel):
    warehouse: str
    currency: str = "USD"
    lines: list[ValuationLineOut]
    total: float
