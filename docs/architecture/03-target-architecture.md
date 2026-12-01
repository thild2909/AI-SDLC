# 03 — Kiến trúc đích MSN AEIP v2.0

> Kiến trúc tham chiếu (logical) sau khi review và cải tiến. Đây là "nguồn sự thật" cho danh sách subsystem, contract và state model. Các ID pattern (EV*, OG*, OM*, EC*, DD*, CA*, AR*, AX*) tham chiếu `01-repo-analysis.md`; ID gap (H*, V*, M*, O*, I*) tham chiếu `02-architecture-review.md`.

## 1. Nguyên tắc kiến trúc

| # | Nguyên tắc | Cách enforce |
|---|---|---|
| A1 | **Model-agnostic, harness-agnostic** | Executor contract + capability manifest + Agent IR; không business logic nào gọi trực tiếp API vendor |
| A2 | **Policy bằng code, không bằng prompt** | Mọi rule có checker/policy có test 2 chiều (DD9); prompt chỉ mang tính hướng dẫn |
| A3 | **Evidence-first** | Không trạng thái "passed/verified/done" nào không trỏ tới evidence content-addressed |
| A4 | **Fail-closed tại biên an toàn** | Tool call, request, egress, sandbox start, memory admission: lỗi = DENY |
| A5 | **Untrusted by default** | Tool output, web, repo content, issue, memory recall = data có tag, không là instruction |
| A6 | **Tenant isolation xuyên suốt** | `tenant_id` ở mọi bảng/khóa/index/log; RLS; khóa KMS riêng |
| A7 | **Durable & recoverable** | Mọi chuyển trạng thái là event bền; lease + fencing; idempotency key cho side effect |
| A8 | **Risk-proportional process** | Risk tier quyết định độ nặng quy trình — không áp quy trình nặng cho việc nhỏ |
| A9 | **Governed learning** | Học = đề xuất; chỉ benchmark/evidence + phê duyệt mới promote |
| A10 | **Incremental & measurable** | Mỗi capability có KPI và benchmark trước/sau |

## 2. Danh mục subsystem (nguồn sự thật duy nhất)

**13 subsystem logic + 2 lớp xuyên suốt.** Logical ≠ physical: Phase 1–3 triển khai dưới dạng *modular monolith* + worker pool (xem `04`).

| # | Subsystem | Trách nhiệm duy nhất | Pattern nguồn chính |
|---|---|---|---|
| S1 | **Product Intelligence** | Hiểu cần xây gì: discovery, clarification, ambiguity scoring, PRD | EV1/2/6/10, OM2, EC12 |
| S2 | **Spec & Traceability** *(mới)* | Spec có version, acceptance ID, amendment ledger, ma trận traceability, phát hiện drift | EV3, OM3, DD5 |
| S3 | **Orchestration** | Ai làm gì, khi nào: task graph, scheduler, lease, budget, fan-out/join | OM1, AX7, EV7/8/9 |
| S4 | **Decision Plane** *(mới)* | Quyết định mờ (routing, triage, risk, ambiguity) có rule twin + shadow rollout | OM7, AX9 |
| S5 | **Meta-Harness & Runtime** | Cách agent thực thi: adapter, model router, hook engine, state/checkpoint, breakers | OG1–3, EC1/2, CA8/9 |
| S6 | **Policy Engine** *(tách riêng)* | ALLOW/ASK/DENY tại mọi phase; RBAC/ABAC; risk score; intent anchoring | OG4–7, EC3, AX9, CA4 |
| S7 | **Sandbox, Secrets & Egress Broker** *(mới)* | Môi trường cô lập, credential proxy, egress allowlist, model relay | OG8, EC5, AX10 |
| S8 | **Memory Engine** | Lưu & học từ kinh nghiệm: A Project Knowledge · B Execution Experience · C Engineering Skill | AX5/12, EC6/7 |
| S9 | **Context Engine** | Lắp ghép đúng thông tin cho từng bước, có ngân sách, digest, provenance | EC8, DD1, OM11, AX13, CA5 |
| S10 | **Universal Tool Gateway** | Năng lực bên ngoài theo capability, effects, fallback, health | CA4/5, AR1–9 |
| S11 | **Knowledge Graph** | Engineering KG + Execution Evidence Graph + anchor | AX1, DD5 |
| S12 | **Engineering & Execution** | Code, test, build, deploy, infra trong sandbox; worktree; merge coordinator | OM12 |
| S13 | **Verification & Evidence** | Chứng minh: pyramid 6 tầng, evidence store CAS, unknowns, gates, conformance bench | CA1/2/7, AX2–4/11, OM8, OG2 |
| X1 | **Governance & Observability** *(xuyên suốt)* | Audit, cost/budget, approvals, ownership ledger, OTel, compliance | OG7, AR7, AX8 |
| X2 | **Evaluation & Self-improvement** *(xuyên suốt, mới)* | Benchmark, pass@k/pass^k, held-out adoption (Loop C), sealed evaluator | AX6, EC10/11, OM13 |
| — | **Human Inbox (HITL)** *(service dùng chung của X1)* | Câu hỏi, approval, escalation, SLA; approval → evidence | OG10 |
| — | **Documentation Engineering** *(skill pack trên S12/S13)* | Diagram/ADR/API docs, docs-sync, doc quality gate | DD1–9 |

### 2.1. Sơ đồ logic

