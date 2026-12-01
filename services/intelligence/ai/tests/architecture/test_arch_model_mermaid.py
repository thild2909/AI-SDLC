"""Diagram model validation + Mermaid rendering (escaping of untrusted text)."""
from __future__ import annotations

import pytest
from pydantic import ValidationError

from msn_ai.architecture import mermaid
from msn_ai.architecture.model import Diagram, DiagramModel, Edge, Node, slug


def _m(nodes: list[dict], edges: list[dict] | None = None) -> DiagramModel:
    return DiagramModel.model_validate({"nodes": nodes, "edges": edges or []})


def test_wire_shape_uses_from_alias_and_drops_none() -> None:
    m = _m([{"id": "a", "label": "A", "type": "system"}, {"id": "b", "label": "B", "type": "database"}],
           [{"id": "e1", "from": "a", "to": "b", "label": "reads"}])
    w = m.to_wire()
    assert w == {"nodes": [{"id": "a", "label": "A", "type": "system", "attributes": {}, "tags": []},
                           {"id": "b", "label": "B", "type": "database", "attributes": {}, "tags": []}],
                 "edges": [{"id": "e1", "from": "a", "to": "b", "label": "reads", "attributes": {}}],
                 "attributes": {}}
    assert DiagramModel.model_validate(w) == m


@pytest.mark.parametrize("bad", [
    {"nodes": [{"id": "a", "label": "A", "type": "x"}, {"id": "a", "label": "B", "type": "x"}]},
    {"nodes": [{"id": "a", "label": "A", "type": "x"}], "edges": [{"id": "e", "from": "a", "to": "zz"}]},
    {"nodes": [{"id": "a", "label": "A", "type": "x"}], "edges": [{"id": "e", "from": "a", "to": "a"},
                                                                    {"id": "e", "from": "a", "to": "a"}]},
    {"nodes": [{"id": "a b", "label": "A", "type": "x"}]},
    {"nodes": [{"id": "a", "label": "x" * 301, "type": "x"}]},
    {"nodes": [{"id": "a", "label": "A", "type": "x", "description": "d" * 4001}]},
    {"nodes": [{"id": "a", "label": "A", "type": "x", "unexpected": 1}]},
])
def test_invalid_models_are_rejected(bad: dict) -> None:
    with pytest.raises(ValidationError):
        DiagramModel.model_validate(bad)


def test_size_bounds() -> None:
    with pytest.raises(ValidationError):
        DiagramModel(nodes=[Node(id=f"n{i}", label="x", type="x") for i in range(2001)])


def test_unknown_types_are_reported_not_rejected() -> None:
    m = _m([{"id": "a", "label": "A", "type": "spaceship"}])
    assert m.unknown_types("c4_context") == ["node:spaceship"]
    assert slug("Payment Service!") == "payment-service" and slug("  ", "p:") == "p:x"


EVIL = '"]) ; click n0 call evil() %%{init: {"theme":"dark"}}%%\nclick n1 href "javascript:alert(1)"'


@pytest.mark.parametrize("kind", ["c4_context", "c4_container", "c4_component", "dataflow", "deployment", "sequence",
                                  "erd", "api"])
def test_untrusted_text_never_escapes_its_label(kind: str) -> None:
    m = _m([{"id": "a", "label": EVIL, "type": "table" if kind == "erd" else "service" if kind == "api" else "person",
             "technology": EVIL, "group": EVIL,
             "attributes": {"columns": [{"name": EVIL, "type": EVIL, "pk": True}],
                            "rpcs": [{"name": EVIL, "request": EVIL, "response": "R"}]}},
            {"id": "b", "label": "B", "type": "system"}],
           [{"id": "e", "from": "a", "to": "b", "label": EVIL, "type": "sync", "order": 1}])
    out = mermaid.render(kind, m)
    for line in out.splitlines():
        stripped = line.strip()
        assert not stripped.startswith(("click", "%%", "style", "linkStyle", "callback")), line
        assert not any(tok.startswith(("click", "call")) for tok in stripped.split()[:1]), line
    assert '"])' not in out  # a quote can never terminate a label early
    assert "%%" not in out
    assert "\nclick" not in out
    assert len(out.splitlines()) == len(mermaid.render(kind, _m(
        [{"id": "a", "label": "x", "type": m.nodes[0].type, "technology": "t", "group": "g",
          "attributes": m.nodes[0].attributes}, {"id": "b", "label": "B", "type": "system"}],
        [{"id": "e", "from": "a", "to": "b", "label": "l", "type": "sync", "order": 1}])).splitlines())


