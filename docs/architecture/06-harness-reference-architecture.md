# 06 — MSN Agent Harness Reference Architecture (production)

> Mở rộng `03-target-architecture.md` §7 (S5 Meta-Harness) và §8 (Policy/Sandbox) lên mức thiết kế production. Tài liệu này tích hợp mô hình 11 trách nhiệm Harness (theo paper *AI Harness Engineering: A Runtime Substrate for Foundation-Model Software Agents*, 05/2026), nguyên lý Guides / Sensors / Human Gates, cùng các pattern đã phân tích từ 8 repo.
>
> ⚠️ Các paper và bài viết 2026 được trích theo tài liệu thiết kế nội bộ và **chưa được đội kiến trúc đọc, xác minh trực tiếp**. Trước khi đưa vào ADR cần đọc bản gốc (xem §12).

## 1. Vị trí của Harness

$$\text{Agent Capability} = f(\text{Model},\ \text{Harness},\ \text{Environment})$$

Đây là mô hình tư duy, không phải công thức đo lường. Cùng một model, harness khác nhau sẽ cho năng lực thực thi khác nhau.

| Lớp | Câu hỏi | Ví dụ | Trong MSN |
|---|---|---|---|
| Agent Framework | Agent được định nghĩa và gọi ra sao? | LangGraph, AutoGen | Chỉ dùng tùy chọn bên trong agent custom |
| **Agent Harness** | Agent được làm gì, trong điều kiện nào, bằng chứng hoàn thành là gì? | Claude Code, Codex CLI, OpenHands (harness vendor) + **MSN Meta-Harness** | S5 + S6 + S7 |
| Orchestrator | Ai làm gì, khi nào? | Temporal workflows | S3 |
| Verification | Kết quả có đạt yêu cầu không? | Test/Security/Architecture verifier | S13 |

**Nguyên tắc:** *Orchestrator quyết định ai làm việc gì. Harness quyết định Agent làm việc đó như thế nào, trong điều kiện nào, với quyền gì và bằng chứng hoàn thành ra sao.*

MSN có hai lớp harness. **Vendor harness** (Claude Code, Codex…) là "động cơ" chạy trong sandbox. **MSN Meta-Harness** bao quanh vendor harness, chuẩn hóa và kiểm soát chúng qua adapter. Không viết lại vendor harness; chỉ bọc và giám sát.

## 2. Ánh xạ 11 trách nhiệm Harness → module MSN

| # | Trách nhiệm (paper) | Module MSN | Đã có trong `03` | Bổ sung trong tài liệu này |
|---|---|---|---|---|
| 1 | Task Interface | **Task Contract Compiler** | Một phần (TaskNode) | §4 – TaskContract có success criteria, budget, autonomy |
| 2 | Context Manager | Context Loader → S9 Context Engine | ✅ | Liên kết Memory requirement profile (`07` §7) |
| 3 | Tool Registry | Tool Executor → S10 | ✅ | — |
| 4 | Project Memory | Memory Client → S8 (`07`) | Một phần | Memory read/write hooks §5.3 |
| 5 | Task State | State Manager (journal, checkpoint, lease) | ✅ | Schema `08` |
| 6 | Observability | OTel + replay | ✅ | Harness-specific metrics §9 |
| 7 | **Failure Attribution** | **Failure Attribution Engine** | ❌ (chỉ có error taxonomy tool) | **§6 – mới** |
| 8 | Verification | Completion Guard + S13 client | ✅ | Sensors §5 |
| 9 | Permission Boundary | PEP → S6 + S7 sandbox | ✅ | — |
| 10 | **Entropy Auditor** | **Entropy Auditor** | Một phần (config-protection) | **§7 – mới** |
| 11 | **Intervention Logger** | **Intervention Logger** | Một phần (Inbox) | **§8 – mới** |
| + | (MSN mở rộng) | Agent Adapter, Model Router, Hook Engine, Breakers, Budget Manager, Capability Bench | ✅ | — |