```mermaid
flowchart TB
  subgraph EXP["Experience Layer"]
    UI["Web Console (Next.js)"]
    API["Public API / CLI / MCP"]
    INBOX["Human Inbox (HITL)"]
  end

  subgraph CP["CONTROL PLANE (trusted, không chạy code agent)"]
    PI["S1 Product Intelligence"]
    SPEC["S2 Spec & Traceability"]
    ORCH["S3 Orchestration (Temporal workflows)"]
    DEC["S4 Decision Plane"]
    POL["S6 Policy Engine"]
    MEM["S8 Memory Engine"]
    CTX["S9 Context Engine"]
    KG["S11 Knowledge Graph"]
    VER["S13 Verification & Evidence"]
    EVAL["X2 Evaluation & Self-improvement"]
  end

  subgraph EP["EXECUTION PLANE (untrusted, cô lập)"]
    HAR["S5 Meta-Harness Runner"]
    ADP["Agent Adapters: Claude Code · Codex · Gemini · Custom"]
    SBX["S7 Sandbox (microVM per task)"]
    TGW["S10 Tool Gateway connectors"]
    EXE["S12 Build/Test/Deploy runners"]
  end

  subgraph BRK["S7 BROKERS (biên giới)"]
    CRED["Credential Proxy"]
    EGR["Egress Proxy (allowlist)"]
    MGW["Model Gateway / Relay"]
  end

  subgraph X["X1 Governance & Observability"]
    AUD["Audit (hash-chain, WORM)"]
    OTEL["OTel traces/metrics/logs"]
    COST["Budget & Cost"]
  end

  UI & API --> PI --> SPEC --> ORCH
  ORCH <--> DEC
  ORCH -->|"Execute T-101 as Developer"| HAR
  HAR --> CTX --> MEM & KG
  HAR --> ADP --> SBX
  SBX --> TGW --> EGR
  SBX --> MGW
  TGW --> CRED
  HAR -. "mọi phase" .-> POL
  TGW -. check .-> POL
  ORCH --> VER --> EXE
  VER --> KG
  VER --> MEM
  ORCH --> INBOX
  EVAL --> HAR & MEM & DEC
  CP & EP --> OTEL & AUD & COST
```

### 2.2. Ranh giới trách nhiệm (ai KHÔNG được làm gì)

| Thành phần | Không được |
|---|---|
| Orchestrator | Chọn model/tool/sandbox cụ thể (việc của Harness); đánh dấu Completed khi gate chưa pass |
| Harness | Tự quyết quyền (hỏi Policy Engine); ghi memory approved (chỉ tạo candidate) |
| Agent (LLM) | Tự cấp quyền; tự đặt trạng thái task; sửa protected paths; đọc secret thật |
| Tool Gateway | Fallback khi lỗi là `PERMISSION_DENIED`/`NEED_LOGIN`/`POLICY_DENY`; fallback sang backend có security posture thấp hơn |
| Verifier | Dùng cùng model/vendor với builder (tier ≥ T2); chỉ dựa LLM để kết luận pass |
| Memory Engine | Promote memory không có evidence; học từ run đa tenant |
| Self-improvement | Sửa evaluator, safety gate, benchmark held-out |

## 3. Từ vựng chung (shared vocabulary)

### 3.1. Risk tier (EV1, O1)

| Tier | Ví dụ | Artifact bắt buộc | Gate | Reviewer | Autonomy tối đa |
|---|---|---|---|---|---|
| **T0** Trivial | typo, docs nhỏ | task note | G2 | 0 (auto) | L3 |
| **T1** Small | bugfix 1 module | mini-spec + AC | G1–G3 | 1 (agent verifier) | L2 |
| **T2** Standard | feature cross-module | spec + plan + tasks + ADR (nếu có quyết định) | G1–G5 | verifier khác vendor + 1 human | L2 |
| **T3** Sensitive | auth, payment, PII, migration | + threat model + pre-mortem + rollback plan | G0–G6 | consensus planner/architect/critic + 2 human | L1–L2 |
| **T4** Critical | production data, compliance (fintech/healthcare) | + compliance mapping + DR test | G0–G6 + CAB | security + domain owner | L1 |

Risk tier do **Decision Plane** đề xuất (rule twin: path nhạy cảm, keyword, số module bị ảnh hưởng từ KG) và có thể bị con người nâng/hạ (ghi audit).

### 3.2. Autonomy level (O4)

| Level | Agent được phép |
|---|---|
| L0 | Chỉ đề xuất (read-only, SE0) |
| L1 | Sửa trong sandbox, không push |
| L2 | Mở PR / push branch riêng |
| L3 | Merge vào nhánh non-prod, deploy dev/staging |
| L4 | Deploy production qua gate + approval (không bao giờ tự động hoàn toàn với T3/T4) |

### 3.3. Side-effect class (H3) – dùng chung cho Tool, Policy, Node, Evidence

| Class | Nghĩa | Ví dụ | Mặc định policy |
|---|---|---|---|
| SE0 | Read-only | đọc file, search code | ALLOW trong scope |
| SE1 | Ghi cục bộ có thể hoàn tác | sửa file trong worktree sandbox | ALLOW |
| SE2 | Ghi chia sẻ có thể hoàn tác | push branch, tạo PR, comment issue | ALLOW theo autonomy ≥ L2 |
| SE3 | Ghi khó hoàn tác / ảnh hưởng người khác | merge, migration DB, deploy | ASK (approval) |
| SE4 | Không hoàn tác / kinh tế / bên ngoài tổ chức | deploy prod, gửi email khách, xóa dữ liệu, thanh toán | ASK + 2-person rule |

### 3.4. Proof level (V4) – do code tính

| Level | Evidence tối thiểu |
|---|---|
| P0 Asserted | Chỉ có khẳng định của agent/LLM |
| P1 Static | lint, typecheck, static analysis, review |
| P2 Unit | unit test liên kết tới AC |
| P3 Reproduced | integration / API / E2E / visual test tái hiện hành vi trong AC |
| P4 Production | canary/telemetry/smoke production xác nhận |

Gate yêu cầu proof level tối thiểu theo tier (T1 ≥ P2, T2 ≥ P3, T3/T4 ≥ P3 + security evidence, release T3/T4 ≥ P4 sau deploy).

