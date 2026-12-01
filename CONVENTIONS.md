# Build conventions — MSN AI SDLC v3 (polyglot)

Read `ARCHITECTURE.md` first. Business design: `../docs/` (00 blueprint, 03 architecture, 06 harness, 07 memory, 08 data model).
Reference implementation of the domain logic (all-TypeScript v2, tested, 1266 tests): `../aeip/packages/*`. **Port logic from it**
(algorithms, invariants, test cases) into the correct language — do not copy its YAML-defined behaviour.

## Hard rules
1. **Behaviour is code, not YAML/JSON config.** Agents = LangGraph graphs + Pydantic models; policies = typed functions/classes
   with tests; memory profiles = Pydantic objects in code; tool specs = typed registrations. YAML only for tool configs that
   ecosystems require (pnpm-workspace, docker-compose).
2. **Contracts:** cross-service calls use gRPC from `proto/` (generated: `gen/go`, `gen/python`; TS uses `@grpc/proto-loader`
   on `proto/`; Rust uses tonic-build+protox in build.rs). Do NOT edit `proto/` or `gen/` — if a contract is missing, write it
   in your report. Regenerate with `bash scripts/gen-proto.sh` only if instructed.
3. **Persistence:** PostgreSQL (schema in `db/migrations`, already applied to the local compose DB) with RLS: every tenant-scoped
   access sets `app.tenant_id` and `SET LOCAL ROLE aeip_app` inside a transaction. New tables → new migration file with the
   number assigned in your brief. Knowledge Graph → Neo4j (`db/neo4j`).
4. **Invariants (docs/00 §4) enforced in code with tests:** no attested sandbox → no execution; only the orchestrator sets
   Completed after gates; not_run/skipped/missing evidence ≠ passed; permission denied never falls back; tool/web/repo/memory
   content is data not instructions; no retry without failure attribution; no learning from multi-tenant runs; memory never
   overrides newer authoritative sources; harness/prompt/skill changes adopted only via held-out benchmark.
5. **Do not install dependencies** unless your brief says so (shared lockfiles): TS deps are in each service package.json,
   Python deps in `services/*/pyproject.toml` (synced into `.venv`). Go/Rust: each module/crate manages its own deps (you may run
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
- Python: `.venv/Scripts/python.exe -m pytest services/ai/tests` (uv workspace; run from repo root).
- TypeScript: `pnpm --filter @msn/<svc> test`, `pnpm --filter @msn/<svc> typecheck`.
- Go: `cd services/<svc> && go test ./...` (module requires `github.com/mindsupernova/msn-aisdlc/gen/go` via `replace => ../../gen/go`).
- Rust: toolchain `stable-x86_64-pc-windows-gnu`; `cd services/guard && cargo test`.
