# 04 — Thiết kế hạ tầng (Infrastructure) MSN AEIP v2.0

> Giải quyết các gap I1–I15 trong `02-architecture-review.md`. Tham chiếu cloud là **AWS** (MSN đang dùng AWS CLI/Bedrock), nhưng mọi thành phần có phương án thay thế cloud-agnostic.

## 1. Quyết định kiến trúc hạ tầng (ADR tóm tắt)

| ADR | Quyết định | Lý do | Phương án thay thế / điều kiện xem lại |
|---|---|---|---|
| ADR-001 | **Modular monolith** (TypeScript) cho control plane; **worker pool tách riêng** cho execution plane | Giảm chi phí vận hành giai đoạn đầu; ranh giới module rõ ràng, tách service khi có số đo | Tách service khi một module cần scale/độc lập release (thường: Tool Gateway, Verification runner, Model Gateway) |
| ADR-002 | **Temporal** làm durable execution engine cho workflow control plane | Durable state, retry, timer, signal (approval), versioning workflow, replay — đúng nhu cầu task hàng giờ/ngày, resume, idempotency | DBOS/graphile-worker (Postgres-only) nếu team nhỏ; LangGraph **chỉ** trong nội bộ một agent |
| ADR-003 | **PostgreSQL** (Aurora PG 16+) là nguồn sự thật: metadata, event store/outbox, memory, KG typed, **pgvector** | Một hệ quản trị, transaction xuyên module, RLS cho tenant | Neo4j/AGE khi KG vượt ngưỡng ở `03` §13.4; OpenSearch khi BM25 ở quy mô lớn |
| ADR-004 | **S3 content-addressed** cho evidence & artifacts; Object Lock (WORM) cho tier T3/T4 và audit | Bất biến, rẻ, chứng minh được | MinIO on-prem |
| ADR-005 | **Execution plane cô lập bằng microVM** (Firecracker qua Kata Containers trên EKS, hoặc E2B/managed sandbox), *không* dùng Docker thường làm ranh giới bảo mật | Code do agent sinh ra/chạy là untrusted | gVisor (runsc) cho workload rủi ro thấp (SE0–SE1) |
| ADR-006 | **OPA** (authorization) + **CEL** (inline phase policy) | Chuẩn mở, test được, policy-as-code | Cedar (AWS Verified Permissions) |
| ADR-007 | **Transactional outbox** → NATS JetStream (khi cần fan-out event ngoài Temporal) | Không mất event khi crash giữa ghi DB và publish | Kafka/MSK khi throughput lớn |
| ADR-008 | **Model Gateway riêng** (OpenAI-compatible + Anthropic native + Bedrock) | Policy theo tenant: provider allowlist, region, ZDR, redaction, budget, failover | LiteLLM làm nền nếu được security review |
| ADR-009 | **OpenTelemetry** + Prometheus/Grafana + Loki/Tempo + Langfuse (self-host) | Chuẩn mở; trace LLM chuyên dụng | Datadog/Honeycomb |
| ADR-010 | **Cell-based multi-tenancy**: pooled cell mặc định, **dedicated cell** cho khách hàng regulated | Cân bằng chi phí và cô lập | — |
| ADR-011 | **GitOps (Argo CD)** + Terraform/CDK cho IaC | Tái lập, audit thay đổi hạ tầng | Flux |

## 2. Topology triển khai

```mermaid
flowchart TB
  subgraph EDGE["Edge"]
    CF["CloudFront + WAF"] --> ALB["ALB / API Gateway"]
  end

  subgraph CPACC["AWS Account: control-plane (per cell)"]
    subgraph EKS1["EKS cluster: control"]
      API["aeip-api (modular monolith)"]
      WF["Temporal workers (orchestration, verification orchestration)"]
      PE["Policy Engine (OPA sidecar + CEL)"]
      CTXS["Context/Memory/KG services (module)"]
      INB["Human Inbox + Notification"]
      UI["Next.js console"]
    end
    TMP[("Temporal cluster / Temporal Cloud")]
    PG[("Aurora PostgreSQL + pgvector · RLS")]
    RDS_RO[("Read replicas")]
    REDIS[("ElastiCache Redis: cache, rate-limit, active state")]
    S3E[("S3 evidence CAS · Object Lock")]
    S3A[("S3 artifacts / context packages")]
    KMS["KMS: CMK per tenant"]
    SM["Secrets Manager / Vault"]
  end

  subgraph BRKACC["AWS Account: brokers"]
    MGW["Model Gateway"]
    CREDP["Credential Proxy"]
    EGRESS["Egress Proxy (Envoy) + DNS pinning"]
    MIRROR["Package mirror (CodeArtifact/Artifactory)"]
  end

  subgraph EXACC["AWS Account: execution-plane (no route to control DB)"]
    subgraph EKS2["EKS cluster: exec · Kata/Firecracker node pool"]
      RUN["Harness runners"]
      SBX["microVM sandboxes (1 task / 1 tenant)"]
      BR["Browser runners (Playwright)"]
      CI["Ephemeral build/test runners"]
    end
  end

  ALB --> API & UI
  API <--> PG
  WF <--> TMP
  WF -->|"gRPC mTLS: dispatch task"| RUN
  RUN -->|"events, evidence upload (pre-signed, write-only)"| API
  RUN --> SBX
  SBX --> EGRESS --> MIRROR
  SBX --> CREDP
  SBX --> MGW
  MGW --> LLM[("LLM providers: Anthropic · OpenAI · Bedrock · self-hosted")]
  CREDP --> SM
  API --> S3E & S3A
  PG -.-> KMS
  S3E -.-> KMS
```

