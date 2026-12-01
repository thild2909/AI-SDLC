"""Derived architecture views computed BY CODE from structured models (Diagram Design: diagrams come from data, never
from free LLM text; every verifier message is measured and actionable).

- `plan_view(plan)`            task dependency DAG of a sealed WorkPlan (roles, side-effect class, ACs, parallel lanes)
- `state_view(kind)`           lifecycle state machine of a Knowledge Graph node kind (`KIND_STATES`, closed vocabulary)
- `threat_model(model)`        STRIDE threat list from a c4/dataflow model: trust boundaries = node `group`; every edge
                               that crosses a boundary or touches a datastore gets the applicable STRIDE categories, with
                               the control that mitigates each one; rendered with boundary subgraphs
- `drift(declared, actual)`    declared diagram vs a freshly extracted model: missing / undeclared nodes and edges, with
                               a drift ratio and one concrete fix per finding (docs ↔ code drift gate)

All model text is untrusted: rendering reuses `mermaid.esc` and generated ids only.
"""
from __future__ import annotations

from collections.abc import Iterable
from typing import Literal

from pydantic import BaseModel, Field

from msn_ai.knowledge.vocabulary import KIND_STATES, NodeKind
from msn_ai.product.models import WorkPlan

from .mermaid import esc
from .model import DiagramModel, Node

# ====================================================================== task DAG
_ROLE_SHAPE = {"verifier": ('{{"', '"}}'), "architect": ('[/"', '"/]'), "qa": ('(["', '"])')}


def plan_view(plan: WorkPlan) -> str:
    """Mermaid flowchart of the plan DAG; tasks at the same depth share a lane (they can run in parallel)."""
    order = plan.topological_order()
    depth: dict[str, int] = {}
    for tid in order:
        t = plan.task(tid)
        depth[tid] = 1 + max((depth[d] for d in t.depends_on), default=-1)
    ids = {tid: f"t{i}" for i, tid in enumerate(order)}
    out = ["flowchart LR"]
    for lane in sorted(set(depth.values())):
        out.append(f'  subgraph L{lane}["lane {lane + 1}"]')
        for tid in (x for x in order if depth[x] == lane):
            t = plan.task(tid)
            o, c = _ROLE_SHAPE.get(t.role.value, ('["', '"]'))
            acs = f"<br/>{esc(', '.join(t.acceptance_refs), 80)}" if t.acceptance_refs else ""
            out.append(f"    {ids[tid]}{o}{esc(tid, 60)}<br/>{esc(t.role.value, 20)} · {t.side_effect_class.value}{acs}{c}")
        out.append("  end")
    for tid in order:
        for d in plan.task(tid).depends_on:
            out.append(f"  {ids[d]} --> {ids[tid]}")
    return "\n".join(out)


# ====================================================================== KG lifecycle states
def state_view(kind: NodeKind | str) -> str:
    """Mermaid stateDiagram of a KG node kind's lifecycle (closed state machine enforced by the KG)."""
    k = NodeKind(kind)
    sm = KIND_STATES.get(k)
    if not sm:
        raise ValueError(f"{k.value} nodes are stateless")
    sid = {s: f"s{i}" for i, s in enumerate(sm)}
    out = ["stateDiagram-v2", *(f'  state "{esc(s, 40)}" as {sid[s]}' for s in sm), f"  [*] --> {sid[next(iter(sm))]}"]
    for s, nxt in sm.items():
        out.extend(f"  {sid[s]} --> {sid[n]}" for n in nxt)
        if not nxt:
            out.append(f"  {sid[s]} --> [*]")
    return "\n".join(out)


# ====================================================================== STRIDE threat model
Stride = Literal["spoofing", "tampering", "repudiation", "information_disclosure", "denial_of_service",
                 "elevation_of_privilege"]
