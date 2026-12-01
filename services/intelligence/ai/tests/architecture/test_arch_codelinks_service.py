"""Component→code links (extractor, CODEOWNERS, KG index) and the repo generation service."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from msn_ai.architecture.codelinks import CodeOwners
from msn_ai.architecture.service import ArchitectService, ArchitectureError
from msn_ai.architecture.settings import ArchitectureSettings
from msn_ai.knowledge.graph import KnowledgeGraph
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.knowledge.rag.embedder import HashingEmbedder
from msn_ai.knowledge.rag.index import CodeSearchIndex
from msn_ai.knowledge.service import KnowledgeService


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


@pytest.fixture()
def mini_repo(tmp_path: Path) -> Path:
    _write(tmp_path, "api/proto/x/v1/x.proto", "syntax='proto3'; package x.v1; service Alpha { rpc A(Q) returns (Q); } "
           "message Q { string id = 1; }")
    _write(tmp_path, "db/postgres/migrations/0000_init.sql", "CREATE SCHEMA app; CREATE TABLE app.t (id int PRIMARY KEY);")
    _write(tmp_path, "db/postgres/migrations/0001_more.sql",
           "CREATE TABLE app.u (id int PRIMARY KEY, t_id int REFERENCES app.t);\nALTER TABLE app.t ADD COLUMN name text;")
    _write(tmp_path, "services/core/alpha/pyproject.toml", "dependencies = ['grpcio']")
    _write(tmp_path, "services/core/alpha/src/alpha/server.py",
           "class AlphaServicer:\n    def A(self, req, ctx):\n        return req\n\n"
           "def serve(s):\n    x_pb2_grpc.add_AlphaServicer_to_server(AlphaServicer(), s)\n")
    _write(tmp_path, "apps/web/package.json", json.dumps({"dependencies": {"next": "15"}}))
    _write(tmp_path, ".github/CODEOWNERS", "* @org/everyone\n/services/core/ @org/core\ndb/ @org/dba\n*.proto @org/api\n")
    return tmp_path


def test_codeowners_last_match_wins() -> None:
    co = CodeOwners("* @all\n/services/ @svc\nservices/core/alpha/ @alpha\n*.proto @api\ndocs/**/*.md @docs # c\n")
    assert co.owners("services/core/alpha") == ["@alpha"]
    assert co.owners("services/edge/gw/x.ts") == ["@svc"]
    assert co.owners("api/proto/x.proto") == ["@api"]
    assert co.owners("docs/a/b/c.md") == ["@docs"]
    assert co.owners("README.md") == ["@all"]
    assert CodeOwners(None).owners("x") == []


def test_generate_from_repo_links_without_kg(mini_repo: Path) -> None:
    svc = ArchitectService(settings=ArchitectureSettings(repos={"mini": str(mini_repo)}))
    d = svc.generate_from_repo(tenant_id="t1", repo="mini")
    assert [g.key for g in d.diagrams] == ["erd", "api-x.v1", "c4-container"]
    assert d.generator == "repo-extractors@1" and len(d.source_digest) == 64
    links = {lk.component_key: lk for lk in d.links}
    assert links["table:app.t"].paths == ["db/postgres/migrations/0000_init.sql", "db/postgres/migrations/0001_more.sql"]
    assert links["table:app.t"].owners == ["@org/dba"] and links["table:app.t"].source == "extractor"
    assert links["svc:x.v1.Alpha"].paths == ["api/proto/x/v1/x.proto"] and links["svc:x.v1.Alpha"].owners == ["@org/api"]
    assert links["ctr:alpha"].paths == ["services/core/alpha"] and links["ctr:alpha"].owners == ["@org/core"]
    assert links["ctr:web"].owners == ["@org/everyone"]
    assert any(w.startswith(("kg_unavailable", "kg_not_indexed")) for w in d.warnings) is False  # no KG given
    assert d.diagrams[0].sources == ["db/postgres/migrations/0000_init.sql", "db/postgres/migrations/0001_more.sql"]
    erd = d.diagrams[0].model
    assert {e.id for e in erd.edges} == {"fk:app.u(t_id)->app.t"}
    assert d.diagrams[0].mermaid.startswith("erDiagram")
    only = svc.generate_from_repo(tenant_id="t1", repo="mini", kinds=["erd"])
    assert [g.kind for g in only.diagrams] == ["erd"]
    # same inputs → same digest
    assert svc.generate_from_repo(tenant_id="t1", repo="mini").source_digest == d.source_digest


def test_kg_enrichment_and_degradation(mini_repo: Path) -> None:
    ks = KnowledgeService(KnowledgeGraph(InMemoryKgStore()), CodeSearchIndex(HashingEmbedder(64)))
    svc = ArchitectService(settings=ArchitectureSettings(repos={"mini": str(mini_repo)}), knowledge=ks)
    d = svc.generate_from_repo(tenant_id="t1", repo="mini")
    assert any(w.startswith("kg_not_indexed") for w in d.warnings)  # not indexed yet → warning, not error
    ks.index_repository("t1", "mini", str(mini_repo))
    d = svc.generate_from_repo(tenant_id="t1", repo="mini")
    kg = {lk.component_key: lk for lk in d.links if lk.source == "kg"}
    assert "services/core/alpha/src/alpha/server.py" in kg["ctr:alpha"].paths
    assert kg["svc:x.v1.Alpha"].paths == ["services/core/alpha/src/alpha/server.py"]
    assert not any(w.startswith("kg_") for w in d.warnings)
    # tenant isolation of the index: another tenant sees no KG links
    other = svc.generate_from_repo(tenant_id="t2", repo="mini")
    assert not [lk for lk in other.links if lk.source == "kg"]

    class Broken:
        def code_index(self, *_: object) -> None:
            raise RuntimeError("neo4j down")

    d = ArchitectService(settings=ArchitectureSettings(repos={"mini": str(mini_repo)}), knowledge=Broken()) \
        .generate_from_repo(tenant_id="t1", repo="mini")
    assert any("kg_unavailable: neo4j down" in w for w in d.warnings) and d.diagrams


def test_service_input_errors(mini_repo: Path) -> None:
    svc = ArchitectService(settings=ArchitectureSettings(repos={"mini": str(mini_repo)}))
    for kw, code in (({"tenant_id": "", "repo": "mini"}, "BAD_INPUT"), ({"tenant_id": "t", "repo": "nope"}, "NOT_FOUND"),
                     ({"tenant_id": "t", "repo": ""}, "BAD_INPUT"),
                     ({"tenant_id": "t", "repo": "mini", "kinds": ["sequence"]}, "BAD_INPUT")):
        with pytest.raises(ArchitectureError) as ei:
            svc.generate_from_repo(**kw)  # type: ignore[arg-type]
        assert ei.value.code == code
    with pytest.raises(ArchitectureError):
        svc.draft_from_spec(tenant_id="t", title="x", spec_text="  ")


def test_real_repo_generation_is_fast(repo_root: Path) -> None:
    import time

    t0 = time.monotonic()
    d = ArchitectService(settings=ArchitectureSettings(repos={"msn-aisdlc": str(repo_root)})) \
        .generate_from_repo(tenant_id="t", repo="msn-aisdlc", use_knowledge_graph=False)
    assert time.monotonic() - t0 < 20
    kinds = [g.kind for g in d.diagrams]
    assert kinds.count("erd") == 1 and kinds.count("c4_container") == 1 and kinds.count("api") >= 5
    assert d.warnings == [] and all(g.mermaid for g in d.diagrams)
    assert {"ctr:platform", "table:work.work_items", "svc:msn.ai.v1.ArchitectureService"} <= {lk.component_key for lk in d.links}