### 2.1. Sơ đồ module
```mermaid
flowchart TB
  ORCH["Orchestrator (S3): Execute T-101 as Developer"] --> TCC

  subgraph MH["MSN META-HARNESS RUNTIME"]
    TCC["1 Task Contract Compiler"]
    LOOP["Execution Loop Controller: Observe → Reason → Act → Verify → Attribute → Recover"]
    CTX["2 Context Loader"]
    MEMC["4 Memory Client"]
    STATE["5 State Manager: journal · checkpoint · lease"]
    ROUTER["Model Router"]
    ADP["Agent Adapters: Claude Code · Codex · Gemini · Custom"]
    HOOK["Hook Engine"]
    PEP["9 Permission Boundary (PEP)"]
    TOOLX["3 Tool Executor"]
    GUARD["8 Completion Guard + Verification client"]
    FA["7 Failure Attribution"]
    ENT["10 Entropy Auditor"]
    INT["11 Intervention Logger"]
    BRK["Breakers & Budget"]
    OBS["6 Observability"]
  end

  TCC --> LOOP
  LOOP --> CTX --> MEMC
  LOOP --> ROUTER --> ADP
  ADP --> HOOK --> PEP --> TOOLX
  LOOP --> GUARD --> FA
  GUARD --> ENT
  LOOP <--> STATE
  LOOP --> BRK
  LOOP --> INT
  MH --> OBS

  PEP -.-> POL["S6 Policy Engine"]
  ADP -.-> SBX["S7 Sandbox microVM"]
  TOOLX -.-> TGW["S10 Tool Gateway"]
  CTX -.-> CE["S9 Context Engine"]
  MEMC -.-> MEM["S8 Memory API"]
  GUARD -.-> VER["S13 Verification"]
  INT -.-> INBOX["Human Inbox"]
```

## 3. Guides · Sensors · Human Gates

Đây là cách phân loại mọi cơ chế kiểm soát của Harness (theo Thoughtworks 09/2026).

| Loại | Thời điểm | Cơ chế MSN |
|---|---|---|
| **Guides** (định hướng trước hành động) | Trước khi agent suy luận/hành động | TaskContract, Context package, skills, project rules, memory (decision/convention), Agent IR prompt sections, directory-triggered rules |
| **Sensors** (xác minh sau hành động) | Sau mỗi action / cuối vòng | Tool result checks, test/lint/type runners, Completion Guard, Entropy Auditor, Failure Attribution, stall/no-progress detectors |
| **Human Gates** | Khi rủi ro vượt ngưỡng | Policy ASK, approval node, escalation, clarification (Human Inbox) |

Một guide tốt chỉ *giảm xác suất* sai. Sensor mới *phát hiện* sai. Vì vậy mỗi guide quan trọng phải có sensor tương ứng ("rule chỉ trong prompt = rule chưa tồn tại").

## 4. Task Interface — Task Contract Compiler

Orchestrator gửi lệnh ngắn: `Execute T-101 as developer`. Harness biên dịch lệnh này thành **TaskContract** đầy đủ trước khi chạy agent.

```ts
interface TaskContract {
  taskId: string; workItemId: string; tenantId: string; projectId: string;
  role: AgentRole;                       // developer | qa | architect | security | devops | docs ...
  goal: string;
  specRef: { specId: string; version: number };
  acceptance: { acId: string; statement: string; verificationMethods: VerificationMethod[]; minProofLevel: ProofLevel }[];
  nonGoals: string[];
  constraints: { protectedPaths: string[]; ownershipPaths: string[]; forbiddenActions: string[] };
  riskTier: RiskTier; autonomy: AutonomyLevel;
  budget: { tokens: number; usd: number; wallClockSec: number; toolCalls: number; repairLoops: number };
  memoryProfile: MemoryRequirementProfileId;   // `07` §7
  contextProfile: 'lean' | 'standard' | 'deep';
  completionCriteria: {                        // Definition of Done ở mức task
    requiredChecks: CheckId[];                 // ví dụ: lint, typecheck, unit:auth, api:login
    requiredEvidence: { acId: string; minProofLevel: ProofLevel }[];
    entropyThresholds: EntropyThresholds;      // §7
    noOpenUnknownsAbove: 'low' | 'medium';
  };
  escalation: { onRepairLimit: 'inbox'; onBudget: 'ask'; slaMinutes: number };
}
```

