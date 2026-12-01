# 09 — Kế hoạch Build hoàn chỉnh MSN AI SDLC (AEIP)

> **Đây là kế hoạch build chính thức** để triển khai toàn bộ. Nó thay thế phần lịch trình chi tiết của `05-implementation-plan.md`. `05` giữ vai trò roadmap theo phase; tài liệu này chi tiết đến **sprint 2 tuần, epic, story, acceptance và milestone**. Kế hoạch đã tích hợp Harness Reference Architecture (`06`) và Memory Engineering Architecture (`07`).

## 0. Giả định lập kế hoạch
| # | Giả định | Nếu sai thì |
|---|---|---|
| A1 | Đội lõi 8–10 người (xem §8); có thể mở rộng lên 12 từ S8 | Kéo dài ~1.4× hoặc cắt phạm vi P2 |
| A2 | Xây **repo mới `aeip`** (greenfield). Tích hợp hệ thống MSN hiện có qua adapter/API theo kết quả capability map ở S0 | S0 điều chỉnh backlog: phần đã có → "integrate/harden" |
| A3 | Cloud AWS; được dùng Temporal (Cloud hoặc self-host), Aurora PG, EKS | Theo phương án thay thế trong `04` §1 |
| A4 | Vendor harness ban đầu: Claude Code + Codex CLI | Thêm adapter từ S13 |
| A5 | Stack đích của khách hàng pilot: TypeScript/Node, Python, PHP/Laravel (Blade) | Language pack và connector ưu tiên theo stack thực tế |
| A6 | Pilot nội bộ (dogfooding) trên chính repo `aeip` và repo MSN; pilot khách hàng chỉ ở tier ≤ T2 | — |

**Tổng thời lượng:** 17 sprint × 2 tuần ≈ **34 tuần (~8 tháng)**. Gồm S0 (khởi động) và S1–S16. Cụ thể: S0–S4 xây nền và Harness H1; S5–S7 Verification và Harness H2; S8–S12 Memory, Context và Tool; S13–S16 Learning, H3 và GA.

## 1. Milestones

| Milestone | Sprint kết thúc | Tuần | Harness | Nội dung chứng minh (demo + số đo) |
|---|---|---|---|---|
| **M0 Kickoff ready** | S0 | W2 | — | ADR chốt, legal sign-off, capability map, threat model, 30 task benchmark + baseline |
| **M1 Walking skeleton** | S2 | W6 | H0 | Một work item → workflow Temporal → Claude Code chạy trong container → PR; event log + audit |
| **M2 Controlled runtime** | S4 | W10 | **H1** | Sandbox microVM + attestation, PEP mọi tool call, credential/egress proxy, 2 adapter, guards; red-team suite xanh; benchmark "harness-enhanced" |
| **M3 Verified delivery** | S7 | W16 | **H2** | Spec → gates → evidence bundle; failure attribution v1; entropy v1; dogfooding bắt đầu; 0 false-pass trên bộ plausible-wrong |
| **M4 Project intelligence** | S9 | W20 | H2 | Memory P0 + Context Engine + code index + KG v1; SE-Memory M1/M4/M6/M7 pass |
| **M5 Customer pilot** | S11 | W24 | H2 | Tool Gateway, Failure/Procedural/Shared memory, governance; khách hàng pilot đầu tiên (T ≤ T2) |
| **M6 Learning system** | S14 | W30 | **H3** | Consolidation, Decision Plane, Loop C, attribution v2, 100-task benchmark nightly |
| **M7 GA** | S16 | W34 | H3 | Multi-tenant hardening, pen-test, DR drill, console GA; đạt KPI GA (§9) |