### 3.5. Trust level của nội dung

`system` (policy MSN) > `approved` (spec/ADR/memory approved) > `internal` (code repo, CI output) > `untrusted` (web, issue, README bên thứ ba, tool output chứa nội dung mục tiêu, memory candidate). Context Engine đóng khung `untrusted` bằng **nonce-tagged envelope** (AX10).

## 4. S1 + S2 — Product Intelligence & Spec/Traceability

### 4.1. Luồng
```mermaid
flowchart LR
  R[Request] --> T[Risk tier sơ bộ]
  T --> D{Tier ≥ T2?}
  D -- No --> MS[Mini-spec + AC]
  D -- Yes --> DIS[Discovery: JTBD, user, workflow, outcome]
  DIS --> G[Grill/Clarify ≤4 câu/vòng, mỗi câu có khuyến nghị]
  G --> AS{Ambiguity score ≤ ngưỡng tier?}
  AS -- No --> G
  AS -- Yes --> SP[Spec 4 lớp + non-goals + open questions]
  SP --> RP[Fresh-session replay test]
  RP --> G1{Gate G1 Spec Ready}
  MS --> G1
  G1 --> PLAN[Plan + Tasks]
```
- Codebase được khám phá (KG + code index) **trước khi hỏi người** (OM2).
- Brownfield: **spec-miner** trích requirement/invariant từ code hiện có (EC12).

### 4.2. Spec schema (rút gọn)
```yaml
spec_id: SPEC-142
version: 3
lifecycle_mode: spec-anchored   # spec-first | spec-anchored | spec-as-source
risk_tier: T2
goal: "..."
non_goals: ["..."]
behaviors:
  - id: BHV-1
    ears: "WHEN user submits valid credentials THE SYSTEM SHALL issue a session within 500ms"
rules: ["..."]
acceptance_criteria:
  - id: AC-01
    given: "..."; when: "..."; then: "..."
    verification_methods: [api_test, e2e]   # khai báo trước cách chứng minh
    min_proof_level: P3
open_questions: [{id: OQ-1, owner: "PO", blocking: true}]
amendments:            # OM3 – lịch sử sửa tiêu chí, giữ nguyên văn
  - {ac: AC-01, from_version: 2, reason: "...", approved_by: "...", at: "..."}
owners: {product: "...", tech: "..."}
links: {adr: [ADR-12], epics: [EP-3]}
```

### 4.3. Traceability matrix (coverage ledger)
`Requirement/AC × {Task, Commit, Test, Evidence, Approval, Release}`. Ô trống = **unexamined** (V6). Spec drift: commit chạm component gắn với AC mà spec không đổi → tạo *drift finding* (M10).

## 5. S3 Orchestration + S4 Decision Plane

### 5.1. Task graph (OM1)
```ts
type NodeKind = 'agent' | 'command' | 'human_approval' | 'join' | 'verification';
type EffectPolicy =
  | { kind: 'side_effect_free' }
  | { kind: 'idempotent'; keyTemplate: string }
  | { kind: 'reconcile'; reconcilerId: string };   // kiểm tra trạng thái thật trước khi làm lại

interface TaskNode {
  id: string;                 // T-101
  kind: NodeKind;
  role?: string;              // developer, qa, architect...
  inputs: ArtifactRef[];
  outputContract: JsonSchemaRef;
  dependsOn: string[];
  sideEffectClass: 'SE0'|'SE1'|'SE2'|'SE3'|'SE4';
  effectPolicy: EffectPolicy;
  acceptanceRefs: string[];   // AC-01...
  budget: { tokens: number; usd: number; wallClockSec: number; toolCalls: number };
  retry: { maxAttempts: number; backoff: 'exp_jitter' };
  ownership: { paths: string[] };   // file ownership, chống 2 agent sửa cùng file (EV7)
}
interface WorkflowDescriptor {      // niêm phong: hash bất biến sau khi duyệt
  workflowId: string; specVersion: number; nodes: TaskNode[];
  edges: { from: string; to: string; kind: 'fixed'|'conditional'|'fan_out'; condition?: string }[];
  profileHash: string;
}
```
- **Scheduler**: chọn node từ *task frontier* (dependency đã xong, ownership không xung đột); priority ≠ readiness.
- **Contract-first gate** (O6): node fan-out chỉ chạy khi `outputContract` của node architecture/API đã `approved`.
- **Lease + fencing token** (H10): worker claim node → `lease_id, fencing_token, heartbeat 30s, TTL 90s`; mọi ghi side effect mang fencing token; token cũ bị từ chối.
- **Budget phân cấp** (AX8): tenant → project → work item → task → agent run; dự trữ 10% cho wrap-up (ghi checkpoint, tóm tắt, evidence).
- **Planning consensus** (OM4) cho T3/T4: planner → architect → critic, tối đa 3 vòng, kèm pre-mortem.

### 5.2. Decision Plane (O3)
Mỗi *judgment point* (`risk_tier`, `model_tier`, `ambiguity_score`, `finding_triage`, `memory_admission`, `fallback_allowed`, `needs_human`) có:
- **Rule twin** (deterministic, luôn chạy, là fallback).
- **Model judge** dạng *closed-question*: model trả lời bộ câu hỏi cố định có kiểu; **code** tổng hợp ra quyết định (AX9).
- Rollout: `off → shadow` (ghi cả hai, dùng rule) `→ active` (dùng model, rule làm guard) — chỉ promote khi bảng so sánh shadow đạt ngưỡng agreement/uplift (X2).
- Mỗi quyết định ghi `decided_by ∈ {rule, model, human, system}` + reasons.

## 6. State model thống nhất (giải quyết C2)