### 2.1. Nguyên tắc mạng
- Execution plane **không có route** tới Postgres/Redis/Temporal của control plane; chỉ gọi API control plane qua endpoint riêng (mTLS, workload identity, quyền tối thiểu: báo event, upload evidence qua pre-signed URL **write-only**).
- Sandbox: network mặc định `none`; chỉ ra ngoài qua Egress Proxy (allowlist DSL theo tenant/task), Credential Proxy, Model Relay. Chặn `169.254.169.254`, dải private của control plane.
- VPC endpoint cho S3/KMS/Secrets Manager; không dùng NAT công cộng cho execution plane trừ qua egress proxy.

### 2.2. Môi trường
`dev` (shared, data giả) → `staging` (bản sao cấu hình prod, benchmark nightly) → `prod` (cells). Mỗi môi trường là account riêng (AWS Organizations + SCP). Chính AEIP được release bằng progressive delivery (Argo Rollouts canary) và **phải pass benchmark suite** trước khi promote (dogfooding Gate G5).

## 3. Multi-tenancy & cô lập dữ liệu

| Lớp | Pooled cell (mặc định) | Dedicated cell (fintech/healthcare/T4) |
|---|---|---|
| Compute control plane | Chung, namespace theo cell | Cluster riêng |
| Postgres | Chung DB, **RLS bắt buộc** (`tenant_id` trong mọi bảng, session var `app.tenant_id`), test RLS tự động | DB riêng |
| Vector (pgvector) | Cùng bảng memory, RLS + index partial theo tenant lớn | Riêng |
| KG | Bảng typed có `tenant_id` + RLS | Riêng |
| S3 | Prefix `tenant/<id>/`, bucket policy + **KMS CMK per tenant** | Bucket + account riêng |
| Sandbox | microVM không reuse giữa tenant; node pool chung | Node pool / account riêng |
| Logs/traces | Thuộc tính `tenant_id`, scrub PII; truy cập theo RBAC | Tách backend |
| Model Gateway | Policy theo tenant: provider/region allowlist, ZDR | Có thể endpoint riêng (Bedrock trong account khách) |
| Memory học được | Không bao giờ chia sẻ chéo tenant; skill "global" chỉ từ nội dung MSN tự tạo + đã kiểm duyệt | Như pooled |

Kiểm thử bắt buộc: **cross-tenant access test suite** chạy mỗi build (truy vấn với tenant A không bao giờ thấy dữ liệu tenant B ở DB, S3, vector, KG, cache, log).

## 4. Data stores & schema chính

| Store | Dữ liệu | Ghi chú |
|---|---|---|
| Postgres `core` | tenants, projects, repos, users, roles, policies (version) | |
| Postgres `work` | work_items, specs(+versions, amendments), tasks, workflow_descriptors, leases | Lease có `fencing_token BIGINT` tăng đơn điệu |
| Postgres `events` | `event_log` append-only (envelope draft §13.1 + `prev_hash`), `outbox` | Partition theo tháng; hash-chain per tenant |
| Postgres `exec` | executions, agent_runs, tool_invocations, checkpoints, policy_decisions | `input_hash`, không lưu secret |
| Postgres `evidence` | evidence (metadata), evidence_bindings, unknowns, check_results, gates, approvals, coverage_ledger | Blob ở S3 |
| Postgres `memory` | memory_units, memory_evidence, memory_usage (shadow/inject log), skills, skill_versions, instincts | pgvector `embedding vector(…)` + HNSW |
| Postgres `kg` | kg_nodes_* (typed), kg_edges, anchors, glossary | Recursive CTE, MV cho impact query |
| Redis | cache context package, rate-limit token bucket, active session presence | **Không** là nguồn sự thật |
| S3 | evidence blobs (CAS), artifacts, context packages, checkpoints lớn, audit export | Lifecycle policy theo retention |
| Code index | SCIP/Tree-sitter index per (repo, commit) | Lưu S3 + metadata Postgres; build bằng job trong sandbox |