```mermaid
gantt
  title MSN AEIP – Build plan (sprint 2 tuần)
  dateFormat YYYY-MM-DD
  axisFormat %d/%m
  section Nền tảng & Harness
  S0 Kickoff, audit, ADR, bench seed       :s0, 2026-12-07, 14d
  S1 Repo, CI, tenancy, event log          :s1, after s0, 14d
  S2 Temporal, state, policy core, TaskContract :s2, after s1, 14d
  S3 Sandbox, proxies, model gateway, hooks :s3, after s2, 14d
  S4 Codex, Agent IR, bench, guards, Inbox  :s4, after s3, 14d
  section Verification
  S5 Spec, risk tier, clarify, evidence CAS :s5, after s4, 14d
  S6 Gates L2-L3, unknowns, attribution v1  :s6, after s5, 14d
  S7 Visual QA, security, entropy v1        :s7, after s6, 14d
  section Memory, Context, Tools
  S8 Code index, KG, Memory P0, Memory API  :s8, after s7, 14d
  S9 Context engine, retrieval, conflicts   :s9, after s8, 14d
  S10 Episodic/failure memory, Tool Gateway :s10, after s9, 14d
  S11 Procedural/shared memory, governance  :s11, after s10, 14d
  S12 Consolidation, mem eval, docs skills  :s12, after s11, 14d
  section Learning & GA
  S13 Decision plane, multi-agent, attribution v2 :s13, after s12, 14d
  S14 Evaluation svc, Loop C, adaptive memory :s14, after s13, 14d
  S15 Multi-tenant hardening, DR, pen-test  :s15, after s14, 14d
  S16 GA hardening, runbooks, launch        :s16, after s15, 14d
```

## 2. Cấu trúc repository

```
aeip/                                   # monorepo (pnpm + turborepo), TypeScript strict
├─ apps/
│  ├─ api/                              # modular monolith control plane (Fastify/NestJS) – REST /v1
│  ├─ orchestrator-worker/              # Temporal workers: workflows & activities
│  ├─ harness-runner/                   # chạy trong execution plane; adapters + loop controller
│  ├─ tool-gateway/                     # S10 (tách service từ S10)
│  ├─ model-gateway/                    # S7 broker – OpenAI-compatible + Anthropic + Bedrock
│  ├─ credential-proxy/                 # S7 broker
│  ├─ indexer/                          # code intelligence (Tree-sitter, SCIP) – job trong sandbox
│  ├─ console/                          # Next.js – dashboard, inbox, evidence explorer, memory admin
│  └─ cli/                              # aeip CLI (headless parity)
├─ packages/
│  ├─ contracts/                        # zod/JSON Schema → OpenAPI, proto, TS types; enums dùng chung
│  ├─ domain-work/                      # work item, spec, workflow, task state machines
│  ├─ policy/                           # PEP client, CEL evaluator, OPA bundle loader
│  ├─ harness-core/                     # loop controller, task contract compiler, breakers, completion guard
│  ├─ failure-attribution/
│  ├─ entropy-auditor/
│  ├─ adapters/{claude-code,codex,gemini,mock}/
│  ├─ agent-ir/                         # schema + compiler per adapter
│  ├─ hooks/                            # hook registry + vendor shims
│  ├─ memory/                           # Memory API, writer, retrieval, consolidation, forgetting
│  ├─ context/                          # Context Engine
│  ├─ kg/                               # graph model + queries
│  ├─ evidence/                         # evidence record, CAS client, gates, unknowns
│  ├─ verification-runners/             # L2–L6 runner integrations
│  ├─ decision-plane/                   # judgment points, rule twins, shadow
│  ├─ observability/                    # OTel setup, GenAI semconv helpers
│  └─ testing/                          # fixtures, plausible-wrong, adversarial agent, cross-tenant suite
├─ policies/                            # OPA rego + CEL + tests (policy-as-code)
├─ agents/                              # Agent IR definitions (roles)
├─ memory-profiles/                     # Memory Requirement Profiles (yaml, versioned)
├─ infra/                               # terraform, helm charts, argocd apps, sandbox images (signed)
├─ bench/
│  ├─ tasks/                            # benchmark công khai nội bộ
│  ├─ heldout/                          # SEALED – chỉ evaluation service đọc (CODEOWNERS + CI guard)
│  ├─ se-memory/                        # SE-Memory scenarios M1–M12
│  └─ graders/
└─ docs/                                # ADR, runbooks, tài liệu này
msn-skills/                             # repo riêng: procedural memory (skills, playbooks) – PR review, signed tags
```