### 6.1. Work Item (feature/bug/spec) lifecycle
```mermaid
stateDiagram-v2
  [*] --> Intake
  Intake --> Discovery
  Discovery --> Clarifying
  Clarifying --> Specified: G1 pass
  Clarifying --> Rejected
  Specified --> Planned: plan approved
  Planned --> InProgress
  InProgress --> Verifying
  Verifying --> InProgress: needs fix
  Verifying --> AwaitingApproval
  AwaitingApproval --> Releasing: approved
  AwaitingApproval --> InProgress: changes requested
  Releasing --> Done: G6 pass + evidence
  Releasing --> RolledBack
  RolledBack --> InProgress
  Done --> [*]
  Intake --> Cancelled
  InProgress --> Cancelled
```

### 6.2. Task execution lifecycle (node trong graph)
```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Ready: deps done & frontier
  Ready --> Leased: worker claim (fencing token)
  Leased --> Running
  Running --> Paused: needs_input / approval / budget ASK
  Paused --> Running: answered (Inbox)
  Running --> Checkpointed: periodic / pre-compaction
  Checkpointed --> Running
  Running --> Verifying: completion claim passes guard
  Verifying --> NeedsFix: gate fail (repair loop ≤ N)
  NeedsFix --> Running
  Verifying --> Completed: gate pass (set by Orchestrator only)
  Running --> Recovering: worker lost / lease expired
  Recovering --> Leased: reconcile + new token
  Running --> Failed: non-retryable / budget exhausted
  NeedsFix --> Escalated: repair limit / stall breaker
  Paused --> Escalated: SLA timeout
  Escalated --> Ready: human decision
  Escalated --> Cancelled
  Failed --> [*]
  Completed --> [*]
  Cancelled --> [*]
```
Mỗi transition = 1 durable event (`task.state_changed`) có `idempotency_key`, `fencing_token`, `causation_id`.

### 6.3. Trạng thái trực giao (V3)
| Trục | Giá trị | Ai đặt |
|---|---|---|
| `verification_status` | unverified · verifying · verified · failed · stale | Verification (code) |
| `proof_level` | P0–P4 | Tính từ evidence |
| `disposition` (finding) | open · accepted · false_positive · duplicate · risk_accepted · fixed | Con người / rule |
| `publication_state` | draft · published · superseded | Docs/Release |
| `retest` | none · pending · reproduced · fixed · inconclusive | Verification |

## 7. S5 Meta-Harness & Runtime

> Thiết kế production chi tiết, gồm 11 trách nhiệm, Failure Attribution, Entropy Auditor, Intervention Logger, maturity H0–H3 và Harness API, nằm ở **`06-harness-reference-architecture.md`**.

### 7.1. Thành phần (12)
1. **Agent Adapter** – Claude Code, Codex, Gemini CLI, custom (Executor contract).
2. **Capability Manifest & Conformance Bench** (H4).
3. **Model Router** – tier theo vai trò/độ khó/cost/latency/data policy; explainable; escalation (OM6).
4. **Context Loader** – nhận *Context Package* từ S9, giao theo `instructionDelivery` của adapter.
5. **Hook Engine** – event taxonomy trung lập (§7.3).
6. **Tool Executor** – proxy mọi tool call sang S10.
7. **Policy Enforcement Point** – gọi S6 tại mọi phase.
8. **Sandbox Client** – yêu cầu sandbox từ S7, attestation bắt buộc.
9. **State Manager** – plan journal append-only (OG9), checkpoint, resume, lease.
10. **Breakers** – stall fingerprint, streak, empty-turn, loop cap, budget (H6).
11. **Completion Guard** – chặn fake completion (H7).
12. **Observability** – OTel GenAI spans, replay.

### 7.2. Executor contract (thay `AgentHarness` – C5)
```ts
interface HarnessCapabilities {
  integrationMode: 'sdk' | 'cli_subprocess' | 'acp' | 'native_server';
  instructionDelivery: 'per_turn' | 'session_snapshot' | 'startup_additive' | 'first_user_prefix';
  resume: 'warm' | 'cold_only' | 'none';
  steering: boolean;            // nhận message giữa turn
  elicitation: 'hook' | 'jsonrpc' | 'none';
  compaction: 'native' | 'external' | 'none';
  subAgents: boolean;
  maxContextTokens: number;
  toolHookCoverage: 'all_tools' | 'partial';   // native tool có đi qua PreToolUse không
}

type ExecutorEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call_request'; callId: string; capability: string; args: unknown }
  | { type: 'tool_call_complete'; callId: string; resultRef: string; status: ToolStatus }
  | { type: 'compaction_started' | 'compaction_complete'; checkpointRef?: string }
  | { type: 'subagent_started' | 'subagent_completed'; agentRunId: string }
  | { type: 'needs_input'; question: InboxQuestion }
  | { type: 'completion_claim'; summary: string; evidenceRefs: string[] }
  | { type: 'usage'; tokensIn: number; tokensOut: number; usd: number }
  | { type: 'turn_complete' | 'turn_cancelled' }
  | { type: 'error'; code: ErrorCode; retryable: boolean };

interface AgentExecutor {
  readonly id: string;                         // 'claude-code@2.x'
  capabilities(): HarnessCapabilities;
  start(session: SessionSpec): Promise<SessionHandle>;      // SessionSpec gồm sandboxRef, contextPackageRef, policyProfile, budget
  runTurn(h: SessionHandle, input: TurnInput): AsyncIterable<ExecutorEvent>;
  steer?(h: SessionHandle, message: string): Promise<void>;
  checkpoint(h: SessionHandle): Promise<CheckpointRef>;
  resume(ref: CheckpointRef): Promise<SessionHandle>;
  terminate(h: SessionHandle, cause: string): Promise<void>;
}
```
Agent được định nghĩa bằng **Agent IR** (EC1) độc lập vendor: `role, goals, allowed_capabilities, denied_capabilities, output_schema, completion_criteria, model_tier_hint, skills[]` → compiler sinh cấu hình riêng cho từng adapter.