**Quy tắc biên dịch:**
- Thiếu acceptance criteria → không chạy. Trả `BLOCKED_SPEC`, quay về Product Intelligence.
- Risk tier quyết định `autonomy`, `requiredChecks` và `entropyThresholds` mặc định (bảng `03` §3.1).
- Contract được hash (`contract_hash`) và ghi vào journal. Mọi evidence trỏ về contract_hash.

## 5. Execution Loop

### 5.1. Vòng lặp chuẩn
```mermaid
flowchart LR
  O["OBSERVE: state, context package, tool results, test output"] --> R["REASON: agent plans next step (vendor harness)"]
  R --> A["ACT: tool call via PEP → Tool Gateway"]
  A --> V{"VERIFY: sensors"}
  V -- "pass & completion claim" --> G["Completion Guard → S13 gates"]
  V -- "fail / anomaly" --> AT["ATTRIBUTE: failure class + root cause"]
  AT --> RC{"RECOVER: strategy by class"}
  RC -- "repairable" --> O
  RC -- "env / tool" --> FIX["Env reset / fallback backend"] --> O
  RC -- "spec / policy / limit" --> H["Human Gate / Escalate"]
  G -- "gate fail" --> AT
  G -- "pass" --> DONE["Evidence package → Checkpoint / PR"]
```

### 5.2. Pseudo-code của Loop Controller
```ts
async function runTask(contract: TaskContract) {
  const session = await harness.start(contract);           // sandbox attest, policy profile, context package
  let attempt = 0;
  while (true) {
    const turn = await session.runTurn();                  // stream ExecutorEvent; PEP gate mỗi tool call
    await state.journal(turn.events);                      // append-only, fencing token
    breakers.observe(turn);                                // stall, streak, empty-turn, budget
    if (breakers.tripped()) return escalate(breakers.reason());

    if (turn.completionClaim) {
      const guard = await completionGuard.check(contract, session);   // TODO/stub/skip/not-run
      const entropy = await entropyAuditor.audit(contract, session.diff());
      const gates = guard.ok ? await verification.runGates(contract, session) : guard;
      if (gates.passed && entropy.withinThresholds) return finalize(session, gates, entropy);
      const attribution = await failureAttribution.attribute({ gates, entropy, session });
      const plan = recovery.plan(attribution, ++attempt, contract.budget.repairLoops);
      if (plan.kind === 'escalate') return escalate(plan);
      await session.steer(plan.instructions);              // feedback có cấu trúc, không phải "hãy sửa lại"
      continue;
    }
    if (turn.error) {
      const attribution = await failureAttribution.attribute({ error: turn.error, session });
      const plan = recovery.plan(attribution, ++attempt, contract.budget.repairLoops);
      if (plan.kind === 'escalate') return escalate(plan);
      await recovery.apply(plan, session);
    }
  }
}
```
**Invariant:** không retry nếu chưa có attribution. Attribution trùng lặp liên tiếp mà workspace fingerprint không đổi thì phải escalate.

### 5.3. Memory hooks trong vòng lặp
| Thời điểm | Hành động |
|---|---|
| `task.start` | Load Working Memory + retrieve theo Memory Requirement Profile của role (`07` §7) → Context Engine |
| `error` / attribution | Query Failure Memory theo signature lỗi (exact + BM25 + vector) |
| `tool.after` (test) | Ghi sensory artifact (log, report) → S3; tạo Verification Memory observation |
| `session.pause` / compaction | Checkpoint Working Memory |
| `task.end` | Capture episode → Memory Writer (candidates có evidence); đề xuất cập nhật Procedural Memory nếu recovery mới thành công |

## 6. Failure Attribution Engine (mới)

**Mục tiêu:** agent không được sửa code một cách ngẫu nhiên mỗi khi thất bại. Lỗi phải được phân loại trước, sau đó mới chọn chiến lược phục hồi.