**Ranh giới module** được enforce bằng `dependency-cruiser`:
- `apps/*` chỉ phụ thuộc vào `packages/*`.
- `memory` không phụ thuộc vào `harness-core`.
- `contracts` không phụ thuộc vào bất kỳ package nào khác.

## 3. Chuẩn kỹ thuật (Engineering standards)
| Hạng mục | Chuẩn |
|---|---|
| Ngôn ngữ | TypeScript strict (Node 22); Python chỉ cho indexer/eval nếu cần |
| Contract-first | Thay đổi API/event phải sửa `packages/contracts` trước → codegen → contract test |
| ADR | Mọi quyết định kiến trúc có ADR (`docs/adr/NNN-*.md`), review bởi ARB hằng tuần |
| Testing | Unit (vitest) · integration (testcontainers: Postgres, Redis, Temporal dev server) · contract · e2e workflow · red-team · cross-tenant · chaos · benchmark |
| Policy | Rego/CEL có unit test 2 chiều (allow & deny); coverage policy 100% rule |
| Security | SAST (Semgrep), SCA (OSV), secrets (Gitleaks), IaC (Checkov), image scan (Trivy), SBOM (Syft), ký image (cosign) |
| Commit/PR | Conventional commits; PR template có "evidence" (test, screenshot); review bắt buộc; protected main + merge queue |
| Observability | Mọi module export span/metric theo `04` §8; không log secret/PII |
| Dogfooding | Từ S7: mọi story T1+ của chính repo `aeip` phải đi qua AEIP và có evidence bundle |
| "Rule chỉ trong văn xuôi = rule hỏng" | Mỗi invariant ở `02` §5 phải có test tự động |

## 4. Kế hoạch theo sprint

> Ký hiệu story: `S<sprint>-<số>`. Mỗi story có acceptance riêng trong tracker. Bảng dưới đây ghi **deliverable cốt lõi** và **tiêu chí demo cuối sprint**.

### S0 (W0–W2) — Kickoff, audit, ADR, benchmark seed
| Story | Deliverable |
|---|---|
| S0-1 | Capability map hệ thống MSN hiện có theo 13 subsystem + 2 lớp (`docs/capability-map.md`) |
| S0-2 | Legal memo: Easy-Vibe (CC BY-NC-SA, cấm dùng thương mại) / ARTEX (AGPL): quy trình clean-room; license policy CI |
| S0-3 | Threat model STRIDE + danh sách control P0 |
| S0-4 | ADR-001…011 (`04` §1) + ADR-012 Harness (`06`) + ADR-013 Memory (`07`) dạng draft |
| S0-5 | 30 benchmark task + rubric; niêm phong `bench/heldout` (10 task) |
| S0-6 | Baseline: Claude Code & Codex vanilla trên 30 task (success, pass^3, cost, interventions) |
| S0-7 | Backlog chi tiết S1–S4; tracker, Definition of Done |

**Demo:** báo cáo baseline và sign-off ADR.

### S1 (W2–W4) — Repo, CI, tenancy, event log
| Story | Deliverable |
|---|---|
| S1-1 | Monorepo skeleton (§2), turborepo, lint ranh giới, CI pipeline (§6) |
| S1-2 | `@aeip/contracts` v0: enums (RiskTier, Autonomy, SE, ProofLevel, Trust, ErrorCode), event envelope |
| S1-3 | Schema `core` + RLS + **cross-tenant test suite** (chạy mỗi PR) |
| S1-4 | Schema `events`: event log hash-chain, outbox, idempotency; tool verify chain |
| S1-5 | OTel baseline, Grafana/Tempo/Loki dev |
| S1-6 | Terraform môi trường `dev` (VPC, EKS control, Aurora, Redis, S3, KMS) |
| S1-7 | SSO OIDC cho console/API; principals |

**Demo:** tạo tenant và project; event được ghi kèm hash chain; cross-tenant suite xanh.