Migration: hash-chained, **fix-forward only**, chạy qua pipeline có review (AX – migration integrity).

## 5. Execution plane chi tiết

### 5.1. Sandbox lifecycle
1. Orchestrator (Temporal activity) yêu cầu sandbox với `profile_id` + `task_id` + `tenant_id`.
2. Sandbox Manager tạo microVM từ **image đã ký** (cosign verify), mount worktree (clone qua Credential Proxy), áp network policy.
3. **Attestation** = `{image_digest, profile_hash, kernel, policy_bundle_hash}` → ghi evidence; Harness từ chối chạy nếu thiếu (invariant H2).
4. Harness runner khởi động adapter (Claude Code/Codex…) trong sandbox với placeholder credentials.
5. Kết thúc: thu artifact/evidence → xóa microVM; worktree diff được đẩy qua PR (SE2) hoặc lưu artifact.

### 5.2. Profiles
| Profile | Network | Dùng cho | TTL |
|---|---|---|---|
| `readonly-analysis` | egress tới SCM API qua proxy | SE0 – phân tích, review | 30 phút |
| `dev-build` | SCM + package mirror + model relay | SE1–SE2 – code/test | 4 giờ (gia hạn qua checkpoint) |
| `browser-qa` | allowlist URL preview env | Visual QA | 1 giờ |
| `deploy-runner` | cloud API qua STS role scoped | SE3–SE4 – chỉ khi có approval token | 1 giờ |

### 5.3. Worktree & merge
Mỗi task một branch/worktree `aeip/<work_item>/<task>`; ownership paths từ TaskNode; **merge coordinator** (no-ff, abort khi conflict → tạo task resolve-conflict); merge queue của SCM cho nhánh chính.

### 5.4. Windows / máy dev
Các harness chạy trên Windows **không có cô lập FS/network** (Omnigent tự thừa nhận). Chính sách: agent tự động chỉ chạy trong execution plane; trên máy dev chỉ cho chế độ L0–L1 trong container/WSL2 Dev Container.

## 6. Model Gateway

- API: OpenAI-compatible + Anthropic Messages passthrough; định tuyến `provider/model` theo **Model Router policy** (tier → model list có thứ tự).
- Policy theo tenant: provider/region allowlist, **zero-data-retention** bắt buộc cho tenant regulated, PII/secret redaction (LLM_REQUEST phase), max context, budget.
- Failover: circuit breaker theo provider (lỗi xác định trip ngay; transient sau N; cooldown ladder 1/5/30 phút — AX); chỉ failover sang provider **cùng hoặc cao hơn** về data-handling posture.
- Prompt caching: bảo toàn static prefix; theo dõi cache-hit rate.
- Ghi usage (token, cost, latency) theo span OTel → FinOps.
- Model relay trong sandbox: chỉ cho phép `POST` tới endpoint gateway, token phiên ngắn hạn.

## 7. Bảo mật nền tảng

| Hạng mục | Kiểm soát |
|---|---|
| Identity người | SSO (OIDC/SAML) + MFA; RBAC/ABAC qua OPA; SCIM provisioning |
| Identity workload/agent | IRSA/EKS Pod Identity (hoặc SPIFFE); token per session, TTL ≤ 1h; agent run có identity riêng ghi vào mọi audit |
| SCM | GitHub App / GitLab app per tenant, quyền repo tối thiểu; **không** dùng PAT cá nhân |
| Secrets | Secrets Manager/Vault; không vào sandbox (credential proxy); xoay vòng tự động; secret scan trên mọi output/memory |
| Mã hóa | TLS 1.2+ mọi nơi, mTLS nội bộ; KMS CMK per tenant; cột nhạy cảm AES-GCM với AAD theo cột (AX10) |
| Supply chain | Image ký (cosign), SBOM (CycloneDX) mỗi release, SLSA L3 build; skill/plugin/adapter/MCP server phải ký + allowlist + review; package qua mirror có policy CVE |
| Prompt injection | Trust tagging + nonce envelope; tool output không bao giờ vào system slot; intent anchoring; egress allowlist hạn chế exfiltration |
| Audit | Hash-chain trong Postgres + export WORM S3 hàng giờ; anchor hash hằng ngày (ví dụ ghi vào bucket riêng account security) |
| Detection | GuardDuty, CloudTrail, alert khi: cross-tenant attempt, policy DENY bất thường, egress bị chặn lặp lại, risk score phiên cao |
| Compliance mapping | SOC 2 / ISO 27001 controls; với fintech/healthcare: data residency, BAA/DPA, retention policy theo hợp đồng |

## 8. Observability & FinOps