### 6.1. Taxonomy lỗi
| Class | Ví dụ | Tín hiệu nhận diện (rule-first) | Chiến lược phục hồi |
|---|---|---|---|
| `SPEC` | AC mâu thuẫn, mơ hồ, không kiểm chứng được | AC không map được test; verifier báo contradiction | Dừng → Product Intelligence/Inbox; **không sửa code** |
| `CODE_COMPILE` | Lỗi build/type | Exit code compiler, vị trí file | Repair loop có feedback vị trí lỗi |
| `CODE_LOGIC` | Test fail do logic | Test fail ổn định khi chạy lại trên env sạch | Repair loop + failure memory lookup |
| `TEST_DEFECT` | Test sai / flaky | Kết quả khác nhau khi chạy lại cùng commit; lịch sử flaky | Quarantine + flag; **không sửa code chính**; tạo task sửa test (cần review) |
| `ENV` | Thiếu dependency, network, sandbox, version | Lỗi resolve package, DNS, OOM, timeout hạ tầng | Reset sandbox / rebuild image / retry; **không** sửa code |
| `DATA` | Fixture/seed/migration state sai | Constraint violation trên dữ liệu test, schema drift | Reset dữ liệu test; kiểm tra migration order |
| `DEPENDENCY_API` | Model "bịa" API, version lib không khớp | Symbol không tồn tại trong code index/lockfile | Inject docs đúng version từ KG/repository memory |
| `TOOL` | Backend tool lỗi | Error code Tool Gateway (retryable/final) | Theo `03` §12.3 |
| `POLICY` | Bị DENY | Policy decision log | **Không retry**; ASK nếu hợp lệ, nếu không thì dừng |
| `MODEL` | Refusal, context overflow, output hỏng, loop | Stop reason, token count, stall fingerprint | Rebuild context / đổi tier model / compaction |
| `BUDGET` | Hết token/thời gian | Budget manager | ASK gia hạn hoặc dừng |
| `UNKNOWN` | Không phân loại được | Confidence < ngưỡng | Escalate kèm gói chẩn đoán |

### 6.2. Cơ chế
1. **Rule layer (luôn chạy, deterministic):** exit code, error signature (regex chuẩn hóa), stack trace parser, so khớp với code index, lịch sử flaky, chạy lại trên env sạch (*differential re-run*) để tách ENV hay CODE.
2. **Failure Memory lookup:** tìm signature tương tự để lấy root cause và cách xử lý đã được validate.
3. **Closed-question judge (Decision Plane, chạy shadow trước khi active):** LLM trả lời bộ câu hỏi cố định (ví dụ "Lỗi có tái hiện trên env sạch không?", "Symbol có tồn tại trong lockfile không?"), sau đó code tổng hợp ra class.
4. **Kết quả:**
```jsonc
{ "attribution_id": "fa_77", "task_id": "T-101", "attempt": 2,
  "class": "DEPENDENCY_API", "confidence": 0.86, "decided_by": "rule+model",
  "root_cause": "next-auth v5 API used; lockfile pins v4.24",
  "signals": ["symbol_not_in_index", "lockfile_mismatch"],
  "evidence_ids": ["ev_431", "ev_432"],
  "similar_failures": ["mem_failure_118"],
  "recovery_plan": { "kind": "inject_context", "refs": ["kg:dependency/next-auth@4.24", "docs:next-auth-v4"] } }
```
5. **Repair loop rules:** tối đa N vòng theo tier (T0–T1: 3, T2: 4, T3+: 2 rồi chuyển human). Nếu cùng class và cùng root cause xuất hiện 2 lần liên tiếp mà không có tiến triển thì escalate. "Dừng sau 2 lần fix thất bại" áp dụng cho từng root cause.

### 6.3. KPI
Attribution accuracy (đo trên mẫu gán nhãn), tỷ lệ `UNKNOWN`, recovery success theo class, số vòng repair trung bình, tỷ lệ "sửa code khi lỗi thực chất là ENV/TEST" (mục tiêu ≈ 0).

## 7. Entropy Auditor (mới)

**Mục tiêu:** agent có thể hoàn thành tính năng nhưng đồng thời làm hệ thống tệ đi. Entropy Auditor đo phần "tác dụng phụ" đó. Nó chạy trên **diff của task** và so với baseline của nhánh đích.