### 7.3. Hook event taxonomy (trung lập vendor)

| Event | Fail mode | Xử lý chuẩn của MSN |
|---|---|---|
| `session.start` | closed | Xác thực tenant/project, attest sandbox, nạp policy profile |
| `agent.start` *(mới, H5)* | closed | Policy phase AGENT_START: role, autonomy, intent anchor = spec/task |
| `task.start` | closed | Nạp context package, AC, budget |
| `tool.before` | **closed** | Policy TOOL_CALL (effects, scope, risk, intent) |
| `tool.after` | open | Chuẩn hóa output, tag trust, ghi trace, cập nhật state/risk score |
| `file.before_write` | closed | Protected paths (config lint/CI/test/evaluator – H8), ownership |
| `file.after_write` | open | Ghi code change → Evidence Graph |
| `test.after` | open | Thu evidence test |
| `llm.before` / `llm.after` | closed / open | Redaction PII, model allowlist, budget |
| `compaction.before` | closed | Checkpoint + fidelity ledger |
| `completion.claim` | **closed** | Completion guard: TODO/stub/skip/check chưa chạy → từ chối |
| `error` | open | Phân loại lỗi, chẩn đoán, quyết định retry/fallback/escalate |
| `session.pause` / `session.end` | open | Checkpoint; trích memory **candidate** |

Mỗi hook đăng ký trong **Hook Registry**: `id, version, events, fail_mode, profile(minimal|standard|strict), owner, timeout_ms` (EC2). Hook native của vendor (Claude Code PreToolUse…) chỉ là **shim** gọi về Policy Engine trung tâm (Omnigent pattern).

## 8. S6 Policy Engine & S7 Sandbox/Secrets/Egress

### 8.1. Policy pipeline
- **Phases:** `REQUEST, AGENT_START, LLM_REQUEST, LLM_RESPONSE, TOOL_CALL, TOOL_RESULT, RESPONSE, MEMORY_WRITE, EGRESS`.
- **Fail-closed phases:** `REQUEST, AGENT_START, TOOL_CALL, MEMORY_WRITE, EGRESS`.
- **Scope (thứ tự đánh giá):** platform → tenant → project → agent role → session. DENY ở bất kỳ tầng nào là chốt.
- **Verdict:** `ALLOW | ASK | DENY | TRANSFORM` (redact) + `labels` + `state_updates` (giữ lại đến khi ASK được duyệt).
- **Ngôn ngữ:** OPA/Rego (authorization tổ chức, RBAC/ABAC) · CEL (phase policy nội tuyến, nhanh) · TS function (logic phức tạp) · closed-question LLM judge (chỉ như *input*, code quyết định).
- **Policy suy ra từ Effects** (CA4): tool khai báo effects → mặc định policy theo SE class & autonomy; admin chỉ override ngoại lệ.
- **Shell:** lệnh ghép (`&&`, `;`, `|`, subshell) không thừa hưởng allow của lệnh con (AX9); parse argv trước khi so khớp.
- **Risk score phiên** cộng dồn (file nhạy cảm, blast radius, egress mới, thất bại policy) → vượt ngưỡng = ASK.
- **Guardrail theo autonomy** (OM10): ví dụ L1 chặn `git push`, `reset --hard`, `clean -f`, xóa branch.

### 8.2. Sandbox, secrets, egress
```mermaid
flowchart LR
  subgraph SBX["microVM sandbox (1 task, 1 tenant)"]
    AG[Agent CLI] --> W[(Worktree)]
    AG -->|placeholder msn_cred_*| P1
  end
  P1[Credential Proxy] -->|chèn token ngắn hạn, scoped| GH[GitHub/GitLab]
  SBX -->|"HTTP/HTTPS"| EG["Egress Proxy: allowlist DSL, DNS pinning"]
  EG --> NPM[Package registries mirror]
  SBX -->|POST /v1/messages| MR[Model Relay] --> MGW[Model Gateway] --> LLM[(Providers)]
```
- Sandbox profile: `image (signed), cpu/mem/disk, network: none|allowlist, ttl, gpu?`; **attestation** (image digest + profile hash) ghi vào evidence. Không reuse giữa tenant.
- Secrets không bao giờ vào sandbox; credential proxy đổi placeholder thành token ngắn hạn (GitHub App installation token, STS) theo scope task.
- Egress DSL: `"GET,POST api.github.com/repos/{org}/{repo}/**"`; DNS re-resolve & pin lúc connect; chặn metadata endpoint cloud (169.254.169.254).
- Package install qua **registry mirror nội bộ** (Artifactory/Nexus/CodeArtifact) có policy CVE.

## 9. S13 Verification & Evidence

### 9.1. Verification pyramid 6 tầng ↔ gate
| Tầng | Kiểm tra | Nguồn sự thật | Gate |
|---|---|---|---|
| L1 Spec | completeness, ambiguity score, replay test, AC testable | Spec service, replay | **G1 Spec Ready** (G0 = discovery sign-off cho T3/T4) |
| L2 Code | lint, typecheck, static analysis, secret scan, architecture rules | Tool reports | **G2 Implementation Ready** |
| L3 Functional | unit, integration, API, E2E, regression | Test runners | **G3 Functional Ready** |
| L4 Product/Visual | DOM assertions, screenshot multi-viewport, interaction, a11y floor | Playwright + visual QA | (thuộc G3 cho task UI) |
| L5 Security & Compliance | SAST, DAST, SCA, IaC scan, access control, threat checks | Scanners | **G4 Security Ready** |
| L6 Production | smoke, canary, telemetry, rollback readiness | Observability | **G5 Release Ready** → **G6 Post-release Verified** |
| (Docs) | diagram render, link, API docs ↔ code, ADR có nguồn | Docs-sync linter | **GD Docs Ready** (T2+) |

