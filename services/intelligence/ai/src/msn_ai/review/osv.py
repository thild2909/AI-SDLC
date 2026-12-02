"""OSV.dev advisory source for the `sca` check (online, cached, offline fallback).

For the dependencies a change declares or locks, `OsvSource.advisories_for(deps)` asks OSV
(`POST /v1/querybatch` → vulnerability ids, then `GET /v1/vulns/{id}` for each new id) and converts the records to the
same `Advisory` model the committed snapshot (`data/advisories/`) uses, so `run_sca` treats both alike.

Cache (`MSN_OSV_CACHE`, default `<tmp>/msn-osv-cache`): query results for `ttl_s` (default 24 h) and vulnerability
records indefinitely (OSV records are immutable per `modified`; a refreshed query re-fetches changed ids).
Offline: on any network error the stale cache is used and the outcome says so; the committed snapshot is always
merged in by the caller, so an outage never makes `sca` weaker than the offline baseline. `MSN_OSV=off` disables.
The transport is injectable — tests never touch the network.
"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .sca import AffectedRange, Advisory, Dependency

API = "https://api.osv.dev/v1"
#: (method, url, json body | None, timeout) → (status, json body)
Transport = Callable[[str, str, dict[str, Any] | None, float], tuple[int, Any]]
_ECOSYSTEM = {"npm": "npm", "pypi": "PyPI", "go": "Go", "cargo": "crates.io"}
_ECO_BACK = {v: k for k, v in _ECOSYSTEM.items()}
_SEV = {"CRITICAL": "critical", "HIGH": "high", "MODERATE": "medium", "MEDIUM": "medium", "LOW": "low"}


def _urllib(method: str, url: str, body: dict[str, Any] | None, timeout: float) -> tuple[int, Any]:
    import urllib.error
    import urllib.request

    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={"content-type": "application/json", "user-agent": "msn-review-sca"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https API endpoint
            return int(r.status), json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        return int(e.code), None


def to_advisory(rec: dict[str, Any], ecosystem: str, package: str) -> Advisory | None:
    """OSV record → Advisory for one (ecosystem, package); None when the record has no usable range for it."""
    ranges: list[AffectedRange] = []
    for aff in rec.get("affected") or []:
        pkg = aff.get("package") or {}
        if _ECO_BACK.get(str(pkg.get("ecosystem", "")).split(":", 1)[0]) != ecosystem:
            continue
        name = str(pkg.get("name", ""))
        if (name.lower() if ecosystem == "pypi" else name) != (package.lower() if ecosystem == "pypi" else package):
            continue
        for rg in aff.get("ranges") or []:
            if rg.get("type") not in ("SEMVER", "ECOSYSTEM"):
                continue
            intro: str | None = None
            for ev in rg.get("events") or []:
                if "introduced" in ev:
                    if intro is not None:  # open range followed by a new introduction: affected without bound
                        ranges.append(AffectedRange(introduced=intro))
                    intro = str(ev["introduced"])
                elif "fixed" in ev and intro is not None:
                    ranges.append(AffectedRange(introduced=intro, fixed=str(ev["fixed"])))
                    intro = None
                elif "last_affected" in ev and intro is not None:
                    ranges.append(AffectedRange(introduced=intro, last_affected=str(ev["last_affected"])))
                    intro = None
            if intro is not None:
                ranges.append(AffectedRange(introduced=intro))
    if not ranges:
        return None
    sev = _SEV.get(str((rec.get("database_specific") or {}).get("severity", "")).upper(), "medium")
    rid = str(rec.get("id", ""))
    published = str(rec.get("published") or rec.get("modified") or "1970-01-01")[:10]
    try:
        return Advisory(id=rid, ecosystem=ecosystem, package=package, ranges=ranges, severity=sev,  # type: ignore[arg-type]
                        summary=str(rec.get("summary") or rec.get("details") or rid)[:500] or rid,
                        aliases=[str(a) for a in rec.get("aliases") or []],
                        references=[str(r.get("url")) for r in rec.get("references") or [] if r.get("url")][:10],
                        published=published)
    except ValueError:
        return None  # id / date outside the Advisory schema


@dataclass
class OsvOutcome:
    advisories: list[Advisory] = field(default_factory=list)
    queried: int = 0
    online: bool = True
    stale: bool = False
    limitations: list[str] = field(default_factory=list)


@dataclass
class OsvSource:
    transport: Transport = _urllib
    cache_dir: Path = field(default_factory=lambda: Path(os.environ.get("MSN_OSV_CACHE", "")
                                                         or Path(tempfile.gettempdir()) / "msn-osv-cache"))
    ttl_s: float = 24 * 3600
    timeout_s: float = 10.0
    api: str = API
    clock: Callable[[], float] = time.time

    @classmethod
    def from_env(cls) -> OsvSource | None:
        if os.environ.get("MSN_OSV", "").strip().lower() in ("0", "off", "false", "no"):
            return None
        return cls(api=os.environ.get("MSN_OSV_API", "").strip() or API)

    def _path(self, *parts: str) -> Path:
        p = self.cache_dir.joinpath(*parts)
        p.parent.mkdir(parents=True, exist_ok=True)
        return p

    def _read(self, p: Path) -> Any:
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def advisories_for(self, deps: Iterable[Dependency]) -> OsvOutcome:
        out = OsvOutcome()
        uniq = sorted({(d.ecosystem, d.name, d.version) for d in deps if d.ecosystem in _ECOSYSTEM})
        if not uniq:
            return out
        out.queried = len(uniq)
        key = hashlib.sha256(json.dumps(uniq).encode()).hexdigest()[:32]
        qpath = self._path("queries", f"{key}.json")
        cached = self._read(qpath)
        ids: list[list[str]] | None = None
        if cached and self.clock() - float(cached.get("at", 0)) < self.ttl_s:
            ids = cached["ids"]
        else:
            body = {"queries": [{"package": {"ecosystem": _ECOSYSTEM[e], "name": n}, "version": v} for e, n, v in uniq]}
            try:
                code, data = self.transport("POST", f"{self.api}/querybatch", body, self.timeout_s)
                if code != 200 or not isinstance(data, dict):
                    raise OSError(f"HTTP {code}")
                ids = [[str(v.get("id")) for v in (r or {}).get("vulns") or []] for r in data.get("results") or []]
                if len(ids) != len(uniq):
                    raise OSError("querybatch returned a different number of results")
                qpath.write_text(json.dumps({"at": self.clock(), "ids": ids}), encoding="utf-8")
            except Exception as exc:  # noqa: BLE001 - offline: stale cache, then the committed snapshot alone
                out.online = False
                if cached:
                    ids, out.stale = cached["ids"], True
                    out.limitations.append(f"OSV unreachable ({str(exc)[:120]}); stale cached OSV results used")
                else:
                    out.limitations.append(f"OSV unreachable ({str(exc)[:120]}); offline advisory snapshot only")
                    return out
        assert ids is not None
        for (eco, name, _), vids in zip(uniq, ids, strict=True):
            for vid in vids:
                safe = "".join(c for c in vid if c.isalnum() or c in "-_.")
                if not safe:
                    continue
                vpath = self._path("vulns", f"{safe}.json")
                rec = self._read(vpath)
                if rec is None and out.online:
                    try:
                        code, rec = self.transport("GET", f"{self.api}/vulns/{safe}", None, self.timeout_s)
                        if code != 200 or not isinstance(rec, dict):
                            raise OSError(f"HTTP {code}")
                        vpath.write_text(json.dumps(rec), encoding="utf-8")
                    except Exception as exc:  # noqa: BLE001 - one missing record is a limitation, not a failure
                        out.limitations.append(f"OSV record {safe} unavailable ({str(exc)[:80]})")
                        continue
                if rec is None:
                    out.limitations.append(f"OSV record {safe} not cached (offline)")
                    continue
                adv = to_advisory(rec, eco, name)
                if adv is not None:
                    out.advisories.append(adv)
        return out


def merge_advisories(snapshot: Iterable[Advisory], online: Iterable[Advisory]) -> tuple[Advisory, ...]:
    """Snapshot ∪ OSV, deduplicated by (ecosystem, package, id or alias); the reviewed snapshot wins on conflicts."""
    out: list[Advisory] = list(snapshot)
    seen = {(a.ecosystem, a.package.lower(), i) for a in out for i in (a.id, *a.aliases)}
    for a in online:
        keys = {(a.ecosystem, a.package.lower(), i) for i in (a.id, *a.aliases)}
        if keys & seen:
            continue
        seen |= keys
        out.append(a)
    return tuple(out)


__all__ = ["API", "OsvOutcome", "OsvSource", "merge_advisories", "to_advisory"]
