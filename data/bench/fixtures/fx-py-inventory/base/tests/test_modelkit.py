"""The vendored modelkit 1.x shim must keep warning (callers are expected to use the 2.x API)."""
from __future__ import annotations

import pytest

from app.vendor import modelkit
from app.vendor.modelkit import BaseModel, ConfigDict, ValidationError, field_validator


class Thing(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str
    qty: int = 1

    @field_validator("name")
    @classmethod
    def _upper(cls, v: str) -> str:
        return v.upper()


def test_v2_api() -> None:
    t = Thing.model_validate({"name": " bolt ", "qty": "3"})
    assert t.model_dump() == {"name": "BOLT", "qty": 3}
    with pytest.raises(ValidationError):
        Thing(name="x", other=1)


def test_v1_api_is_deprecated() -> None:
    with pytest.deprecated_call():
        class Legacy(BaseModel):
            name: str

            class Config:
                orm_mode = True
    with pytest.deprecated_call():
        assert Legacy(name="a").dict() == {"name": "a"}
    with pytest.deprecated_call():
        modelkit.validator("name")
    with pytest.deprecated_call():
        getattr(modelkit, "BaseSettings")