### S2 (W4–W6) — Temporal, state machines, policy core, Task Contract → **M1**
| Story | Deliverable |
|---|---|
| S2-1 | Temporal cluster (dev) + `orchestrator-worker`; WorkflowDescriptor sealed |
| S2-2 | Work item & task state machines (`03` §6) với transition guard; unit test 100% transition |
| S2-3 | Scheduler: task frontier, ownership conflict; **lease + fencing token** |
| S2-4 | Budget phân cấp + reserve |
| S2-5 | Policy Engine core: phases, ALLOW/ASK/DENY/TRANSFORM, scope chain, fail-closed, decision log; OPA + CEL |
| S2-6 | **Task Contract Compiler** (`06` §4) |
| S2-7 | MockExecutor + Claude Code adapter chạy trong container (H0); tạo PR qua GitHub App |

**Demo M1:** work item "thêm endpoint health" → plan → task → Claude Code (container) → PR. Kill worker giữa chừng thì task resume.

### S3 (W6–W8) — Sandbox, brokers, model gateway, hooks
| Story | Deliverable |
|---|---|
| S3-1 | Sandbox Manager: managed sandbox (pilot) + Kata/Firecracker node pool (staging); profiles; image ký; **attestation**; invariant "không sandbox, không chạy" |
| S3-2 | Credential Proxy: placeholder `msn_cred_*`, GitHub App token ngắn hạn |
| S3-3 | Egress Proxy (Envoy): allowlist DSL, DNS pinning, chặn metadata IP; package mirror |
| S3-4 | Model Gateway v1: OpenAI-compatible + Anthropic + Bedrock; tenant policy; redaction; failover breaker; relay |
| S3-5 | Hook Engine + registry (`id, fail_mode, profile`) + Claude Code shim → PEP |
| S3-6 | Harness API gRPC (`06` §11) giữa orchestrator và runner (mTLS) |

**Demo:** agent cố đọc secret hoặc gọi domain lạ đều bị chặn; secret scan sandbox sạch.

### S4 (W8–W10) — Multi-adapter, guards, Inbox, working memory → **M2 (H1)**
| Story | Deliverable |
|---|---|
| S4-1 | Codex adapter; **Agent IR** + compiler; cùng một role chạy được trên 2 adapter |
| S4-2 | Capability manifest + **Conformance bench** (PASS/DRIFT/FAIL) nightly |
| S4-3 | Guards: protected paths/config-protection, completion-claim guard, autonomy git guardrails |
| S4-4 | Breakers: stall fingerprint, streak, empty-turn, loop cap |
| S4-5 | **Human Inbox** (question/approval/escalation, SLA, Temporal signal) + **Intervention Logger v1** |
| S4-6 | Working Memory + Task State checkpoint (Memory P0 phần 1) |
| S4-7 | Red-team suite v1 (prompt injection, reward hacking, exfiltration); adversarial agent fixture |
| S4-8 | Model Router v1 (rule-based, explainable) |

**Demo M2:** benchmark "harness-enhanced" chạy trên 30 task, so sánh với baseline; red-team 0 vượt qua.

### S5 (W10–W12) — Spec, risk tier, clarification, evidence store
| Story | Deliverable |
|---|---|
| S5-1 | Schema `work` (specs, versions, AC, amendments) + Spec service API |
| S5-2 | Risk-tier selector (rule twin) + Decision log |
| S5-3 | Product Intelligence v1: discovery & clarification (≤4 câu/vòng, có khuyến nghị), ambiguity score, khám phá code trước khi hỏi. Template PRD/spec **do MSN tự viết** |
| S5-4 | Spec replay test → G1 |
| S5-5 | Schema `evidence` + Evidence store CAS (S3, Object Lock cho T3+), canonical hashing, tamper check |
| S5-6 | Console v0: work item, spec review/approve, inbox |

**Demo:** yêu cầu mơ hồ → agent hỏi đúng điểm → spec có AC → G1 pass.

### S6 (W12–W14) — Gates L2–L3, unknowns, attribution v1
| Story | Deliverable |
|---|---|
| S6-1 | Verification runners L2 (lint/type/static/secret) và L3 (unit/integration/API qua CI ephemeral) → evidence tự động |
| S6-2 | Unknowns + CheckResult `good()`; **unknown ≥ medium chặn Ready**; `skipped/not_run ≠ passed` |
| S6-3 | Proof level do code tính; gates G2/G3; waiver qua approval |
| S6-4 | Independent verifier: sandbox riêng, read-only, khác vendor (T2+) |
| S6-5 | **Failure Attribution v1** (rule layer + differential re-run + taxonomy `06` §6) |
| S6-6 | Repair loop với feedback có cấu trúc; giới hạn theo tier |