_CONTROLS: dict[Stride, str] = {
    "spoofing": "authenticate the caller (mTLS / OIDC token) at the receiving side",
    "tampering": "integrity in transit (TLS) and input validation at the boundary",
    "repudiation": "append-only audit log of the action with actor and correlation id",
    "information_disclosure": "encrypt in transit/at rest, least-privilege reads, redact secrets/PII",
    "denial_of_service": "rate limiting, quotas and timeouts on the receiving side",
    "elevation_of_privilege": "authorise every request (RBAC/policy) — never trust the caller's claimed role",
}
_DATASTORE = frozenset({"database", "datastore", "queue", "table"})
_EXTERNAL = frozenset({"person", "external_system", "external"})


class Threat(BaseModel):
    id: str
    category: Stride
    edge_id: str
    source: str
    target: str
    reason: str
    control: str
    severity: Literal["low", "medium", "high"]


class ThreatModel(BaseModel):
    boundaries: list[str]
    threats: list[Threat]
    uncovered_edges: list[str] = Field(default_factory=list)  # edges without a boundary assignment on either side
    mermaid: str


def _boundary(n: Node) -> str:
    if n.group:
        return n.group
    return "external" if n.type in _EXTERNAL else ""


def threat_model(model: DiagramModel) -> ThreatModel:
    """STRIDE per element-interaction (Microsoft STRIDE-per-interaction, applied by rule):
    crossing a trust boundary ⇒ S, T, R, I, D, E on the receiver; external origin raises severity;
    writes to a datastore ⇒ T, I, R; reads from a datastore ⇒ I. Nodes without a group (boundary) are reported so the
    model can be completed instead of silently passing."""
    by = {n.id: n for n in model.nodes}
    threats: list[Threat] = []
    uncovered: list[str] = []
    for e in model.edges:
        a, b = by[e.from_], by[e.to]
        ba, bb = _boundary(a), _boundary(b)
        cats: list[tuple[Stride, str]] = []
        if not ba or not bb:
            uncovered.append(e.id)
        if ba and bb and ba != bb:
            why = f"crosses trust boundary {ba} → {bb}"
            cats += [(c, why) for c in ("spoofing", "tampering", "repudiation", "information_disclosure",
                                        "denial_of_service", "elevation_of_privilege")]
        verb = (e.type or e.label or "").lower()
        if b.type in _DATASTORE and ("write" in verb or verb in ("uses", "", "flow")):
            cats += [("tampering", f"writes to datastore {b.label}"), ("information_disclosure", f"data at rest in {b.label}"),
                     ("repudiation", f"changes to {b.label} must be attributable")]
        if a.type in _DATASTORE or "read" in verb:
            cats.append(("information_disclosure", f"reads data from {a.label if a.type in _DATASTORE else b.label}"))
        seen: set[Stride] = set()
        for cat, why in cats:
            if cat in seen:
                continue
            seen.add(cat)
            high = a.type in _EXTERNAL or ba == "external"
            sev: Literal["low", "medium", "high"] = "high" if high and cat in (
                "spoofing", "elevation_of_privilege", "tampering") else "medium" if ba != bb else "low"
            threats.append(Threat(id=f"TM-{len(threats) + 1}", category=cat, edge_id=e.id, source=a.label, target=b.label,
                                  reason=why, control=_CONTROLS[cat], severity=sev))
    boundaries = sorted({_boundary(n) for n in model.nodes if _boundary(n)})
    return ThreatModel(boundaries=boundaries, threats=threats, uncovered_edges=uncovered,
                       mermaid=_threat_mermaid(model, threats, boundaries))


