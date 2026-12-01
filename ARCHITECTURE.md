# MSN AI SDLC — Polyglot Architecture (v3)

Thiết kế nghiệp vụ: `docs/architecture/00`–`10` (trích dẫn dạng `docs/NN §x` trong code/comment đều trỏ vào thư mục này). Tài liệu này chốt **ngôn ngữ, công nghệ và ranh giới service**. Đây là quyết định thay thế bản build v2 (toàn bộ TypeScript, `aeip`). Repo v2 **đã bị xoá khỏi đĩa** và được lưu trữ dưới dạng git bundle tại `archive/aeip-v2.bundle` (`git clone archive/aeip-v2.bundle aeip-v2` để tra cứu); các comment `ported from aeip/packages/...` trỏ vào bundle đó.

## 1. Nguyên tắc chọn ngôn ngữ

| Ngôn ngữ | Vai trò | Framework |
|---|---|---|
| **Python** | AI/Agent/Memory/RAG/Evaluation: mọi thứ cần "suy nghĩ" | LangGraph, Pydantic v2, FastAPI, LlamaIndex, DSPy, LiteLLM, grpcio |
| **TypeScript** | Platform/control plane, API, Tool Gateway, Dashboard | Node 22+, NestJS, Next.js + Tailwind, Zod, tRPC, @grpc/grpc-js |
| **Go** | Runtime và thực thi phân tán: durable lifecycle, scheduler, harness daemon, sandbox orchestration | Go, gRPC, Temporal Go SDK, Docker/K8s client |
| **Rust** | Thành phần cần bảo mật cao hoặc hiệu năng cao | tonic (gRPC), tokio. Dùng cho: shell analyzer, egress matcher, credential substitution, diff parser + entropy scanners, secret scanner |
| **SQL** | Dữ liệu, transaction, state, tenant isolation | PostgreSQL 16 + pgvector, RLS |
| **SQL (recursive CTE)** | Knowledge Graph | PostgreSQL 16 (schema `kg`) |

**Quy tắc:**
- Policy và graph **là code có kiểu**: Pydantic model, LangGraph graph, TS/Rust function có test. Không định nghĩa hành vi bằng file YAML.
- Định nghĩa agent (system prompt, instructions, rules, output contract) là **Markdown** trong `agents/` (model đích: Claude, OpenAI, DeepSeek) kèm metadata **JSON** có JSON Schema; dữ liệu có cấu trúc (bench task, SE-Memory, memory profile) là **JSON** trong `data/` có JSON Schema sinh từ Pydantic. Python giữ Pydantic model và nạp + validate các file này.
- Cấu hình vận hành (endpoint, secret ref, feature flag) nằm trong env hoặc biến môi trường có schema (Pydantic Settings / Zod).

## 2. Repo layout (theo plane) và service map