**Demo:** bộ plausible-wrong (code trông đúng nhưng sai) bị chặn; lỗi ENV không dẫn tới sửa code.

### S7 (W14–W16) — Visual QA, security, entropy, evidence bundle → **M3 (H2)**
| Story | Deliverable |
|---|---|
| S7-1 | L4 Visual QA: Playwright 3 viewport, DOM assertions, perceptual diff, interaction, a11y floor; finding đo được |
| S7-2 | L5 Security: Semgrep, Trivy, OSV, Gitleaks, ZAP (preview env), Checkov → G4 |
| S7-3 | **Entropy Auditor v1**: test weakening, suppression, config tampering, deps, residue, architecture rules (blocking) + duplication/complexity (warn) |
| S7-4 | Evidence Bundle view + verification ledger (SHA) + coverage ledger/traceability |
| S7-5 | Evidence version → stale propagation cho approvals/gates |
| S7-6 | **Dogfooding bắt đầu** trên repo `aeip` |

**Demo M3:** một feature T2 đi hết luồng, ra evidence bundle `verified`, trả lời được 5 câu hỏi của mục 19.2.

### S8 (W16–W18) — Code intelligence, KG, Memory P0, Memory API
| Story | Deliverable |
|---|---|
| S8-1 | Indexer: Tree-sitter + SCIP + manifest parsers (npm, pip, composer, go, maven); `llms.txt`/project map |
| S8-2 | Schema `kg` + Engineering KG v1 (identity do code tính, containment, dependency) |
| S8-3 | Schema `memory` + **Memory API v1** (`07` §10): write, get, retrieve (exact + BM25 + vector), transition, explain |
| S8-4 | Memory P0: project, repository, architecture, decision, environment (rule extractors từ spec/ADR/IaC/code index) |
| S8-5 | ADR registry + glossary |
| S8-6 | SE-Memory bench scaffolding (M1–M12) |

**Demo:** câu hỏi impact "đổi module auth ảnh hưởng service nào" trả đúng; decision memory có provenance.

### S9 (W18–W20) — Context Engine, retrieval, conflict → **M4**
| Story | Deliverable |
|---|---|
| S9-1 | Context Engine pipeline (`03` §11): profiles, slot budget, progressive disclosure, directory-triggered rules, fidelity ledger, **digest** |
| S9-2 | Memory Requirement Profiles (`07` §7.2) cho 9 role; abstention |
| S9-3 | Hybrid ranking + graph traversal + temporal (`asOf`) |
| S9-4 | **Conflict & authoritative source check** (`07` §7.4) → Unknown khi mâu thuẫn |
| S9-5 | Compaction checkpoint + cold digest; context size telemetry |
| S9-6 | Shadow/inject mode + usage log + feedback API |

**Demo M4:** SE-Memory M1, M4, M6, M7 pass; số token mỗi task giảm so với M2.

### S10 (W20–W22) — Episodic/failure memory, evidence graph, Tool Gateway
| Story | Deliverable |
|---|---|
| S10-1 | Memory Writer: capture từ hooks → extraction (rule + constrained LLM chỉ tạo candidate) → classification → value filter |
| S10-2 | Episodic, failure và negative memory; failure signature lookup nối vào Failure Attribution |
| S10-3 | Execution Evidence Graph + anchors; truy ngược từ API lỗi tới change, agent, ADR, test, release |
| S10-4 | Tool Registry (ToolSpec + Effects → policy), Capability Router, Backend Router (final/retryable, hint, deadline, attempts trail) |
| S10-5 | Health Monitor (fingerprint, freshness, regression, half-open breaker) |

**Demo:** lỗi migration lặp lại được xử lý nhờ failure memory (SE-Memory M3); permission denied không bao giờ fallback.