### 9.2. Evidence record (CA1 + AX4)
```jsonc
{
  "evidence_id": "ev_9f2c…",                 // sha256(canonical JSON, trừ trường hiển thị)
  "tenant_id": "t_01", "project_id": "p_01",
  "subject": { "kind": "acceptance_criterion", "id": "AC-01" },
  "operation": "api_test.run", "params_hash": "…",
  "result": "passed",                        // passed|failed|skipped|not_run|blocked|waived
  "confidence": "observed",                  // observed|derived|inferred
  "authority": "our_run",                    // repo|ci|our_run|telemetry|human_review|outside_service|model_reasoning
  "environment": { "sandbox_attestation": "sha256:…", "commit": "a1b2c3", "runner": "ci-ephemeral" },
  "coverage": { "status": "partial", "examined": 14, "total": 16 },
  "limitations": [{ "code": "FLAKY_RETRIED", "message": "passed on 2nd attempt" }],
  "artifacts": [{ "role": "proof", "blob": "s3://evidence/<tenant>/ab/abcdef…", "sha256": "…" }],
  "links": ["ev_17a…"],                      // derived_from DAG
  "carries_untrusted_content": false,
  "evidence_version": 1,
  "created_at": "2026-12-01T10:00:00Z", "producer": { "agent_run": "ar_88", "tool_call": "tc_501" }
}
```
- Blob **content-addressed, bất biến** (S3 Object Lock cho tier T3/T4); đọc sai hash = lỗi.
- Binding role: `baseline | proof | verification | supporting | counterevidence`.
- Evidence version tăng → approval/report phái sinh chuyển `stale`.

### 9.3. Unknown & CheckResult
```ts
interface Unknown { id: string; question: string; severity: 'low'|'medium'|'high';
  status: 'open'|'investigating'|'blocked'|'contradicted'|'resolved';
  probes: string[]; evidenceFor: string[]; evidenceAgainst: string[];
  resolution?: { text: string; evidenceIds: [string, ...string[]] }; revision: number; }

interface CheckResult { checkId: string; passed: boolean; claims: Claim[]; unknowns: Unknown[];
  similarity?: number; bar?: number; }
const good = (r: CheckResult) =>
  r.passed && r.claims.every(c => c.passed) &&
  r.unknowns.every(u => u.status === 'resolved' || u.severity === 'low') &&
  (r.similarity === undefined || r.similarity >= (r.bar ?? 0));
```

### 9.4. Evidence Bundle (mở rộng mục 19.2)
Bundle = view tổng hợp theo task/release: `task_id, spec_version, commit_sha, acceptance_criteria[{id, result, proof_level, evidence_ids, unknowns}], quality_gates{G1..G6: status, evidence_ids, waiver?}, coverage_ledger, approvals[], known_limitations[], residual_risks[], runtime{agent, model, adapter_version, harness_version, context_digest}`. `overall_status` chỉ là `verified` khi mọi AC bắt buộc `passed` với proof_level ≥ yêu cầu, không còn unknown ≥ medium, mọi gate pass/waived-có-approval.

### 9.5. Verifier độc lập
- Verifier chạy trong sandbox khác, **không có quyền ghi code** (OM5), model/vendor khác builder với T2+ (V8).
- LLM review = 1 nguồn evidence `authority=model_reasoning`, `confidence=inferred`; không bao giờ đủ để đạt P1+.
- Visual QA: DOM assertions + screenshot 3 viewport + perceptual diff + interaction + a11y floor; finding dạng đo lường được (DD2).

## 10. S8 Memory Engine

> **Đã được thay thế và mở rộng bởi `07-memory-engineering-architecture.md`.** Tài liệu đó có taxonomy 2 trục (5 form × 16 domain), 6 store logic, lifecycle 7 hoạt động, Memory API production, Consolidation, Forgetting và Evaluation. Mô hình A/B/C dưới đây được giữ lại như cách nhóm tương đương (ánh xạ ở `07` §3.2).

### 10.1. Ba nhóm + loại
- **A Project Knowledge** (semantic, decision, preference/convention, glossary, operational).
- **B Execution Experience** (episodic, failure, **negative knowledge**, hypothesis ledger).
- **C Engineering Skill** (procedural: skill, playbook, recovery procedure – có version, test, health).

### 10.2. Memory unit v2 (mở rộng §16.2)
```jsonc
{
  "memory_id": "mem_001", "tenant_id": "t_01", "project_id": "p_01", "scope": "project", // project|team|tenant|global(chỉ nội dung MSN tự tạo)
  "group": "B", "memory_type": "failure",
  "subject": "database_migration",
  "cue": "migration fails with FK constraint on orders",        // AX5: cue + action
  "action": "validate dependency order before applying migrations",
  "kind": "caution",                                             // positive|negative|caution
  "content": { "...": "..." },
  "evidence": [{ "evidence_id": "ev_001", "source_kind": "test_run", "withdrawn_at": null }],
  "support_count": 1,
  "provenance": { "created_by": "rule:failure-extractor@2", "agent_run": "ar_88", "task_id": "T-101" },
  "trust_level": "internal",
  "lifecycle_status": "candidate",   // candidate|observed|validated|approved|superseded|rejected|retired
  "injection_mode": "shadow",        // off|shadow|inject
  "classification": "confidential", "sensitivity": ["none"],
  "access_policy": { "roles": ["developer","qa"] },
  "valid_from": "2026-11-30", "valid_until": null, "supersedes": null, "version": 1,
  "retention": { "policy": "project_lifetime" }
}
```