def test_flowchart_shapes_groups_and_generated_ids() -> None:
    m = _m([{"id": "ctr:platform", "label": "platform", "type": "container", "technology": "TypeScript", "group": "cp"},
            {"id": "ds:postgres", "label": "PostgreSQL", "type": "database"},
            {"id": "x", "label": "GitHub", "type": "external_system"}],
           [{"id": "u", "from": "ctr:platform", "to": "ds:postgres", "label": "SQL"}])
    out = mermaid.render("c4_container", m)
    assert out.startswith("flowchart LR\n")
    assert 'subgraph g0["cp"]' in out and 'n0["platform<br/>[TypeScript]"]' in out
    assert 'n1[("PostgreSQL")]' in out and ":::external" in out
    assert 'n0 -->|"SQL"| n1' in out
    assert "ctr:platform" not in out  # model ids never reach the Mermaid source
    assert mermaid.render("c4_container", m) == out  # deterministic


def test_sequence_ordering_and_arrows() -> None:
    m = _m([{"id": "u", "label": "User", "type": "person"}, {"id": "s", "label": "API", "type": "participant"}],
           [{"id": "2", "from": "s", "to": "u", "label": "200 OK", "type": "reply", "order": 2},
            {"id": "1", "from": "u", "to": "s", "label": "POST /login", "type": "sync", "order": 1}])
    out = mermaid.render("sequence", m).splitlines()
    assert out[0] == "sequenceDiagram" and out[1] == "  actor n0 as User"
    assert out[3] == "  n0->>n1: POST /login" and out[4] == "  n1-->>n0: 200 OK"


def test_erd_and_api_render() -> None:
    erd = _m([{"id": "table:core.projects", "label": "core.projects", "type": "table", "attributes": {"columns": [
        {"name": "project_id", "type": "text", "pk": True}, {"name": "tags", "type": "text[]"},
        {"name": "tenant_id", "type": "text", "references": "core.tenants(tenant_id)"}]}},
        {"id": "table:core.tenants", "label": "core.tenants", "type": "table"}],
        [{"id": "fk", "from": "table:core.projects", "to": "table:core.tenants", "label": "tenant_id", "type": "fk"}])
    out = mermaid.render("erd", erd)
    assert "core__projects {" in out and "text project_id PK" in out and "text_array tags" in out
    assert "text tenant_id FK" in out and 'core__projects }o--|| core__tenants : "tenant_id"' in out
    api = _m([{"id": "svc:p.S", "label": "S", "type": "service", "attributes": {"rpcs": [
        {"name": "Get", "request": "GetReq", "response": "Thing", "serverStreaming": True}]}},
        {"id": "msg:p.GetReq", "label": "GetReq", "type": "message",
         "attributes": {"fields": [{"name": "ids", "type": "string", "number": 1, "label": "repeated"}]}}],
        [{"id": "r", "from": "svc:p.S", "to": "msg:p.GetReq", "type": "request", "label": "Get"}])
    out = mermaid.render("api", api)
    assert out.startswith("classDiagram") and "<<service>>" in out and "+Get(GetReq) stream Thing" in out
    assert "+List~string~ ids" in out and "n0 ..> n1 : Get" in out


def test_diagram_wire() -> None:
    d = Diagram(key="erd", kind="erd", title="t", model=_m([{"id": "a", "label": "A", "type": "table"}]))
    assert d.to_wire()["model"]["nodes"][0]["id"] == "a"
    with pytest.raises(ValidationError):
        Diagram(key="bad key", kind="erd", title="t", model=DiagramModel())
    with pytest.raises(ValidationError):
        Diagram(key="k", kind="uml", title="t", model=DiagramModel())  # type: ignore[arg-type]


def test_esc() -> None:
    assert mermaid.esc('a"b;c%d#e<f>g`h|i{j}k\nl') == "a#quot;b#59;c#37;d#35;e#lt;f#gt;g#96;h#124;i#123;j#125;k l"
    assert len(mermaid.esc("x" * 1000)) == 300
    assert isinstance(Edge(id="e", **{"from": "a"}, to="b"), Edge)