def _threat_mermaid(model: DiagramModel, threats: list[Threat], boundaries: list[str]) -> str:
    ids = {n.id: f"n{i}" for i, n in enumerate(model.nodes)}
    out = ["flowchart LR"]
    for bi, b in enumerate(boundaries):
        out.append(f'  subgraph B{bi}["trust boundary: {esc(b, 60)}"]')
        out.extend(f'    {ids[n.id]}["{esc(n.label)}"]' for n in model.nodes if _boundary(n) == b)
        out.append("  end")
    out.extend(f'  {ids[n.id]}["{esc(n.label)}"]' for n in model.nodes if not _boundary(n))
    per_edge: dict[str, list[str]] = {}
    for t in threats:
        per_edge.setdefault(t.edge_id, []).append(t.category[0].upper())
    for e in model.edges:
        tag = "".join(dict.fromkeys(per_edge.get(e.id, [])))
        lbl = esc(f"{e.label or e.type or ''} {('⚠ ' + tag) if tag else ''}".strip(), 80)
        out.append(f'  {ids[e.from_]} -->|"{lbl}"| {ids[e.to]}' if lbl else f"  {ids[e.from_]} --> {ids[e.to]}")
    return "\n".join(out)


# ====================================================================== drift (declared ↔ extracted)
class DriftFinding(BaseModel):
    kind: Literal["missing_node", "undeclared_node", "missing_edge", "undeclared_edge"]
    ref: str
    message: str  # measured + actionable (what differs and what to change)


class DriftReport(BaseModel):
    findings: list[DriftFinding]
    declared_nodes: int
    actual_nodes: int
    drift_ratio: float  # (|missing| + |undeclared|) / |declared ∪ actual| over nodes and edges
    in_sync: bool


def _norm(s: str) -> str:
    return "".join(ch for ch in s.lower() if ch.isalnum())


def _edge_keys(m: DiagramModel, names: dict[str, str]) -> set[tuple[str, str]]:
    return {(names[e.from_], names[e.to]) for e in m.edges}


def drift(declared: DiagramModel, actual: DiagramModel, tolerance: float = 0.0) -> DriftReport:
    """Compare by normalised node label (ids differ between hand-drawn and extracted models)."""
    dn = {n.id: _norm(n.label) for n in declared.nodes}
    an = {n.id: _norm(n.label) for n in actual.nodes}
    dlabel = {_norm(n.label): n.label for n in declared.nodes}
    alabel = {_norm(n.label): n.label for n in actual.nodes}
    findings: list[DriftFinding] = []
    for k in sorted(set(alabel) - set(dlabel)):
        findings.append(DriftFinding(kind="undeclared_node", ref=alabel[k],
                                     message=f"'{alabel[k]}' exists in the code but not in the diagram: add it (or "
                                             "exclude it explicitly in the diagram attributes)"))
    for k in sorted(set(dlabel) - set(alabel)):
        findings.append(DriftFinding(kind="missing_node", ref=dlabel[k],
                                     message=f"'{dlabel[k]}' is in the diagram but was not found in the code: remove "
                                             "it or rename it to the extracted name"))
    de, ae = _edge_keys(declared, dn), _edge_keys(actual, an)
    for a, b in sorted(ae - de):
        if a in dlabel and b in dlabel:
            findings.append(DriftFinding(kind="undeclared_edge", ref=f"{alabel[a]}→{alabel[b]}",
                                         message=f"code has a dependency {alabel[a]} → {alabel[b]} the diagram does not "
                                                 "show: draw it"))
    for a, b in sorted(de - ae):
        if a in alabel and b in alabel:
            findings.append(DriftFinding(kind="missing_edge", ref=f"{dlabel[a]}→{dlabel[b]}",
                                         message=f"diagram shows {dlabel[a]} → {dlabel[b]} but the code has no such "
                                                 "dependency: remove the arrow or add the missing call"))
    universe = len(set(dlabel) | set(alabel)) + len(de | ae)
    ratio = round(len(findings) / universe, 4) if universe else 0.0
    return DriftReport(findings=findings, declared_nodes=len(declared.nodes), actual_nodes=len(actual.nodes),
                       drift_ratio=ratio, in_sync=ratio <= tolerance)


def summarize(findings: Iterable[DriftFinding]) -> dict[str, int]:
    out: dict[str, int] = {}
    for f in findings:
        out[f.kind] = out.get(f.kind, 0) + 1
    return out