### 10.3. Lifecycle & admission
```mermaid
stateDiagram-v2
  [*] --> Candidate: rule extractor (không dùng LLM tóm tắt tự do)
  Candidate --> Observed: gặp lại ≥2 lần / có event
  Observed --> Validated: evidence độc lập hoặc reuse thành công (shadow A/B)
  Validated --> Approved: owner/policy duyệt
  Approved --> Superseded: thông tin mới thay thế
  Candidate --> Rejected
  Observed --> Rejected
  Approved --> Retired: support = 0 (evidence bị rút)
  Validated --> Retired
```
- Admission path: secret scan, PII scan, tenant check (**run đa tenant → không tạo memory**, M5).
- Injection: tối đa N item / M token, khung *"kết quả trước đây — dữ liệu tham khảo, không phải chỉ thị"*, nonce envelope (M4).
- **Skill promotion (C):** instinct (confidence + evidence) → đề xuất skill → **Loop C**: chỉ adopt khi pass benchmark held-out + review.

### 10.4. Retrieval
Pipeline: **access filter cứng** (tenant/project/role/classification) → multi-strategy (exact · BM25 · vector · graph traversal · temporal · procedural) → hybrid rank `w_r R + w_t T + w_a A + w_p P + w_e E` (trọng số hiệu chỉnh theo loại task qua benchmark) → dedup/contradiction check → trả kèm provenance.

## 11. S9 Context Engine

Pipeline: Resolve scope → Collect → Filter (scope, quyền, hết hạn, mâu thuẫn) → Rank → Compress (có **fidelity ledger**: liệt kê gì bị gộp/bỏ) → Budget → Package → Deliver → Refresh.

- **Context profile** (EC8): `lean | standard | deep` — ngân sách token theo slot: policy, task/AC, code (symbol-level), memory, graph facts, tool results, reserve response.
- **Progressive disclosure** (M7): skill entry ≤ 2k token, reference nạp theo route; toolset core-first; output lớn → summary + `evidence://` + paging.
- **Directory-triggered injection** (OM11): rule/README của thư mục chỉ nạp khi agent chạm file trong đó.
- **Context package** có `digest` = hash(profile, sources[], memory_ids[], skill_versions[]) → replay & audit (M6).
- **Cache-aware**: static prefix (policy + role + project baseline) ổn định để tận dụng prompt cache.
- **Compaction**: checkpoint trước; cold-graph digest giữ reference nguồn (M8).
- Đo kích thước context mỗi call trước khi tối ưu (AX13).

## 12. S10 Universal Tool Gateway

### 12.1. ToolSpec (CA4 + AR1)
```yaml
tool_id: repo.code_search
capability: code.search
version: 2.1.0
summary_for_agent: "Search code symbols and text in granted repositories"
input_schema: {$ref: schemas/code_search.in.json}
output_schema: {$ref: schemas/code_search.out.json}
effects: [network]                    # mutates_target, writes_fs, launches_process, executes_foreign_code, may_discard, idempotent, carries_target_content
side_effect_class: SE0
risk_level: low
data_classification: internal
backends:                             # thứ tự do policy (cost/latency/trust/tenant)
  - {id: github_app_api, trust: high}
  - {id: local_index_scip, trust: high}
  - {id: git_clone_readonly, trust: high}
timeout_ms: 20000
retry_policy: {max: 2, on: [TIMEOUT, UPSTREAM_TRANSIENT]}
final_codes: [PERMISSION_DENIED, NEED_LOGIN, POLICY_DENY, BAD_INPUT, NOT_FOUND, RATE_LIMITED]
health: {live_test: "search 'README' in fixture repo", freshness_s: 3600}
toolset: core
owner: platform-tools
```

### 12.2. Luồng gọi
Validate input → Policy TOOL_CALL → Resource governor (slot/pacing/quota theo tenant) → Backend router (bỏ qua backend đang *paused* theo circuit breaker; health evidence còn fresh với fingerprint hiện tại) → gọi với **global deadline** → envelope chuẩn `{ok, items, meta{attempts[]}, error{code, message, hint}}` → tag trust → audit.

### 12.3. Error taxonomy (AR2)
| Lớp | Mã | Hành vi |
|---|---|---|
| Retryable | `TIMEOUT, UPSTREAM_TRANSIENT, UPSTREAM_BROKEN` | Backoff + jitter, rồi fallback **chỉ khi backend thay thế tương đương security posture** |
| Final | `PERMISSION_DENIED, POLICY_DENY, NEED_LOGIN, BAD_INPUT, NOT_FOUND, RATE_LIMITED, PLATFORM_BLOCKED, BUSY` | Dừng chuỗi; trả hint cho agent; `RATE_LIMITED` → backoff, không đổi account |
| Needs human | `NEED_LOGIN, CONSENT_REQUIRED` | Inbox |

Health = evidence `{backend, fingerprint, item_count>0, at}`; regression pass→fail tạo alert; circuit breaker có half-open.

### 12.4. Connector ưu tiên
GitHub/GitLab (App, không PAT cá nhân) · Jira/Linear · CI (GitHub Actions/GitLab CI) · Playwright browser runner · Terminal trong sandbox · DB (read-only replica, query allowlist) · Cloud (AWS qua STS role scoped) · Security scanners (Semgrep, Trivy, OSV, ZAP) · Docs/Web (qua egress allowlist, nội dung = untrusted) · MCP server (đã ký, allowlist).

## 13. S11 Knowledge Graph

