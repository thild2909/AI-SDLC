"""modelkit 2.x - a tiny vendored, pydantic-shaped validation library (stdlib only).

2.x API:  ``model_config = ConfigDict(...)``, ``@field_validator`` (+ ``@classmethod``), ``.model_dump()``,
          ``Model.model_validate(obj)`` (``from_attributes=True`` for objects), ``modelkit.settings.BaseSettings``
          configured with ``SettingsConfigDict``.
1.x API:  ``class Config`` (``orm_mode``, ``anystr_strip_whitespace``), ``@validator``, ``.dict()``, ``.parse_obj()``,
          ``.from_orm()`` and ``modelkit.BaseSettings`` still work through a compatibility shim that emits
          ``DeprecationWarning``; the shim is removed in modelkit 3.0. Do not edit vendored code - migrate callers.
"""
from __future__ import annotations

import builtins
import types
import typing
import warnings
from collections.abc import Callable, Mapping
from decimal import Decimal, InvalidOperation
from typing import Any, ClassVar, Literal, Self, TypedDict

__version__ = "2.0.0"
__all__ = ["BaseModel", "ConfigDict", "ValidationError", "field_validator", "validator"]


class ConfigDict(TypedDict, total=False):
    from_attributes: bool
    extra: Literal["ignore", "forbid"]
    str_strip_whitespace: bool


class ValidationError(ValueError):
    def __init__(self, errors: builtins.list[builtins.dict[str, str]]) -> None:
        self.errors = errors
        super().__init__("; ".join(f"{e['loc']}: {e['msg']}" for e in errors))


_MISSING: Any = object()
_V1_CONFIG = {"orm_mode": "from_attributes", "anystr_strip_whitespace": "str_strip_whitespace"}


def _deprecated(msg: str, stacklevel: int = 3) -> None:
    warnings.warn(f"{msg} [modelkit 1.x API, removed in 3.0]", DeprecationWarning, stacklevel=stacklevel)


def field_validator(*fields: str) -> Callable[[Any], Any]:
    """``@field_validator("name")`` above ``@classmethod``; the function receives ``(cls, value)``."""
    def deco(fn: Any) -> Any:
        target = fn.__func__ if isinstance(fn, classmethod) else fn
        setattr(target, "__modelkit_fields__", fields)
        return fn
    return deco


def validator(*fields: str) -> Callable[[Any], Any]:
    """1.x spelling of :func:`field_validator` (deprecated)."""
    _deprecated("@validator is deprecated; use @field_validator with @classmethod")
    return field_validator(*fields)


def _coerce(tp: Any, v: Any, cfg: ConfigDict) -> Any:
    if tp is Any:
        return v
    origin = typing.get_origin(tp)
    args = typing.get_args(tp)
    if origin in (typing.Union, types.UnionType):
        if v is None and type(None) in args:
            return None
        last: Exception = TypeError("value is not allowed")
        for a in args:
            if a is type(None):
                continue
            try:
                return _coerce(a, v, cfg)
            except (TypeError, ValueError) as exc:
                last = exc
        raise last
    if origin is list:
        if not isinstance(v, (list, tuple)):
            raise TypeError("value is not a valid list")
        return [_coerce(args[0], x, cfg) for x in v]
    if origin is Literal:
        if v in args:
            return v
        raise ValueError(f"unexpected value; permitted: {', '.join(map(repr, args))}")
    if isinstance(tp, type) and issubclass(tp, BaseModel):
        return v if isinstance(v, tp) else tp.model_validate(v)
    if tp is bool:
        if isinstance(v, bool):
            return v
        if isinstance(v, str) and v.lower() in ("1", "true", "yes", "on", "0", "false", "no", "off"):
            return v.lower() in ("1", "true", "yes", "on")
        raise TypeError("value could not be parsed to a boolean")
    if tp is int:
        if isinstance(v, bool):
            raise TypeError("value is not a valid integer")
        if isinstance(v, int):
            return v
        if isinstance(v, str) and v.strip().lstrip("-").isdigit():
            return int(v)
        raise TypeError("value is not a valid integer")
    if tp is str:
        if not isinstance(v, str):
            raise TypeError("str type expected")
        return v.strip() if cfg.get("str_strip_whitespace") else v
    if tp is Decimal:
        if isinstance(v, bool) or not isinstance(v, (int, float, str, Decimal)):
            raise TypeError("value is not a valid decimal")
        try:
            d = Decimal(str(v)) if isinstance(v, float) else Decimal(v)
        except InvalidOperation as exc:
            raise ValueError("value is not a valid decimal") from exc
        if not d.is_finite():
            raise ValueError("value is not a valid decimal")
        return d
    return v


