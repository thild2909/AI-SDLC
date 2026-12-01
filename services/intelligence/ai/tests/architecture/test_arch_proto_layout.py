"""API (proto) and container (layout) extractors on the real repo + synthetic trees."""
from __future__ import annotations

import json
from pathlib import Path

from msn_ai.architecture.extractors.layout import extract_containers
from msn_ai.architecture.extractors.proto import ProtoSet, load_protos, package_model, parse_proto
from msn_ai.architecture.extractors.reader import RepoReader


def test_real_protos(repo: RepoReader) -> None:
    ps = load_protos(repo)
    assert {"msn.ai.v1", "msn.platform.v1", "msn.common.v1", "msn.harness.v1"} <= set(ps.packages)
    ks = ps.services["msn.ai.v1.KnowledgeService"]
    assert [r.name for r in ks.rpcs][:4] == ["IndexRepository", "Impact", "Traceability", "SymbolExists"]
    arch = ps.services["msn.ai.v1.ArchitectureService"]
    assert [(r.name, r.request, r.response) for r in arch.rpcs] == [
        ("GenerateFromRepo", "GenerateFromRepoRequest", "ArchitectureDraft"),
        ("DraftFromSpec", "DraftFromSpecRequest", "ArchitectureDraft")]
    assert arch.file == "api/proto/msn/ai/v1/architecture.proto"
    assert {"msn.platform.v1.PolicyService", "msn.platform.v1.InboxService"} <= set(ps.services)
    m = package_model(ps, "msn.ai.v1")
    ids = {n.id for n in m.nodes}
    assert "svc:msn.ai.v1.ArchitectureService" in ids and "msg:msn.ai.v1.ArchitectureDraft" in ids
    assert "msg:msn.common.v1.TenantScope" in ids  # cross-package reference
    ext = next(n for n in m.nodes if n.id == "msg:msn.common.v1.TenantScope")
    assert "external" in ext.tags and ext.type == "message"
    e_ids = {e.id for e in m.edges}
    assert "request:msn.ai.v1.ArchitectureService.GenerateFromRepo->msn.ai.v1.GenerateFromRepoRequest" in e_ids
    assert "field:msn.ai.v1.ArchitectureDraft.diagrams->msn.ai.v1.ArchitectureDiagram" in e_ids
    svc = next(n for n in m.nodes if n.id == "svc:msn.ai.v1.ArchitectureService")
    assert svc.attributes["rpcs"][0] == {"name": "GenerateFromRepo", "request": "GenerateFromRepoRequest",
                                         "response": "ArchitectureDraft", "clientStreaming": False,
                                         "serverStreaming": False}
    common = package_model(ps, "msn.common.v1")  # message-only package still renders its messages
    assert any(n.id == "msg:msn.common.v1.TenantScope" for n in common.nodes)


SYN = """
syntax = "proto3";
package acme.v1;
import "google/protobuf/struct.proto"; // comment
/* service Hidden { rpc X(A) returns (B); } */
service Shop {
  rpc Watch(stream WatchReq) returns (stream Event) {}
  rpc Get(GetReq) returns (Order);
  option deprecated = true;
}
message GetReq { string id = 1 [json_name = "ID"]; }
message Order {
  message Line { string sku = 1; int32 qty = 2; }
  enum State { STATE_UNSPECIFIED = 0; STATE_OPEN = 1; }
  repeated Line lines = 1;
  State state = 2;
  map<string, Line> by_sku = 3;
  optional string note = 4;
  oneof pay { string card = 5; Order.Line voucher = 6; }
  reserved 9;
  google.protobuf.Struct meta = 7;
}
message WatchReq {}
message Event { Order order = 1; }
"""


def test_synthetic_proto() -> None:
    f = parse_proto("p/acme.proto", SYN)
    assert f.package == "acme.v1" and f.imports == ["google/protobuf/struct.proto"]
    assert [s.name for s in f.services] == ["Shop"]
    w = f.services[0].rpcs[0]
    assert (w.name, w.client_streaming, w.server_streaming) == ("Watch", True, True)
    order = next(m for m in f.messages if m.name == "Order")
    fields = {x.name: (x.type, x.label) for x in order.fields}
    assert fields == {"lines": ("Line", "repeated"), "state": ("State", ""), "by_sku": ("Line", "map"),
                      "note": ("string", "optional"), "card": ("string", "oneof:pay"),
                      "voucher": ("Order.Line", "oneof:pay"), "meta": ("google.protobuf.Struct", "")}
    assert {m.name for m in f.messages} == {"GetReq", "Order", "Order.Line", "WatchReq", "Event"}
    assert [e.name for e in f.enums] == ["Order.State"] and f.enums[0].values == [("STATE_UNSPECIFIED", 0), ("STATE_OPEN", 1)]
    ps = ProtoSet([f])
    assert ps.resolve("Line", "acme.v1", "Order") == "acme.v1.Order.Line"
    m = package_model(ps, "acme.v1")
    ids = {n.id for n in m.nodes}
    assert ids == {"svc:acme.v1.Shop", "msg:acme.v1.GetReq", "msg:acme.v1.Order", "msg:acme.v1.Order.Line",
                   "enum:acme.v1.Order.State", "msg:acme.v1.WatchReq", "msg:acme.v1.Event"}
    assert "field:acme.v1.Order.state->acme.v1.Order.State" in {e.id for e in m.edges}