### 7.1. Chiều đo
| Chiều | Phát hiện | Công cụ tham chiếu | Mặc định |
|---|---|---|---|
| Test weakening | Xóa/nới assertion, thêm `skip/only`, sửa snapshot hàng loạt, coverage giảm, test bị xóa | AST diff test files, coverage delta | **Blocking** |
| Suppression | Thêm `eslint-disable`, `@ts-ignore`, `# noqa`, `any` mới | grep + AST | Blocking từ T2 |
| Config tampering | Sửa config lint/tsconfig/CI/test runner | Protected paths | Blocking (cần approval riêng) |
| Dependency bloat | Dependency mới (lý do? license? size? CVE?) | lockfile diff, license scan, OSV | Warn; Blocking nếu license/CVE vi phạm |
| Duplication | Code trùng lặp mới | jscpd/PMD CPD | Warn theo ngưỡng % |
| Complexity | Cyclomatic/cognitive tăng vượt ngưỡng | ESLint complexity, lizard | Warn |
| Architecture drift | Vi phạm ranh giới module/layer | dependency-cruiser, ArchUnit-like rules từ KG | Blocking |
| Dead code / residue | File tạm, `console.log`, debug flag, file ngoài ownership | Pattern + ownership paths | Blocking với residue; warn với dead code |
| Docs drift | API/schema đổi mà docs/spec không đổi | Docs-sync linter (`03` §14) | Warn, Blocking ở T2+ cho public API |
| TODO/stub | TODO/FIXME/NotImplemented mới | grep/AST | Blocking (completion guard) |
| Performance budget | Bundle size, query N+1 | size-limit, query analyzer | Warn |

### 7.2. Output và gate
```jsonc
{ "entropy_report_id": "en_52", "task_id": "T-101", "commit": "a1b2c3",
  "score": 18, "blocking": [], "warnings": [{ "dimension": "duplication", "value": "3.1%", "threshold": "3%", "location": "src/auth/*.ts", "suggestion": "extract shared validator" }],
  "baseline": { "branch": "main", "commit": "9f8e7d" } }
```
- Mỗi tier có `entropyThresholds`. Có Blocking thì task chưa thể Completed.
- Warning được lưu lại và cộng dồn thành KPI **Technical Debt Introduced** theo project. Có dashboard xu hướng.
- Finding phải **đo được và chỉ ra cách sửa** (định dạng Diagram Design).

## 8. Intervention Logger (mới)

**Mục tiêu:** mỗi lần con người phải can thiệp đều là dữ liệu. Dữ liệu này dùng để đo mức độ tự chủ thật sự và tìm chỗ hệ thống còn yếu.

| Loại can thiệp | Ví dụ | Bắt buộc ghi |
|---|---|---|
| `clarification` | Trả lời câu hỏi của agent | câu hỏi, câu trả lời, thời gian chờ |
| `approval` / `rejection` | Duyệt/không duyệt action SE3–SE4 | approval package hash, lý do |
| `steering` | Gửi chỉ dẫn giữa chừng | nội dung, lý do |
| `manual_edit` | Người sửa code trong branch của agent | diff, lý do |
| `takeover` | Người làm thay toàn bộ | lý do, attribution liên quan |
| `policy_override` / `waiver` | Bỏ qua gate | gate, lý do, người có thẩm quyền, thời hạn |
| `cancel` | Hủy task | lý do |
| `memory_correction` | Sửa/reject memory | memory_id, lý do |

```jsonc
{ "intervention_id": "iv_9", "task_id": "T-101", "type": "manual_edit", "actor": "user:hoang",
  "reason_code": "AGENT_WRONG_APPROACH", "linked_attribution": "fa_77", "duration_min": 12,
  "diff_ref": "ev_510", "created_at": "..." }
```
- **Reason codes** (tập đóng): `SPEC_GAP, AGENT_WRONG_APPROACH, ENV_ISSUE, POLICY_REQUIRED, QUALITY_CONCERN, SECURITY_CONCERN, SPEED, OTHER`.
- **Dùng cho:**
  - KPI Human Intervention Rate (theo task, theo tier, theo nguyên nhân).
  - Skill-gap backlog.
  - Ứng viên memory, ví dụ một manual edit lặp lại cùng loại.
  - Tín hiệu hiệu chỉnh Decision Plane.
- Intervention không phải "lỗi của người". Đó là tín hiệu cho biết harness hoặc memory còn thiếu gì.

## 9. Observability chuyên cho Harness

Span: `harness.session`, `harness.turn`, `harness.tool_call`, `harness.verify`, `harness.attribute`, `harness.recover`, `harness.entropy`.