class BaseModel:
    model_config: ClassVar[ConfigDict] = ConfigDict()
    model_fields: ClassVar[builtins.dict[str, tuple[Any, Any]]] = {}
    __modelkit_validators__: ClassVar[builtins.dict[str, builtins.list[Callable[..., Any]]]] = {}

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        legacy = cls.__dict__.get("Config")
        if legacy is not None:
            _deprecated(f"{cls.__name__}: class-based `Config` is deprecated; use model_config = ConfigDict(...)")
            cfg: builtins.dict[str, Any] = builtins.dict(getattr(cls, "model_config", {}))
            for k, v in vars(legacy).items():
                if not k.startswith("_"):
                    cfg[_V1_CONFIG.get(k, k)] = v
            cls.model_config = typing.cast(ConfigDict, cfg)
        fields: builtins.dict[str, tuple[Any, Any]] = {}
        for name, tp in typing.get_type_hints(cls).items():
            if name.startswith(("_", "model_")) or typing.get_origin(tp) is ClassVar:
                continue
            fields[name] = (tp, getattr(cls, name, _MISSING))
        cls.model_fields = fields
        found: builtins.dict[str, builtins.list[Callable[..., Any]]] = {
            k: builtins.list(v) for k, v in getattr(cls, "__modelkit_validators__", {}).items()}
        for attr in cls.__dict__.values():
            fn = attr.__func__ if isinstance(attr, classmethod) else attr
            for f in getattr(fn, "__modelkit_fields__", ()):
                found.setdefault(f, []).append(fn)
        cls.__modelkit_validators__ = found

    def __init__(self, **data: Any) -> None:
        cfg = self.model_config
        errors: builtins.list[builtins.dict[str, str]] = []
        if cfg.get("extra") == "forbid":
            errors += [{"loc": k, "msg": "extra fields not permitted"} for k in data if k not in self.model_fields]
        for name, (tp, default) in self.model_fields.items():
            if name in data:
                raw = data[name]
            elif default is not _MISSING:
                raw = builtins.list(default) if isinstance(default, builtins.list) else default
            else:
                errors.append({"loc": name, "msg": "field required"})
                continue
            try:
                value = _coerce(tp, raw, cfg)
                for fn in self.__modelkit_validators__.get(name, []):
                    value = fn(type(self), value)
            except (TypeError, ValueError) as exc:
                errors.append({"loc": name, "msg": str(exc)})
                continue
            object.__setattr__(self, name, value)
        if errors:
            raise ValidationError(errors)

    @classmethod
    def model_validate(cls, obj: Any) -> Self:
        if isinstance(obj, cls):
            return obj
        if isinstance(obj, Mapping):
            return cls(**{str(k): v for k, v in obj.items()})
        if cls.model_config.get("from_attributes"):
            return cls(**{n: getattr(obj, n) for n in cls.model_fields if hasattr(obj, n)})
        raise ValidationError([{"loc": "__root__", "msg": f"expected a mapping, got {type(obj).__name__}"}])

    def model_dump(self, *, exclude_none: bool = False) -> builtins.dict[str, Any]:
        out: builtins.dict[str, Any] = {}
        for name in self.model_fields:
            v = getattr(self, name)
            if isinstance(v, BaseModel):
                v = v.model_dump(exclude_none=exclude_none)
            elif isinstance(v, builtins.list):
                v = [x.model_dump(exclude_none=exclude_none) if isinstance(x, BaseModel) else x for x in v]
            if exclude_none and v is None:
                continue
            out[name] = v
        return out

    def __eq__(self, other: object) -> bool:
        return isinstance(other, BaseModel) and type(other) is type(self) and self.model_dump() == other.model_dump()

    def __repr__(self) -> str:
        return f"{type(self).__name__}({', '.join(f'{k}={v!r}' for k, v in self.model_dump().items())})"

    # ------------------------------------------------------------------ 1.x compatibility shim (deprecated)
    def dict(self, *, exclude_none: bool = False) -> builtins.dict[str, Any]:
        _deprecated("Model.dict() is deprecated; use Model.model_dump()")
        return self.model_dump(exclude_none=exclude_none)

    @classmethod
    def parse_obj(cls, obj: Any) -> Self:
        _deprecated("Model.parse_obj() is deprecated; use Model.model_validate()")
        return cls.model_validate(obj)

    @classmethod
    def from_orm(cls, obj: Any) -> Self:
        _deprecated("Model.from_orm() is deprecated; use Model.model_validate() with from_attributes=True")
        if not cls.model_config.get("from_attributes"):
            raise TypeError(f"{cls.__name__}: from_orm() requires orm_mode / from_attributes")
        return cls.model_validate(obj)


def __getattr__(name: str) -> Any:
    if name == "BaseSettings":
        _deprecated("modelkit.BaseSettings moved to modelkit.settings.BaseSettings")
        from .settings import BaseSettings
        return BaseSettings
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