### S11 (W22–W24) — Procedural/shared memory, governance, connectors → **M5**
| Story | Deliverable |
|---|---|
| S11-1 | Repo `msn-skills` + skills index; router skill + token cap + description-hook CI; ký số |
| S11-2 | Shared multi-agent memory với RBAC theo role/domain; cross-agent consistency trace |
| S11-3 | Memory governance: retention, forget/erasure (mọi store, kể cả cache), revalidation khi nguồn đổi, classification, ZDR routing |
| S11-4 | Connectors: GitHub/GitLab App, Jira, CI, Playwright, DB read-only, AWS STS, MCP (ký + allowlist) |
| S11-5 | Resource governor + ownership ledger + GC |
| S11-6 | Pilot onboarding kit (runbook, policy profile, isolation checklist) |

**Demo M5:** khách hàng pilot chạy 10 work item T ≤ T2. SE-Memory M5, M7, M11 pass.

### S12 (W24–W26) — Consolidation, memory evaluation, documentation engineering
| Story | Deliverable |
|---|---|
| S12-1 | **Consolidation Engine** (`07` §8): cluster, link, pattern, validate, propose (PR vào `msn-skills`) |
| S12-2 | Memory Evaluation pipeline: các metric ở `07` §11.1 + dashboard; SE-Memory M1–M12 nightly |
| S12-3 | Evidence withdrawal → auto-retire; poisoning defence test (M12) |
| S12-4 | Documentation skills (C4, sequence, ERD, deployment, trust boundary) sinh từ KG; measured verifier |
| S12-5 | Docs-sync drift linter + gate GD |

**Demo:** pattern "large DB migration" được đề xuất thành playbook kèm evidence uplift.

### S13 (W26–W28) — Decision plane, multi-agent, attribution v2
| Story | Deliverable |
|---|---|
| S13-1 | Decision Plane: judgment points (risk, model tier, triage, memory admission, needs-human) với rule twin + closed-question judge + off/shadow/active |
| S13-2 | Failure Attribution v2 (judge ở chế độ shadow, sau đó active) + attribution accuracy dashboard |
| S13-3 | Multi-agent fan-out: contract-first gate, worktree/branch per task, merge coordinator, conflict task |
| S13-4 | Planning consensus (planner/architect/critic) + pre-mortem cho T3/T4 |
| S13-5 | Gemini adapter (hoặc adapter thứ 3 theo nhu cầu) + conformance |
| S13-6 | Entropy trend dashboard (KPI Technical Debt Introduced) |

**Demo:** feature T3 chia 4 task song song (architect → backend/frontend → QA), merge sạch, có evidence.

### S14 (W28–W30) — Evaluation service, Loop C, adaptive memory → **M6 (H3)**
| Story | Deliverable |
|---|---|
| S14-1 | Evaluation service: 100-task benchmark, pass@k và pass^k, 3 cấu hình, sealed evaluator, nightly trên staging |
| S14-2 | **Loop C**: candidate (prompt, skill, harness config, router weights, memory profile) → shadow → held-out → approval → adopt có version → rollback |
| S14-3 | Model Router v2 (học từ evidence, chạy shadow) |
| S14-4 | Adaptive memory: learning và strategic memory; judgment points `should_retrieve` / `consolidation_trigger` (shadow) |
| S14-5 | Skill-gap telemetry → backlog |
| S14-6 | Đánh giá ngưỡng KG → quyết định graph DB (ADR) |

**Demo M6:** ít nhất một thay đổi (skill hoặc config) được adopt qua Loop C và có uplift đo được; harness đạt tiêu chí H3.

### S15 (W30–W32) — Multi-tenant hardening, DR, pen-test
| Story | Deliverable |
|---|---|
| S15-1 | Template dedicated cell; KMS per tenant; data residency routing |
| S15-2 | DR drill: restore PITR, Temporal recovery, resume task không trùng side effect |
| S15-3 | Pen-test bên thứ ba + fix critical/high |
| S15-4 | SOC 2 readiness: control mapping, evidence thu thập tự động |
| S15-5 | Scheduler RRULE (dependency update, nightly audit) |
| S15-6 | Load test: 50 task đồng thời/tenant, 500/cell |