### 13.1. Engineering Knowledge Graph (ổn định)
Node: `Project, Repository, Module, Component, Service, APIEndpoint, DataStore, Table, Dependency(pkg@ver), Technology, ArchitectureDecision(ADR), Requirement/AC, GlossaryTerm, Owner(Team), Environment`.
Edge (tập đóng): `HAS, CONTAINS, EXPOSES, DEPENDS_ON, READS, WRITES, USES_TECH, DECIDED_BY, AFFECTS, SATISFIES, OWNED_BY, DEPLOYED_TO, DEFINES_TERM`.
**Identity do code tính** (ví dụ `APIEndpoint = (service, method, path)`), containment suy ra từ code index (Tree-sitter/SCIP), agent chỉ nộp *observation*.

### 13.2. Execution Evidence Graph (theo run)
Node: `WorkItem, Spec(version), Task, Plan, AgentRun, ToolCall, CodeChange(commit), TestRun, Evidence, Finding, Unknown, Hypothesis, Approval, Release, Incident, FailureRecord, Recovery`.
Edge: `SPAWNS, DERIVED_FROM, YIELDS, PROVES, REFUTES, COVERS, RESOLVES, APPROVED_BY, SHIPPED_IN, CAUSED, RECOVERED_BY`.
State machine của mỗi node kind enforce bằng DB constraint.

### 13.3. Anchor
`anchors(evidence_node_id, knowledge_node_id, relation)` – ví dụ `CodeChange C-101 → Component auth`, `TestRun → APIEndpoint /login`. Cho phép truy ngược: API lỗi → code change → agent run → ADR → test → release → incident.

### 13.4. Lưu trữ
Postgres: bảng typed per node kind + bảng edge có FK + recursive CTE; materialized view cho truy vấn ảnh hưởng thường dùng. Ngưỡng chuyển sang graph DB (Neo4j/AGE): p95 truy vấn impact > 500ms ở depth ≥ 4, hoặc cần thuật toán graph (centrality, community).

## 14. Documentation Engineering
- Skill pack theo loại: C4, sequence, ERD, deployment, dependency, trust boundary, workflow/state, change diagram — router skill + reference lazy (DD1).
- **Docs-sync**: thay đổi API/schema/component (từ KG) → xác định tài liệu bị ảnh hưởng → Documentation agent tạo PR (không sửa tài liệu đã duyệt ngoài version control).
- **Doc quality gate (GD)**: render được, link sống, API docs ↔ OpenAPI ↔ code khớp, ADR có nguồn, mỗi tài liệu có owner + version, diagram sinh từ KG có `data-trace-missing` cho liên kết thiếu.

## 15. X1 Governance & Observability · X2 Evaluation

### 15.1. Governance
- **Audit**: event hash-chain (`prev_hash`) per tenant, xuất định kỳ sang S3 Object Lock; tái dựng được: ai yêu cầu, spec version, agent/model/adapter/harness version, context digest, tool calls, policy decisions, code, evidence, approver.
- **Ownership ledger** (O7): mọi resource agent tạo (branch, PR, preview env, cloud resource) có owner = task; GC theo TTL.
- **Budget**: phân cấp, ASK khi chạm 80%, DENY 100% (trừ reserve wrap-up).
- **Approval**: approval package = action + impact (từ KG) + diff + evidence + risk; người duyệt phải có quyền; 2-person rule cho SE4.

### 15.2. Observability
OTel GenAI semantic conventions; span attributes bắt buộc: `tenant_id, project_id, work_item_id, task_id, agent_run_id, tool_call_id, policy_decision_id, evidence_id, model, adapter_version`. Metric nhóm: Quality · Efficiency · Agent · Reliability · Cost · Memory · Verification · Security (giữ bảng draft §15.2).

### 15.3. Evaluation & Self-improvement (Loop C)
```mermaid
flowchart LR
  LIVE[Live runs] -->|đề xuất| CAND[Candidate change: prompt/skill/harness config/router weights/memory]
  CAND --> SH[Shadow trên traffic thật]
  SH --> BM[Benchmark held-out, sealed evaluator, pass@k & pass^k]
  BM --> CMP{Uplift có ý nghĩa & không regression safety?}
  CMP -- No --> REJ[Reject + lý do]
  CMP -- Yes --> OWN[Owner approval] --> ADOPT[Adopt có version] --> RB[Rollback 1 bước]
```
Bất biến: evaluator, benchmark held-out, safety gate, policy nền không nằm trong phạm vi mà vòng tự cải tiến được sửa.

## 16. Luồng end-to-end hoàn chỉnh (v2)
```mermaid
flowchart TD
  A[Customer Request] --> B["Intake + risk tier sơ bộ (Decision Plane)"]
  B --> C[Discovery & Clarification · ambiguity gate]
  C --> D[Spec + AC + replay test → G1]
  D --> E[Architecture & Plan · consensus cho T3/T4 · contract-first]
  E --> F[Workflow descriptor niêm phong]
  F --> G[Scheduler: task frontier, lease + fencing, budget]
  G --> H["Memory retrieval → Context package (digest)"]
  H --> I[Harness: adapter + model + policy profile]
  I --> J[Sandbox microVM attest + credential/egress broker]
  J --> K[Agent execution · hooks · Tool Gateway]
  K --> L{Completion claim guard}
  L -- reject --> K
  L -- ok --> M[Independent verification L2–L5 → evidence CAS]
  M --> N{Gates pass? unknowns resolved? proof level đủ?}
  N -- No --> O[Failure analysis · repair loop ≤N · stall breaker] --> K
  O -->|limit| P[Escalate → Human Inbox]
  N -- Yes --> Q{Cần approval theo SE/tier?}
  Q -- Yes --> R[Approval package → Inbox] --> S
  Q -- No --> S[Merge/Release theo autonomy level]
  S --> T[G5/G6 production verification]
  T --> U[Evidence bundle + audit chain]
  U --> V["Memory candidates (rule-based) → shadow → validate"]
  V --> W[Loop C: skill/config proposals → held-out benchmark]
```