```
msn-aisdlc/
  api/proto/msn/**/v1/*.proto   contracts (nguồn sự thật)
  libs/go/contracts/            Go sinh từ proto  (module github.com/mindsupernova/msn-aisdlc/libs/go/contracts)
  libs/python/msn-contracts/    Python sinh từ proto (dist `msn-proto`, import `msn.<pkg>.v1`)
  services/
    control-plane/
      platform/        TS  NestJS   — API gateway (REST + tRPC), RBAC/tenant, projects, work items, specs,
                                      inbox/approvals, evidence store + gates, policy engine (PEP/PDP), event log + audit chain
      tool-gateway/    TS  NestJS   — capability router, tool registry, backend router + health + fallback,
                                      connectors (GitHub App, Jira, CI, MCP client, Playwright runner proxy)
      orchestrator/    Go  Temporal — work-item lifecycle workflow (durable), task scheduler, lease/fencing,
                                      approvals as signals, gRPC OrchestratorService
    intelligence/
      ai/              Py  FastAPI + gRPC — intelligence service:
                           agents/        LangGraph multi-agent graphs + Pydantic I/O; role/skill prose nạp từ agents/ (MD + JSON)
                           product/       discovery, clarification, ambiguity scoring, spec drafting (DSPy)
                           memory/        Memory Engine (5 forms × 16 domains, lifecycle, admission, forgetting)
                           context/       Context Engine (assembly, budgets, trust framing, digest)
                           knowledge/     KG on PostgreSQL + code intelligence (tree-sitter) + RAG (LlamaIndex)
                           verification/  failure attribution, decision plane, verifier reasoning
                           evaluation/    benchmark runner, SE-Memory, KPI, DSPy optimization (Loop C)
      model-gateway/   Py  LiteLLM proxy + MSN plugins (tenant policy, redaction, budget, ZDR routing)
    execution-plane/
      harness-runner/  Go  gRPC     — Agent Harness runtime: Observe→Reason→Act→Verify→Attribute→Recover loop,
                                      adapters (Claude Code / Codex CLI), sandbox manager (Docker/K8s Jobs),
                                      hooks, state/checkpoint/journal, breakers, completion guard
      guard/           Rust tonic   — security & parsing core used by harness/policy/tool-gateway
  apps/console/        TS  Next.js  — console/dashboard (Tailwind + tRPC)
  agents/              định nghĩa agent: roles/<role>.md (prose) + roles/<role>.json (metadata có kiểu), skills/*.md, schema/
  data/                dữ liệu có cấu trúc (JSON + JSON Schema): bench/, memory-profiles/, schema/
  db/postgres/migrations/
  deploy/local/compose.yaml   hạ tầng dev (docker compose project `msn-aisdlc`)
  tools/               gen-proto.sh, migrate.py, devstack.py, test_matrix.py
  tests/e2e/           E2E trên dev stack
  docs/architecture/   thiết kế nghiệp vụ 00–10 (+ draft/)
  archive/aeip-v2.bundle  repo v2 (TypeScript) đã lưu trữ
```

## 3. Phân định trách nhiệm (không chồng chéo state machine)

| Câu hỏi | Chủ sở hữu |
|---|---|
| Vòng đời work item (intake → … → done), chờ duyệt, retry, recovery sau crash | **Temporal** (Go orchestrator) |
| Phối hợp nhiều agent trong một feature (architect → dev ‖ frontend → QA → verifier), checkpoint giữa các node | **LangGraph** (Python), checkpointer Postgres |
| Một agent thực thi một task như thế nào (sandbox, tool, policy, vòng lặp, evidence) | **Harness** (Go) |
| Được phép hay không | **Policy engine** (TS platform), với phần phân tích shell/egress do Rust guard đảm nhận |
| Gọi tool bên ngoài | **Tool Gateway** (TS) |
| Nhớ gì / đưa gì vào context | **Memory / Context** (Python) |
| Đã chứng minh chưa | **Evidence + gates** (TS platform); phân tích lỗi và entropy do Python + Rust đảm nhận |

Một node LangGraph **không tự chạy code**: nó gọi `HarnessService.StartTask` ("Execute T-101 as developer"). Temporal **không suy luận**: nó gọi `IntelligenceService` (discovery/spec/plan) và `AgentGraphService` (chạy graph), rồi chờ signal (approval).

## 4. Contracts

- `api/proto/msn/**/v1/*.proto` là **nguồn sự thật** cho mọi giao tiếp giữa service. Code được sinh ra trong `libs/go/contracts` (Go) và `libs/python/msn-contracts` (Python), `@grpc/proto-loader` (TS, đọc `api/proto` lúc chạy) và `tonic-build` + `protox` (Rust). Script sinh code: `tools/gen-proto.sh`.
- Sự kiện nội bộ đi qua NATS JetStream, subject `msn.<tenant>.<domain>.<event>`. Envelope định nghĩa ở `api/proto/msn/common/v1/events.proto`. Outbox nằm trong Postgres.
- Schema DB: `db/postgres/migrations/*.sql` (Postgres, RLS; Knowledge Graph = schema `kg`, migrations 0008 + 0024).

## 5. Hạ tầng dev (không phải cloud)
`deploy/local/compose.yaml`: Postgres 16 + pgvector (kể cả Knowledge Graph), Redis 7, NATS (JetStream), Temporal + UI, MinIO, LiteLLM. Phần cloud/DevOps (Terraform/K8s/CI) **để giai đoạn sau**, theo chỉ đạo.