def test_real_container_view(repo: RepoReader) -> None:
    model, containers = extract_containers(repo, load_protos(repo))
    names = {c.name for c in containers}
    assert {"platform", "ai", "console", "guard", "orchestrator", "harness-runner", "tool-gateway"} <= names
    edges = {e.id: e for e in model.edges}
    assert "OrchestratorService" in edges["grpc:platform->orchestrator"].label
    assert "GuardService" in edges["grpc:platform->guard"].label
    assert "HarnessService" in edges["grpc:ai->harness-runner"].label
    assert "PolicyService" in edges["grpc:harness-runner->platform"].label
    assert edges["http:console->platform"].label == "tRPC/HTTP"
    assert "http:ai->model-gateway" in edges and "uses:platform->ds:postgres" in edges
    assert "uses:orchestrator->ds:temporal" in edges and "uses:ai->ds:postgres" in edges
    plat = next(n for n in model.nodes if n.id == "ctr:platform")
    assert plat.group == "control-plane" and "TypeScript" in (plat.technology or "")
    assert plat.attributes["path"] == "services/control-plane/platform"
    assert "msn.platform.v1.PolicyService" in plat.attributes["provides"]
    # fakes / tests never count as providers
    orch = next(c for c in containers if c.name == "orchestrator")
    assert orch.provides == {"msn.orchestrator.v1.OrchestratorService"}


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_synthetic_container_view(tmp_path: Path) -> None:
    _write(tmp_path, "api/proto/x/v1/x.proto", "syntax='proto3'; package x.v1; service Alpha { rpc A(Q) returns (Q); } "
           "service Beta { rpc B(Q) returns (Q); } message Q {}")
    _write(tmp_path, "services/core/alpha/go.mod", "module a\nrequire go.temporal.io/sdk v1\n")
    _write(tmp_path, "services/core/alpha/main.go", "pb.RegisterAlphaServer(s, x)\nc := pb.NewBetaClient(conn)")
    _write(tmp_path, "services/core/alpha/x_test.go", "pb.NewGammaClient(conn); pb.RegisterBetaServer(s, x)")
    _write(tmp_path, "services/core/beta/pyproject.toml", "dependencies = ['psycopg[binary]>=3', 'neo4j>=5']")
    _write(tmp_path, "services/core/beta/src/srv.py", "x_pb2_grpc.add_BetaServicer_to_server(S(), server)\nx_pb2_grpc.AlphaStub(ch)")
    _write(tmp_path, "services/core/beta/tests/test_x.py", "x_pb2_grpc.add_AlphaServicer_to_server(S(), server)")
    _write(tmp_path, "services/edge/gw/package.json", json.dumps({"dependencies": {"@grpc/grpc-js": "1", "ioredis": "5"}}))
    _write(tmp_path, "services/edge/gw/src/c.ts", "serviceCtor(p, 'x.v1.Alpha'); serviceCtor(p, 'msn.x.v1.Beta')")
    _write(tmp_path, "apps/web/package.json", json.dumps({"dependencies": {"next": "15"}}))
    _write(tmp_path, "services/core/alpha/node_modules/z/index.ts", "'msn.x.v1.Alpha' addService")
    r = RepoReader(tmp_path)
    model, cs = extract_containers(r, load_protos(r))
    by = {c.name: c for c in cs}
    assert by["alpha"].provides == {"x.v1.Alpha"} and by["alpha"].consumes == {"x.v1.Beta"}
    assert by["beta"].provides == {"x.v1.Beta"} and by["beta"].consumes == {"x.v1.Alpha"}
    assert by["gw"].consumes == {"x.v1.Alpha"}  # quoted full name; 'msn.x.v1.Beta' is not a known service
    assert by["web"].plane == "apps"
    ids = {e.id for e in model.edges}
    assert {"grpc:alpha->beta", "grpc:beta->alpha", "uses:alpha->ds:temporal", "uses:beta->ds:postgres",
            "uses:beta->ds:neo4j", "uses:gw->ds:redis"} <= ids
    assert "grpc:gw->alpha" in ids and "grpc:gw->beta" not in ids
