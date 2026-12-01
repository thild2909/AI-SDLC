"""Container (C4 level 2) extractor: services / apps layout + gRPC clients/servers found in source → `c4_container`.

Containers: `services/<plane>/<svc>` and `apps/<app>` directories with a manifest (package.json, go.mod, Cargo.toml,
pyproject.toml). For each container the source files (tests and build output excluded) are scanned for gRPC providers
and consumers of the proto services:
  Go      `Register<Svc>Server(` / `New<Svc>Client(`
  Python  `add_<Svc>Servicer_to_server` / `<Svc>Stub(`
  TS      a quoted full service name (`'msn.<pkg>.v1.<Svc>'`) in a file that calls `addService` (provider) or not (consumer)
  Rust    `<svc>_server::<Svc>Server` / `<svc>_client::<Svc>Client`
Edges go consumer → provider (one per pair, label `gRPC: <Svc>, …`). Extra edges: `@msn/platform` dependency → tRPC/HTTP,
`model_gateway_url` → HTTP (OpenAI-compatible), and datastores from dependencies.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

from ..model import DiagramModel, Edge, Node
from .proto import ProtoSet
from .reader import RepoReader

SOURCE_EXT = (".go", ".py", ".ts", ".tsx", ".rs", ".mts")
MANIFESTS = ("package.json", "go.mod", "Cargo.toml", "pyproject.toml")
_TEST_FILE = re.compile(r"(_test\.go|\.test\.tsx?|\.spec\.tsx?|\.int\.test\.ts|/test_[^/]*\.py|/conftest\.py)$"
                        r"|/(fakes?|mocks?|testutil|testing|testdata|fixtures)/")

_GO_SRV = re.compile(r"\bRegister([A-Z][A-Za-z0-9]*)Server\(")
_GO_CLI = re.compile(r"\bNew([A-Z][A-Za-z0-9]*)Client\(")
_PY_SRV = re.compile(r"\badd_([A-Z][A-Za-z0-9]*)Servicer_to_server\b")
_PY_CLI = re.compile(r"\b([A-Z][A-Za-z0-9]*)Stub\(")
_RS_SRV = re.compile(r"\b[a-z0-9_]+_server::([A-Z][A-Za-z0-9]*)Server\b|\b([A-Z][A-Za-z0-9]*)Server::new\(")
_RS_CLI = re.compile(r"\b[a-z0-9_]+_client::([A-Z][A-Za-z0-9]*)Client\b|\b([A-Z][A-Za-z0-9]*)Client::(?:new|connect)\(")

DATASTORES: dict[str, tuple[str, str, str]] = {  # id → (label, technology, type)
    "ds:postgres": ("PostgreSQL", "PostgreSQL 16 + pgvector", "database"),
    "ds:neo4j": ("Neo4j", "Neo4j 5 (knowledge graph)", "database"),
    "ds:redis": ("Redis", "Redis 7", "database"),
    "ds:nats": ("NATS JetStream", "NATS", "queue"),
    "ds:temporal": ("Temporal", "Temporal", "system"),
    "ds:s3": ("Object storage (S3)", "S3-compatible", "database"),
}
_DEP_MARKERS: dict[str, tuple[str, ...]] = {
    "ds:postgres": ('"pg"', "psycopg", "jackc/pgx", "lib/pq", "tokio-postgres", "sqlx", "asyncpg", "langgraph-checkpoint-postgres"),
    "ds:neo4j": ("neo4j",),
    "ds:redis": ("ioredis", '"redis"', "redis>=", "go-redis", "redis =", "redis-py"),
    "ds:nats": ('"nats"', "nats-py", "nats-io/nats.go", "async-nats"),
    "ds:temporal": ("go.temporal.io/sdk", "@temporalio/", "temporalio"),
    "ds:s3": ("@aws-sdk/client-s3", "minio", "boto3", "aws-sdk-go", "MSN_S3_ENDPOINT"),
}


@dataclass
class Container:
    name: str
    path: str
    plane: str
    languages: list[str] = field(default_factory=list)
    frameworks: list[str] = field(default_factory=list)
    provides: set[str] = field(default_factory=set)
    consumes: set[str] = field(default_factory=set)
    datastores: set[str] = field(default_factory=set)
    manifest_text: str = ""
    description: str | None = None
    files: int = 0
    model_gateway: bool = False
    depends_platform_pkg: bool = False


def _languages(reader: RepoReader, path: str) -> tuple[list[str], list[str], str, bool]:
    langs: list[str] = []
    fw: list[str] = []
    text = ""
    dep_platform = False
    pj = reader.try_read(f"{path}/package.json")
    if pj is not None:
        langs.append("TypeScript")
        text += pj
        try:
            d = json.loads(pj)
            deps = {**d.get("dependencies", {}), **d.get("devDependencies", {})}
        except ValueError:
            deps = {}
        dep_platform = "@msn/platform" in d.get("dependencies", {}) if deps else False
        for k, label in (("@nestjs/core", "NestJS"), ("next", "Next.js"), ("@trpc/server", "tRPC"), ("@grpc/grpc-js", "gRPC")):
            if k in deps:
                fw.append(label)
    gm = reader.try_read(f"{path}/go.mod")
    if gm is not None:
        langs.append("Go")
        text += gm
        if "go.temporal.io/sdk" in gm:
            fw.append("Temporal")
        if "google.golang.org/grpc" in gm:
            fw.append("gRPC")
    ct = reader.try_read(f"{path}/Cargo.toml")
    if ct is not None:
        langs.append("Rust")
        text += ct
        if "tonic" in ct:
            fw.append("tonic gRPC")
    pp = reader.try_read(f"{path}/pyproject.toml")
    if pp is not None:
        langs.append("Python")
        text += pp
        for k, label in (("fastapi", "FastAPI"), ("langgraph", "LangGraph"), ("grpcio", "gRPC"), ("litellm", "LiteLLM")):
            if k in pp.lower():
                fw.append(label)
    return langs, fw, text, dep_platform


def _readme_summary(reader: RepoReader, path: str) -> str | None:
    t = reader.try_read(f"{path}/README.md")
    if not t:
        return None
    for line in t.splitlines():
        s = line.strip()
        if s and not s.startswith(("#", "|", "```", "<", "-", "!")):
            return s[:300]
    return None


def discover_containers(reader: RepoReader) -> list[Container]:
    out: list[Container] = []
    for plane in reader.listdir("services"):
        if not reader.is_dir(f"services/{plane}"):
            continue
        for svc in reader.listdir(f"services/{plane}"):
            p = f"services/{plane}/{svc}"
            if reader.is_dir(p) and any(reader.exists(f"{p}/{m}") for m in MANIFESTS):
                out.append(Container(svc, p, plane))
    for app in reader.listdir("apps"):
        p = f"apps/{app}"
        if reader.is_dir(p) and any(reader.exists(f"{p}/{m}") for m in MANIFESTS):
            out.append(Container(app, p, "apps"))
    return out


def scan_container(reader: RepoReader, c: Container, short_names: dict[str, str]) -> None:
    c.languages, c.frameworks, c.manifest_text, c.depends_platform_pkg = _languages(reader, c.path)
    c.description = _readme_summary(reader, c.path)
    haystack = c.manifest_text
    for rel in reader.walk(c.path, skip_tests=True):
        if not rel.endswith(SOURCE_EXT) or _TEST_FILE.search("/" + rel):
            continue
        text = reader.try_read(rel)
        if text is None:
            continue
        c.files += 1
        if rel.endswith(".go"):
            c.provides |= {short_names[s] for s in _GO_SRV.findall(text) if s in short_names}
            c.consumes |= {short_names[s] for s in _GO_CLI.findall(text) if s in short_names}
        elif rel.endswith(".py"):
            c.provides |= {short_names[s] for s in _PY_SRV.findall(text) if s in short_names}
            c.consumes |= {short_names[s] for s in _PY_CLI.findall(text) if s in short_names}
            if "model_gateway_url" in text:
                c.model_gateway = True
        elif rel.endswith((".ts", ".tsx", ".mts")):
            full = {f for f in short_names.values() if f"'{f}'" in text or f'"{f}"' in text or f"`{f}`" in text}
            if full:
                (c.provides if "addService" in text else c.consumes).update(full)
        elif rel.endswith(".rs"):
            c.provides |= {short_names[a or b] for a, b in _RS_SRV.findall(text) if (a or b) in short_names}
            c.consumes |= {short_names[a or b] for a, b in _RS_CLI.findall(text) if (a or b) in short_names}
        if "MSN_S3_ENDPOINT" in text or "S3BlobStore" in text:
            haystack += "\nMSN_S3_ENDPOINT"
    c.consumes -= c.provides
    for ds, markers in _DEP_MARKERS.items():
        if any(m in haystack for m in markers):
            c.datastores.add(ds)


def extract_containers(reader: RepoReader, protos: ProtoSet) -> tuple[DiagramModel, list[Container]]:
    short = {k: v for k, v in protos.short_service_names().items() if k != "Health"}
    containers = discover_containers(reader)
    for c in containers:
        scan_container(reader, c, short)
    provider: dict[str, str] = {}
    for c in containers:
        for s in sorted(c.provides):
            provider.setdefault(s, c.name)
    nodes: list[Node] = []
    for c in containers:
        tech = " · ".join([*c.languages, *c.frameworks]) or None
        nodes.append(Node(id=f"ctr:{c.name}", label=c.name, type="container", technology=tech, group=c.plane,
                          description=c.description, attributes={
                              "path": c.path, "languages": c.languages, "frameworks": c.frameworks,
                              "provides": sorted(c.provides), "consumes": sorted(c.consumes), "sourceFiles": c.files}))
    used_ds = sorted({d for c in containers for d in c.datastores})
    for d in used_ds:
        label, tech, typ = DATASTORES[d]
        nodes.append(Node(id=d, label=label, type=typ, technology=tech, group="infrastructure"))
    edges: list[Edge] = []
    names = {c.name for c in containers}
    for c in containers:
        by_target: dict[str, list[str]] = {}
        for s in sorted(c.consumes):
            tgt = provider.get(s)
            if tgt and tgt != c.name:
                by_target.setdefault(tgt, []).append(s.rsplit(".", 1)[-1])
        for tgt, svcs in sorted(by_target.items()):
            edges.append(Edge(id=f"grpc:{c.name}->{tgt}", from_=f"ctr:{c.name}", to=f"ctr:{tgt}", type="grpc",
                              label=f"gRPC: {', '.join(svcs)}", attributes={"services": svcs}))
        if c.depends_platform_pkg and "platform" in names and c.name != "platform":
            edges.append(Edge(id=f"http:{c.name}->platform", from_=f"ctr:{c.name}", to="ctr:platform",
                              type="http", label="tRPC/HTTP"))
        if c.model_gateway and "model-gateway" in names and c.name != "model-gateway":
            edges.append(Edge(id=f"http:{c.name}->model-gateway", from_=f"ctr:{c.name}", to="ctr:model-gateway",
                              type="http", label="HTTP (OpenAI-compatible)"))
        for d in sorted(c.datastores):
            edges.append(Edge(id=f"uses:{c.name}->{d}", from_=f"ctr:{c.name}", to=d, type="uses",
                              label=DATASTORES[d][0]))
    return DiagramModel(nodes=nodes, edges=edges, attributes={"containers": len(containers)}), containers