- **Traces**: OTel SDK ở API, Temporal workers, harness runner, gateway; GenAI semconv; Tempo + Langfuse (prompt/context, có redaction).
- **Metrics**: Prometheus; dashboard theo 8 nhóm KPI (Quality, Efficiency, Agent, Reliability, Cost, Memory, Verification, Security).
- **Logs**: Loki, structured JSON, PII scrub, retention theo tenant.
- **SLO đề xuất (platform)**: API availability 99.9%; task dispatch latency p95 < 30s; resume-after-failure success ≥ 99%; evidence write durability 11-nines (S3); policy decision p95 < 20ms.
- **FinOps**: cost attribution theo `tenant/project/work_item/task/agent_run` (LLM token, sandbox minutes, browser minutes, CI minutes); budget alarm 50/80/100%; báo cáo *cost per verified task*.

## 9. Backup, DR, vận hành

| Hạng mục | Mục tiêu đề xuất |
|---|---|
| Postgres | PITR 35 ngày; snapshot cross-region hằng ngày; **RPO ≤ 15 phút, RTO ≤ 4 giờ** (pooled); dedicated theo hợp đồng |
| Temporal | Temporal Cloud multi-region hoặc self-host với Postgres backend có PITR; workflow tự resume sau DR |
| S3 | Versioning + CRR cross-region; Object Lock cho evidence/audit |
| Runbook | Restore drill hằng quý; game-day: mất worker giữa task → resume không chạy trùng side effect (benchmark "long-running") |
| Capacity | Autoscale exec node pool theo hàng đợi Temporal; warm pool microVM để giảm cold start |

## 10. Code intelligence

- Indexer chạy trong sandbox `readonly-analysis` mỗi push: Tree-sitter (symbols, imports) + SCIP (cross-reference) + dependency manifest parser (npm, pip, maven, go mod, composer) + OpenAPI/DB migration parser.
- Kết quả cập nhật Engineering KG (identity do code tính) + index tìm kiếm (BM25 + vector theo symbol-level chunk).
- Sinh `llms.txt`/project map per repo (EV11) làm entry point cho Context Engine.

## 11. Stack công nghệ cập nhật (thay bảng mục 22)

| Thành phần | Công nghệ | Thay đổi so với v1 |
|---|---|---|
| Control plane | Node.js 22 / TypeScript, NestJS (modular) hoặc Fastify + module boundaries (dependency-cruiser) | Chốt modular monolith |
| Durable workflow | **Temporal** (TS SDK) | Chốt (trước: "LangGraph hoặc custom") |
| In-agent reasoning graph | LangGraph (tùy chọn, chỉ trong agent custom) | Thu hẹp phạm vi |
| Agent runtime | Adapters: Claude Code, Codex CLI, Gemini CLI, custom SDK agent | + capability manifest + conformance bench |
| Agent definition | Agent IR (JSON Schema) → compiler per adapter | Mới |
| Model gateway | Custom (TS) + provider adapters; Bedrock | + tenant policy, relay |
| Policy | OPA (Rego) + CEL + TS | Mới |
| DB | Aurora PostgreSQL 16 + pgvector + RLS | + RLS, event log hash-chain |
| Cache | ElastiCache Redis | Giữ, không là source of truth |
| Graph | Postgres typed tables → Neo4j/AGE khi đạt ngưỡng | Giữ hướng, thêm ngưỡng đo |
| Event | Transactional outbox → NATS JetStream | Mới |
| Storage | S3 (CAS, Object Lock) | + CAS, WORM |
| Sandbox | Kata/Firecracker trên EKS (hoặc E2B) ; gVisor cho SE0 | Thay "Docker" làm ranh giới |
| Secrets/Egress | Secrets Manager/Vault + Credential Proxy + Envoy egress | Mới |
| Browser | Playwright runners trong sandbox `browser-qa` | |
| Code analysis | Tree-sitter + SCIP + LSP | + SCIP |
| Security scanners | Semgrep, Trivy, OSV-Scanner, Gitleaks, ZAP, Checkov | Mới (cụ thể hóa) |
| Observability | OTel, Prometheus, Grafana, Loki, Tempo, Langfuse | + Langfuse |
| Frontend | Next.js + TypeScript | |
| IaC/Deploy | Terraform/CDK, Argo CD, Argo Rollouts | Mới |
| Supply chain | cosign, Syft (SBOM), SLSA | Mới |

## 12. Ước lượng chi phí (định tính) & đòn bẩy giảm chi phí
- Chi phí lớn nhất: **LLM tokens** > sandbox/browser minutes > DB.
- Đòn bẩy: model tiering (EV8/OM6) + prompt cache (static prefix) + progressive disclosure + "không multi-agent nếu không cần" + quiet mode (bỏ vòng planning khi goal fingerprint không đổi — ARTEX) + warm pool có giới hạn.
- Theo dõi KPI **cost per verified task** thay vì cost per token.