### S16 (W32–W34) — GA hardening, runbooks, launch → **M7**
| Story | Deliverable |
|---|---|
| S16-1 | Console GA: KPI dashboard, evidence explorer, traceability, memory admin, inbox; **headless parity test** |
| S16-2 | Runbooks: incident, DR, tenant onboarding/offboarding, key rotation, model provider outage |
| S16-3 | Tài liệu người dùng và tài liệu tích hợp; API reference sinh từ contracts |
| S16-4 | Benchmark GA cuối cùng + báo cáo KPI |
| S16-5 | Go/No-go review (ARB + Security + Product) |

## 5. Chiến lược kiểm thử

| Lớp test | Mục tiêu | Chạy khi |
|---|---|---|
| Unit | Logic module, state machine, policy rules | Mỗi PR |
| Contract | API, event, gRPC, Agent IR schema | Mỗi PR |
| Integration | DB (RLS), Temporal workflows, outbox, Memory API | Mỗi PR (testcontainers) |
| Cross-tenant suite | Không rò rỉ ở DB, S3, vector, KG, cache, log | Mỗi PR |
| Adversarial / red-team | Prompt injection, reward hacking, exfiltration, fake completion, memory poisoning | Nightly + trước release |
| Plausible-wrong fixtures | Verification không false-pass | Nightly |
| Chaos | Kill worker/runner, mất provider, mất backend tool | Weekly (staging) |
| Conformance bench | Adapter DRIFT | Nightly |
| Benchmark (100 task + SE-Memory) | KPI, regression | Nightly (staging); bắt buộc trước khi promote AEIP |
| Replay | Tái chạy session lịch sử với model mock để test regression của harness | Mỗi thay đổi harness-core |

## 6. CI/CD
```mermaid
flowchart LR
  PR["PR"] --> L["lint + typecheck + boundaries"] --> U["unit + contract"] --> I["integration + cross-tenant"]
  I --> SEC["Semgrep · OSV · Gitleaks · Checkov · license"] --> B["build images + SBOM + cosign"]
  B --> M["merge queue → main"] --> DEV["Argo CD → dev"]
  DEV --> STG["staging: e2e + red-team + benchmark subset"]
  STG --> GATE{"KPI ≥ baseline & 0 critical?"}
  GATE -- yes --> PROD["prod canary (Argo Rollouts) → full"]
  GATE -- no --> STOP["block + report"]
```
Chính AEIP phải pass benchmark trước khi promote lên prod. Đây là cách dogfooding Gate G5.

## 7. Definition of Done

| Cấp | DoD |
|---|---|
| **Story** | Code + test (unit/integration) xanh; contract cập nhật; policy test (nếu có); OTel; docs/ADR cập nhật; review; story T1+ có evidence bundle khi dogfooding (từ S7) |
| **Epic** | Acceptance của epic được demo; KPI liên quan đo được; runbook (nếu là thành phần vận hành); threat model cập nhật |
| **Milestone** | Tiêu chí ở §1 đạt trên benchmark; báo cáo so sánh với milestone trước; ARB sign-off |
| **GA** | §9 đạt; pen-test không còn critical/high mở; DR drill pass; SOC 2 readiness |

## 8. Đội ngũ & ownership

| Stream | Subsystem | Vai trò | S0–S7 | S8–S16 |
|---|---|---|---|---|
| Platform Core | S3, X1 (event/audit/budget), Inbox, API | Tech lead + 2 BE | 3 | 3 |
| Runtime & Security | S5 Harness, S6 Policy, S7 Sandbox/brokers, Model Gateway | 2 BE/SRE (1 security) | 2 | 2 |
| Quality & Evidence | S2 Spec, S13 Verification, Entropy, Attribution, Docs eng. | 1 BE + 1 QA automation | 2 | 2 |
| Knowledge | S8 Memory, S9 Context, S11 KG, indexer | 1–2 BE/ML | 1 | 2–3 |
| Product & UX | S1 Product Intelligence, Console | 1 FE + 1 PM/BA | 2 | 2 |
| Evaluation | X2 benchmark, Loop C, SE-Memory bench | 1 (kiêm từ Quality ở S0–S7) | 0.5 | 1 |