Metric:
- Turn/task, tool calls/task, tokens/task, cache-hit rate.
- Repair loops, attribution class distribution.
- Stall trips, completion-claim rejections, entropy blocking rate.
- Interventions/task, resume success, time-to-verified-completion.

**Replay:** dựng lại một session từ journal, context digest và tool results đã lưu, rồi chạy lại *offline* với model mock. Dùng để debug và để test regression của harness.

## 10. Harness Maturity Ladder (H0–H3)

Bậc thang này dựa trên khung H0–H3 của paper và được cụ thể hóa cho MSN. Mỗi bậc là một milestone của build plan (`09`).

| Bậc | Tên | Năng lực tối thiểu | Tiêu chí đạt (đo trên benchmark) | Milestone |
|---|---|---|---|---|
| **H0** | Raw | Vendor agent chạy trong container, có log | Baseline đo được | M1 |
| **H1** | Controlled | Sandbox microVM + attestation, policy PEP mọi tool call, credential/egress proxy, hook engine, budget, TaskContract | 0 violation nghiêm trọng trên red-team suite; mọi tool call có audit | M2 |
| **H2** | Reliable & Verifiable | Durable state, lease/fencing, resume; completion guard; verification gates + evidence; failure attribution v1; intervention logger | Resume ≥ 98%; 0 false-pass trên bộ plausible-wrong; verified success rate được đo | M3–M4 |
| **H3** | Learning & Governed | Entropy auditor có gate; attribution v2 (Decision Plane); memory-driven recovery; conformance bench đa vendor; Loop C cho harness config | Technical debt introduced ≤ ngưỡng; recovery success ↑; cải tiến harness chỉ qua held-out benchmark | M6–M7 |

## 11. Harness API (control plane ↔ execution plane)

gRPC, mTLS, workload identity. Orchestrator chỉ gọi các hàm sau:

```proto
service HarnessService {
  rpc StartTask(StartTaskRequest) returns (TaskSessionRef);       // contract_ref, fencing_token, idempotency_key
  rpc Steer(SteerRequest) returns (Ack);                          // thông điệp từ Inbox / recovery plan
  rpc Pause(SessionRef) returns (CheckpointRef);
  rpc Resume(ResumeRequest) returns (TaskSessionRef);             // checkpoint_ref, new fencing_token
  rpc Cancel(CancelRequest) returns (Ack);                        // cause bắt buộc
  rpc GetStatus(SessionRef) returns (TaskSessionStatus);
  rpc StreamEvents(SessionRef) returns (stream HarnessEvent);     // ExecutorEvent + harness events
}
```
- `StartTask` idempotent theo `idempotency_key`.
- Mọi lệnh mang `fencing_token`; token cũ bị từ chối.
- Harness **không** đặt trạng thái Completed. Harness chỉ phát `harness.task_ready_for_verification` kèm evidence refs.

## 12. Tài liệu nghiên cứu cần đọc (backlog nghiên cứu)

| Ưu tiên | Tài liệu (theo tài liệu thiết kế) | Mục đích đọc |
|---|---|---|
| Rất cao | *AI Harness Engineering: A Runtime Substrate for Foundation-Model Software Agents* (Zhong, Zhu – 05/2026) | Xác minh 11 trách nhiệm, H0–H3, evidence-based verification |
| Rất cao | *Harness Engineering: Anatomy, Architecture, and Evolution of Coding Agents* (Barbaste et al. – 07/2026) | 7 subsystem, 29 design pattern từ 11 coding harness; đối chiếu Claude Code/Codex/OpenHands |
| Cao | *Harness Engineering for Coding Agent Users* (Böckeler, martinfowler.com – 04/2026) | Confidence, feedback loops |
| Cao | *Agent Harness Engineering* (Osmani, O'Reilly Radar – 05/2026) | Hooks, sandboxes, subagents, recovery |
| Cao | *Engineering the Harness* (Thoughtworks – 09/2026) | Guides / Sensors / Human Gates |
| Tham khảo | Harness.io "Autonomous SDLC Platform" | Mô hình enterprise delivery + SDLC Knowledge Graph. **Không nhầm sản phẩm này với khái niệm Agent Harness.** |

Đầu ra của việc đọc: ADR-012 "Harness responsibilities & maturity criteria". Trong ADR này xác nhận hoặc điều chỉnh §2 và §10.
