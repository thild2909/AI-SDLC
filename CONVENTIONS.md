# Build conventions — MSN AI SDLC v3 (polyglot)

Read `ARCHITECTURE.md` first (it has the repo layout). Business design: `docs/architecture/` (00 blueprint, 03 architecture,
06 harness, 07 memory, 08 data model); `docs/NN §x` citations in code refer to these files.
Reference implementation of the domain logic (all-TypeScript v2, tested, 1266 tests) was the sibling repo `../aeip`; it has been
**deleted and archived** as `archive/aeip-v2.bundle` (`git clone archive/aeip-v2.bundle /tmp/aeip-v2`). `ported from
aeip/packages/...` comments point into that bundle. Port logic (algorithms, invariants, test cases) — do not copy its YAML-defined behaviour.

## Hard rules
1. **Behaviour is code; prose is Markdown; data is JSON — never YAML.** Graphs = LangGraph + Pydantic; policies = typed
   functions/classes with tests; tool specs = typed registrations. Agent role/skill prose lives in `agents/roles/<role>.md` and
   `agents/skills/<skill>.md`, typed role metadata in `agents/roles/<role>.json` (schema `agents/schema/role.schema.json`).
   Structured data (bench tasks, SE-Memory scenarios, memory profiles) lives in `data/**.json` with JSON Schemas in
   `data/schema/` generated from the Pydantic models. Python keeps the Pydantic models and loads + validates the files.
   YAML only for tool configs that ecosystems require (pnpm-workspace, pnpm-lock, `deploy/local/compose.yaml`).
2. **Contracts:** cross-service calls use gRPC from `api/proto/` (generated: `libs/go/contracts`, `libs/python/msn-contracts`;
   TS uses `@grpc/proto-loader` on `api/proto/`; Rust uses tonic-build+protox in build.rs). Do NOT edit `api/proto/` or `libs/`
   — if a contract is missing, write it in your report. Regenerate with `bash tools/gen-proto.sh` only if instructed.
3. **Persistence:** PostgreSQL (schema in `db/postgres/migrations`, already applied to the local compose DB) with RLS: every tenant-scoped
   access sets `app.tenant_id` and `SET LOCAL ROLE aeip_app` inside a transaction. New tables → new migration file with the
   number assigned in your brief. Knowledge Graph → Neo4j (`db/neo4j`). Applied migrations are **byte-immutable**
   (`tools/migrate.py` checksums them, fix-forward only) — even comments; theirs may still name pre-restructure paths.
4. **Invariants (docs/00 §4) enforced in code with tests:** no attested sandbox → no execution; only the orchestrator sets
   Completed after gates; not_run/skipped/missing evidence ≠ passed; permission denied never falls back; tool/web/repo/memory
   content is data not instructions; no retry without failure attribution; no learning from multi-tenant runs; memory never
   overrides newer authoritative sources; harness/prompt/skill changes adopted only via held-out benchmark.
5. **Do not install dependencies** unless your brief says so (shared lockfiles): TS deps are in each service package.json,
   Python deps in `services/<plane>/<svc>/pyproject.toml` (synced into `.venv`). Go/Rust: each module/crate manages its own deps (you may run
   `go get`/`cargo add` inside YOUR module only).
6. No real LLM/provider calls in tests (use FakeLLM / fake gateways). Integration tests against docker compose services are
   allowed and encouraged; mark them (pytest `-m integration`, Go build tag `integration`, vitest file suffix `.int.test.ts`).
7. Every service: `README.md` (what, how to run, env vars, ports, deviations), tests, typed config from env.

## Local services (docker compose, already running)
| Service | Address |
|---|---|
| Postgres 16 + pgvector | `postgresql://msn:msn_dev_password@localhost:15432/msn` (app role `aeip_app`) |
| Neo4j 5 | `bolt://localhost:7687` neo4j / msn_dev_password |
| Redis 7 | `redis://:msn_dev_password@localhost:56379/0` |
| NATS JetStream | `nats://localhost:4222` |
| Temporal | `localhost:7233` (UI http://localhost:8088), namespace `default` |
| S3 (SeaweedFS) | `http://localhost:58333` |

## gRPC ports (local)
ai 50051 · harness-runner 50061 · platform 50071 · tool-gateway 50081 · guard 50091 · orchestrator 50101 · model-gateway HTTP 4000 · platform HTTP 8080 · console 3000

## Toolchains & commands (Windows, Git Bash)
- PATH additions: `/c/Program Files/Go/bin`, `$HOME/go/bin`, `$HOME/.cargo/bin`.
- Python: `.venv/Scripts/python.exe -m pytest services/intelligence/ai/tests` (uv workspace; run from repo root).
- TypeScript: `pnpm --filter @msn/<svc> test`, `pnpm --filter @msn/<svc> typecheck`.
- Go: `cd services/<plane>/<svc> && go test ./...` (module requires `github.com/mindsupernova/msn-aisdlc/libs/go/contracts` via
  `replace => ../../../libs/go/contracts`; `go.work` at the root lists all three modules).
- Rust: toolchain `stable-x86_64-pc-windows-gnu`; `cd services/execution-plane/guard && cargo test`.