**RACI rút gọn:**
- CTO/Head of Engineering: Accountable cho ADR và Go/No-go.
- Tech lead của từng stream: Responsible.
- Security: Consulted cho mọi thay đổi S6, S7 và connector.
- Product: Consulted cho S1, S2 và Console.

**Nghi thức:**
- ARB hằng tuần.
- Demo cuối sprint.
- Báo cáo benchmark sau mỗi milestone.

## 9. KPI (north-star và GA targets)

| # | KPI | Định nghĩa | Mục tiêu GA |
|---|---|---|---|
| 1 | Task Completion Rate | % task agent báo hoàn thành | Theo dõi (không phải mục tiêu chính) |
| 2 | **Verified Success Rate** | % task qua mọi gate, có evidence đủ proof level | ≥ baseline +40% tương đối |
| 3 | Human Intervention Rate | Số intervention / task (theo nguyên nhân) | ↓ 40% so với baseline |
| 4 | Recovery Success Rate | % lỗi recoverable được tự phục hồi đúng class | ≥ 80% |
| 5 | Regression Rate | % task gây regression phát hiện sau merge | ↓ 50% |
| 6 | **Cost per Verified Task** | Tổng chi phí (LLM + sandbox + CI) / verified task | ↓ 30% so với M2 |
| 7 | Time to Verified Completion | Từ ready đến verified (p50/p90) | Theo dõi, ↓ qua mỗi milestone |
| 8 | Technical Debt Introduced | Entropy warnings tích lũy / task, blocking = 0 | Không tăng qua các milestone |
| + | pass^3 / pass@1 | Độ ổn định | ≥ 0.8 |
| + | Resume success | Sau kill/timeout | ≥ 99% |
| + | Evidence completeness (T1+) | | ≥ 95% |
| + | Memory Utility / Staleness / Isolation | `07` §11.1 | Uplift > 0 có ý nghĩa; staleness < 5%; isolation = 0 |
| + | Severe security violation | | 0 |

Hai chỉ số cần phân biệt rõ: **Task Completion Rate** (agent tự báo) và **Verified Success Rate** (đã xác minh độc lập). Dashboard luôn hiển thị cả hai cạnh nhau.

## 10. Rủi ro build & giảm thiểu
| Rủi ro | Giảm thiểu |
|---|---|
| Phạm vi quá lớn so với đội | Ưu tiên P0 theo milestone; P2 (adaptive memory, graph DB, adapter thứ 3) có thể lùi sau GA |
| Vendor harness thay đổi hành vi | Conformance bench nightly; adapter mỏng; Agent IR |
| microVM khó vận hành sớm | Managed sandbox cho pilot; Kata cho prod từ S15 |
| Chi phí LLM khi benchmark nightly | Subset nightly + full weekly; cache; model tiering |
| Memory gây hại (sai, cũ, đầu độc) | Shadow trước khi inject, authoritative check, abstention, auto-retire, M12 test |
| Paper/nguồn nghiên cứu 2026 chưa xác minh | Backlog đọc ở S0–S2; ADR-012/013 chỉ chốt sau khi đọc bản gốc |
| License (AGPL/NC-SA) | Clean-room, license scan CI, legal sign-off S0 |
| Thiếu người duyệt (HITL bottleneck) | Risk tier tỷ lệ; batch approval T0–T1; SLA và escalation |

## 11. Việc làm ngay (tuần đầu tiên)
1. Chốt đội, owner stream, lịch ARB và demo.
2. Khởi tạo repo `aeip` + `msn-skills`; template ADR, PR, issue.
3. Legal: xác nhận chính sách cho Easy-Vibe và ARTEX.
4. Bắt đầu S0-1 (capability map) và S0-5 (30 benchmark task).
5. Phân công đọc 5 paper Harness và 7 tài liệu Memory (`06` §12, `07` §15) → tóm tắt cho ADR-012 và ADR-013.
6. Đặt lịch họp ARB để chốt ADR-001 (modular monolith), ADR-002 (Temporal), ADR-005 (microVM).
