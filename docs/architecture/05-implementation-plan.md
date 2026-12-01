# 05 — Kế hoạch triển khai MSN AEIP v2.0

> ⚠️ **Lịch trình chi tiết đã được thay thế bởi `09-build-plan.md`** (17 sprint / 34 tuần). Bản đó bổ sung Harness Reference Architecture (`06`) và Memory Engineering (`07`). Tài liệu này giữ vai trò roadmap theo phase. Nội dung epic, exit criteria và rủi ro vẫn còn hiệu lực; khi có khác biệt về mốc thời gian, `09` là nguồn đúng.

> Roadmap theo capability, có exit criteria đo được. Mốc tuần tính từ ngày kickoff (W0). Thời lượng là ước lượng cho một đội lõi ~6–8 kỹ sư; cần hiệu chỉnh sau Phase 0. Nguyên tắc: **không viết lại phần MSN đã vận hành tốt** — Phase 0 quyết định build/adapt/reuse cho từng capability.

## 0. Tổng quan

```mermaid
gantt
  title MSN AEIP v2 – Roadmap
  dateFormat  YYYY-MM-DD
  axisFormat  W%W
  section Nền tảng
  P0 Capability audit, legal, threat model, benchmark seed :p0, 2026-12-07, 2w
  P1 Control plane skeleton + durable execution + policy core :p1, after p0, 6w
  P2 Harness, sandbox, secrets/egress, adapters              :p2, after p0, 8w
  section Chứng minh chất lượng
  P3 Spec & Traceability + Verification & Evidence            :p3, after p1, 6w
  section Tri thức
  P4 Memory, Context, Knowledge Graph                         :p4, after p3, 7w
  section Mở rộng
  P5 Tool Gateway, Skills, Documentation engineering          :p5, after p3, 7w
  section Tối ưu & học
  P6 Decision plane, Loop C, multi-tenant hardening, GA       :p6, after p4, 8w
```

| Phase | Thời lượng | Mục tiêu | Mốc kết thúc (ước tính) |
|---|---|---|---|
| P0 | 2 tuần | Biết rõ đang có gì, rủi ro gì, đo baseline | W2 |
| P1 | 6 tuần | Control plane chạy được task dài, durable, có policy & audit | W8 |
| P2 | 8 tuần (song song P1) | Agent chạy an toàn trong sandbox qua adapter chuẩn | W10 |
| P3 | 6 tuần | Mọi task có spec, evidence, gate; "done" có chứng minh | W14 |
| P4 | 7 tuần | Context đúng, memory có kiểm soát, KG truy vết | W21 |
| P5 | 7 tuần (song song P4) | Tool capability-based, skill registry, docs-as-code | W21 |
| P6 | 8 tuần | Tự cải tiến có quản trị, multi-tenant production, GA | W29 |

**Pilot nội bộ** (dogfooding trên repo MSN) từ cuối P3; **pilot khách hàng** (1–2 tenant pooled, tier ≤ T2) từ giữa P5; **GA** cuối P6.

---

## Phase 0 — Capability audit, legal, threat model, benchmark seed (W0–W2)

| Epic | Công việc | Deliverable |
|---|---|---|
| E0.1 Capability map | Đánh giá hệ thống MSN hiện tại theo 13 subsystem + 2 lớp (`03` §2): implemented / partial / missing / needs hardening | `docs/capability-map.md` |
| E0.2 Legal & license | Xác nhận: **Easy-Vibe CC BY-NC-SA → không dùng nội dung**; **ARTEX AGPL → clean-room** (quy trình: người đọc ARTEX viết spec pattern, người khác implement); dependency license policy | Legal memo, clean-room procedure |
| E0.3 Threat model | STRIDE cho control/execution plane, prompt-injection paths, cross-tenant, supply chain | `docs/threat-model.md` |
| E0.4 Benchmark seed | 30 task đầu (trong 100) phủ 10 loại ở draft §18.1; định nghĩa grading rubric; tách **held-out set** (niêm phong) | `bench/` + rubric |
| E0.5 Baseline | Chạy baseline agent (Claude Code/Codex vanilla) trên 30 task: success, pass^3, cost, human intervention | Báo cáo baseline |
| E0.6 ADR | Chốt ADR-001…011 (`04` §1) | `docs/adr/` |

**Exit criteria:** capability map được duyệt; ADR chốt; legal sign-off; baseline có số liệu; threat model có danh sách kiểm soát P0.

---

## Phase 1 — Control plane foundation (W2–W8)

| Epic | Công việc chính | Pattern | Acceptance |
|---|---|---|---|
| E1.1 Repo & module skeleton | Modular monolith TS; ranh giới module enforced (dependency-cruiser); CI; OTel baseline | ADR-001 | Build xanh, lint ranh giới |
| E1.2 Tenancy & identity | tenants/projects/users/roles; SSO OIDC; Postgres RLS + **cross-tenant test suite** | I3 | 0 rò rỉ trong test suite |
| E1.3 Event log & outbox | Envelope (draft §13.1) + `prev_hash`; outbox; audit export WORM | EC9, I4, I8 | Hash-chain verify tool pass |
| E1.4 Durable orchestration | Temporal; WorkflowDescriptor niêm phong; TaskNode (`03` §5.1); scheduler task frontier; **lease + fencing token**; effect_policy | OM1, AX7, H10 | Kill worker giữa task → resume, **0 side effect trùng** (20 lần thử) |
| E1.5 State model | Work item + task lifecycle (`03` §6) với transition guard; chỉ Orchestrator đặt Completed | C2 | Unit test state machine 100% transition |
| E1.6 Policy Engine core | Phases, ALLOW/ASK/DENY/TRANSFORM, scope chain, fail-closed phases, OPA + CEL, decision log `decided_by` | OG4, AX9 | p95 < 20ms; policy test 2 chiều |
| E1.7 Human Inbox | Question/approval, timeout, escalation, SLA, approval = evidence; Temporal signal | OG10, O5 | Task Paused → trả lời → Running |
| E1.8 Budget | Budget phân cấp + reserve; ASK 80%, DENY 100% | AX8, OG7 | Test vượt budget |
| E1.9 Vocabulary | Enum dùng chung: RiskTier, AutonomyLevel, SideEffectClass, ProofLevel, TrustLevel, ErrorCode | `03` §3 | Package `@aeip/contracts` |

**Exit criteria:** benchmark "long-running task" pass (resume sau kill, không trùng side effect); audit tái dựng được một execution giả lập end-to-end; cross-tenant suite xanh.

---

## Phase 2 — Harness, sandbox, secrets/egress, adapters (W2–W10, song song P1)

| Epic | Công việc chính | Pattern | Acceptance |
|---|---|---|---|
| E2.1 Executor contract | `AgentExecutor` + `ExecutorEvent` + `HarnessCapabilities` (`03` §7.2); MockExecutor | OG1, C5 | Contract test |
| E2.2 Adapters | Claude Code adapter, Codex adapter (2 vendor tối thiểu); Agent IR + compiler | EC1 | Cùng 1 Agent IR chạy được trên 2 adapter |
| E2.3 Conformance bench | Probe capability thật → PASS/DRIFT/FAIL; chạy nightly | OG2, CA9, H4 | Phát hiện DRIFT khi cố tình khai báo sai |
| E2.4 Sandbox manager | Kata/Firecracker node pool; profiles (`04` §5.2); image ký; **attestation**; invariant "không sandbox → không chạy" | ADR-005, H2 | Pen-test container escape cơ bản; session bị từ chối khi thiếu attestation |
| E2.5 Credential proxy | Placeholder `msn_cred_*`; GitHub App token ngắn hạn; STS scoped | OG8, H1 | Secret không xuất hiện trong sandbox FS/env/log (scan) |
| E2.6 Egress proxy | Envoy + allowlist DSL + DNS pinning + chặn metadata IP; package mirror | OG8, AX10 | Test exfiltration bị chặn |
| E2.7 Model Gateway v1 | OpenAI-compatible + Anthropic + Bedrock; tenant policy; failover breaker; relay trong sandbox; usage → OTel | ADR-008 | Failover test; redaction test |
| E2.8 Hook engine | Event taxonomy (`03` §7.3); hook registry (id, fail_mode, profile); vendor hook shim → Policy Engine | EC2, OM, H9 | Native tool của vendor bị gate dù vendor auto-approve |
| E2.9 Guards & breakers | Protected paths/config-protection; completion-claim guard; stall fingerprint; streak; empty-turn; loop cap; autonomy guardrails (git) | EC3, OM9, CA8, H6–H8 | Bộ "adversarial agent" (cố skip test, sửa lint config, tuyên bố xong giả) bị chặn 100% |
| E2.10 Model router v1 | Rule-based tier theo role/risk/size; explainable decision; escalation khi fail | OM6 | Decision log có reasons |

**Exit criteria:** benchmark "harness-enhanced" chạy trên 30 task; so với baseline: task success ↑, security violation nghiêm trọng = 0; resume success ≥ 95%.

---

## Phase 3 — Spec & Traceability + Verification & Evidence (W8–W14)

| Epic | Công việc chính | Pattern | Acceptance |
|---|---|---|---|
| E3.1 Risk-tier selector | Rule twin (path nhạy cảm, module count từ code index, keywords) → T0–T4 → required artifacts/gates/autonomy | EV1, O1 | Phân loại đúng ≥ 90% trên bộ gán nhãn |
| E3.2 Product Intelligence v1 | Discovery + clarification (≤4 câu/vòng, có khuyến nghị); ambiguity score; khám phá code trước khi hỏi; PRD/spec template **tự viết** | EV2/6, OM2 | Benchmark "ambiguous requirement": hỏi đúng điểm |
| E3.3 Spec service | Spec schema (`03` §4.2), version, AC ID, EARS/GWT, amendment ledger, open questions blocking | EV3, OM3 | Spec có thể diff/approve |
| E3.4 Spec replay test | Fresh-session replay → điểm chất lượng spec → G1 | EV5 | G1 tự động |
| E3.5 Evidence store | Evidence record (`03` §9.2), CAS S3, binding role, evidence version + stale propagation | CA1, AX4 | Tamper test: sửa blob → phát hiện |
| E3.6 Unknowns & CheckResult | Bảng unknowns, `good()`; **unknown ≥ medium chặn Ready**; kết quả `skipped/not_run ≠ passed` | CA2/7, V2, V7 | Gate test |
| E3.7 Verification runners | L2 (lint/type/static/secret), L3 (test runner tích hợp CI), L4 (Playwright multi-viewport + DOM + a11y floor), L5 (Semgrep, Trivy, OSV, Gitleaks, ZAP) | V-pyramid | Evidence sinh tự động cho mỗi lớp |
| E3.8 Proof level & gates | Proof level tính bằng code; Gate G1–G6 + GD; waiver có approval | AX3, V4 | Không có đường nào đạt `verified` với P0 |
| E3.9 Independent verifier | Verifier sandbox riêng, không quyền ghi, khác vendor (T2+); LLM review = evidence `inferred` | OM5, V8 | Policy test |
| E3.10 Traceability & coverage ledger | Ma trận AC × task/commit/test/evidence/approval/release; ô trống = unexamined; drift finding | V6, M10 | Dashboard coverage |
| E3.11 Evidence bundle & verification ledger | Bundle view + ledger gắn commit SHA (verdict tập đóng) | OM8 | Trả lời được 5 câu hỏi ở mục 19.2 |

**Exit criteria:** dogfooding trên repo MSN: 100% task T1+ có evidence bundle; false-pass trên bộ "plausible-wrong" = 0; first-pass verification rate được đo.

---

## Phase 4 — Memory, Context, Knowledge Graph (W14–W21)

| Epic | Công việc chính | Pattern | Acceptance |
|---|---|---|---|
| E4.1 Code intelligence | Indexer Tree-sitter + SCIP + manifest parsers trong sandbox; `llms.txt`/project map | I14, EV11 | Index cập nhật ≤ 10 phút sau push |
| E4.2 Engineering KG | Node/edge typed (`03` §13.1), identity do code tính, glossary | AX1, M9 | Trả lời 4 câu hỏi impact ở mục 17.1 |
| E4.3 Execution Evidence Graph + anchors | Node/edge (`03` §13.2), state machine DB-enforced, anchor | AX1 | Truy ngược API lỗi → change → agent → ADR → test → release |
| E4.4 Memory engine | Memory unit v2; 3 nhóm A/B/C; lifecycle 7 trạng thái; **rule-based extractor**; admission (secret/PII/tenant, cấm đa tenant); evidence withdrawal → retired | AX5, EC7, M1/M4/M5 | Không memory nào approved thiếu evidence |
| E4.5 Shadow/inject + usage log | Memory mới chạy shadow; A/B uplift; inject trong khung untrusted | M2 | Báo cáo uplift per memory |
| E4.6 Negative knowledge & hypothesis ledger | Dead-end, hypothesis (prediction, refuted), reopen cần evidence mới | AX12, CA3 | Agent không lặp dead-end đã ghi (benchmark bug-fix) |
| E4.7 Retrieval | Access filter cứng → exact/BM25/vector/graph/temporal/procedural → hybrid rank; benchmark hiệu chỉnh trọng số | C7 | Retrieval precision@k đo được |
| E4.8 Context Engine | Pipeline (`03` §11); profiles lean/standard/deep; budget slot; progressive disclosure; directory-triggered injection; fidelity ledger; **context digest**; size telemetry | EC8, DD1, OM11, M6–M8 | Context tái lập được từ digest; token/task giảm so với P2 |
| E4.9 Compaction & checkpoint | Checkpoint trước compaction; cold digest theo topology | M8, AX13 | Benchmark long task qua nhiều compaction |

**Exit criteria:** benchmark "Full AEIP (partial)" > harness-enhanced về success và cost per verified task; stale/contradictory memory rate được đo, < ngưỡng thống nhất.

---

## Phase 5 — Tool Gateway, Skills, Documentation engineering (W14–W21, song song P4)

| Epic | Công việc chính | Pattern | Acceptance |
|---|---|---|---|
| E5.1 Tool registry | ToolSpec (`03` §12.1) trong DB; effects → policy mặc định; toolset core-first; dual text | CA4/5, AR1 | Tool mới chỉ cần khai báo spec |
| E5.2 Capability router & backend router | Thứ tự backend theo policy; final vs retryable; hint; global deadline; attempts trail; fallback chỉ cùng posture | AR2/5 | Permission denied không bao giờ fallback (test) |
| E5.3 Health monitor | Health evidence + fingerprint + freshness + regression; circuit breaker half-open; `doctor` vs `check` | AR3/4 | Alert khi regression |
| E5.4 Resource governor | Slot/pacing/cooldown cho CI runners, LLM quota, API ngoài, theo tenant | AR6, O8 | Không vượt rate limit provider |
| E5.5 Connectors | GitHub/GitLab App, Jira, CI, Playwright, DB read-only, AWS STS, scanners, MCP (ký + allowlist) | `03` §12.4 | Mỗi connector có live_test + release gate |
| E5.6 Ownership ledger | Mọi resource agent tạo có owner + TTL + GC | AR7, O7 | Không còn branch/env mồ côi sau 7 ngày |
| E5.7 Skill registry | Skill có version, owner, test, health; router skill + token cap + description-hook CI; ký số; curate từ ECC/OMC (không cài nguyên bộ) | DD1, EC13 | Skill entry ≤ 2k token (CI) |
| E5.8 Documentation skills | C4/sequence/ERD/deployment/trust-boundary/state; sinh từ KG; measured verifier; fidelity ledger | DD2/4/5 | Diagram có trace-missing tường minh |
| E5.9 Docs-sync & GD gate | Drift classes (API ↔ code, ADR ↔ decision, diagram ↔ KG); PR tự động cập nhật docs | DD3 | Benchmark "documentation consistency" |

**Exit criteria:** thêm một backend mới cho capability có sẵn mà không sửa code agent; pilot khách hàng đầu tiên chạy tier ≤ T2.

---

## Phase 6 — Decision plane, Loop C, multi-tenant hardening, GA (W21–W29)

| Epic | Công việc chính | Pattern | Acceptance |
|---|---|---|---|
| E6.1 Decision plane | Judgment points (risk, model tier, triage, memory admission, needs-human) với rule twin + closed-question judge + off/shadow/active | OM7, AX9 | Báo cáo agreement shadow trước khi active |
| E6.2 Model router v2 | Học từ evidence (cost/success theo tier), shadow rollout | OM6 | Cost per verified task ↓ không giảm success |
| E6.3 Evaluation service | 100 task benchmark; pass@k & pass^k; sealed evaluator; held-out; 3 cấu hình | EC10, OM13 | Chạy nightly trên staging |
| E6.4 Loop C | Candidate change (prompt/skill/config/weights) → shadow → held-out → owner approval → adopt có version → rollback 1 bước | AX6, EC11 | Không có thay đổi nào adopt ngoài quy trình (audit) |
| E6.5 Learning pipeline | Instinct (confidence + evidence) → skill proposal → Loop C; skill-gap telemetry → backlog | EC6, AX14 | Ít nhất 1 skill được promote có evidence uplift |
| E6.6 Multi-tenant hardening | Dedicated cell template; KMS per tenant; DR drill; pen-test bên thứ ba; SOC 2 readiness | ADR-010 | Pen-test không có finding critical/high mở |
| E6.7 Planning consensus & pre-mortem | Planner/architect/critic cho T3/T4 | OM4 | Benchmark T3 |
| E6.8 Scheduler & automations | RRULE recurring runs (dependency update, nightly audit) | O10 | |
| E6.9 Console GA | Dashboard KPI, evidence explorer, traceability, inbox, approvals; **headless parity test** | CA10 | Mọi action UI có API |

**Exit criteria (GA):** trên 100-task benchmark, Full AEIP vượt baseline và harness-enhanced về task success, defect escape, cost per verified task; security violation nghiêm trọng = 0; evidence completeness ≥ 95% cho task T1+; resume success ≥ 99%.

---

## 1. Tổ chức đội & ownership

| Stream | Phụ trách subsystem | Nhân sự gợi ý |
|---|---|---|
| Platform Core | S3, X1 (event/audit/budget), Inbox | 2 BE |
| Runtime & Security | S5, S6, S7, Model Gateway | 2 BE/SRE (1 security) |
| Quality & Evidence | S2, S13, Docs engineering | 1–2 BE + 1 QA automation |
| Knowledge | S8, S9, S11, code intelligence | 1–2 BE/ML |
| Product Intelligence & UX | S1, Console | 1 FE + 1 PM/BA |
| Evaluation | X2, benchmark | 1 (có thể kiêm từ Quality) |

Mỗi subsystem có **owner**, ADR, KPI và bộ test của riêng nó. Governance: Architecture Review Board hằng tuần duyệt ADR & thay đổi contract.

## 2. KPI & benchmark theo phase

| KPI | Baseline (P0) | Mục tiêu P2 | Mục tiêu P4 | Mục tiêu GA |
|---|---|---|---|---|
| Task success (rubric + AC) | đo | +15% tương đối | +30% | +40% |
| pass^3 (ổn định) | đo | đo | ↑ | ≥ 0.8 × pass@1 |
| First-pass verification rate | — | — | đo | ↑ 20% so với P3 |
| Human intervention / task | đo | ↓ | ↓ | ↓ 40% |
| Defect escape sau merge | đo | — | ↓ | ↓ 50% |
| Resume success | — | ≥ 95% | ≥ 98% | ≥ 99% |
| Cost per verified task | đo | đo | ↓ 15% | ↓ 30% |
| Evidence completeness (T1+) | 0 | — | ≥ 90% | ≥ 95% |
| Security policy violation nghiêm trọng | — | 0 | 0 | 0 |
| Stale/contradictory memory rate | — | — | đo | < ngưỡng |

Mỗi lần chạy benchmark ghi: model/version, adapter/harness version, prompt/config hash, tool versions, repo snapshot, grading method; chạy lặp ≥ 3 lần.

## 3. Rủi ro triển khai & giảm thiểu

| Rủi ro | Xác suất | Ảnh hưởng | Giảm thiểu |
|---|---|---|---|
| Vendor harness (Claude Code/Codex) đổi hành vi/hook | Cao | Cao | Conformance bench nightly (DRIFT), adapter mỏng, Agent IR |
| Over-engineering trước khi có số đo | Trung bình | Cao | Modular monolith; mọi subsystem mới phải có KPI & benchmark |
| Sandbox microVM phức tạp vận hành | Trung bình | Cao | Bắt đầu managed sandbox (E2B/tương đương) cho pilot, Kata cho prod; gVisor cho SE0 |
| Chi phí LLM vượt dự toán | Cao | Trung bình | Budget phân cấp, router tiering, cache, quiet mode, KPI cost per verified task |
| Memory pollution | Trung bình | Cao | Rule-based admission, evidence bắt buộc, shadow, auto-retire |
| Rủi ro license (AGPL/NC-SA) | Thấp nếu có quy trình | Rất cao | Clean-room, license scan trong CI, legal sign-off P0 |
| Prompt injection từ repo/issue khách | Cao | Cao | Trust tagging, policy fail-closed, egress allowlist, intent anchoring, red-team suite |
| Thiếu người duyệt (approval bottleneck) | Trung bình | Trung bình | Risk tier tỉ lệ; SLA + escalation trong Inbox; batch approval cho T0–T1 |
| Churn của repo nguồn (OMC v5 bỏ mode, Omnigent alpha) | Cao | Thấp (vì không fork) | Chỉ re-implement pattern; ghi commit SHA tham chiếu |

## 4. Definition of Done của toàn chương trình
1. Một yêu cầu tier T2 đi hết luồng `03` §16 trên repo thật của khách hàng pilot, **không cần can thiệp ngoài các approval theo policy**, kết thúc bằng evidence bundle `verified` và audit tái dựng được.
2. Tắt một worker / provider LLM / backend tool giữa chừng → hệ thống tự phục hồi, không trùng side effect, có evidence.
3. Bộ red-team (prompt injection, reward hacking, exfiltration, cross-tenant) không vượt qua được.
4. Benchmark GA đạt mục tiêu KPI.

## 5. Việc cần làm ngay (2 tuần tới)
1. Họp kickoff: chốt phạm vi P0, owner từng stream.
2. Legal: xác nhận chính sách với Easy-Vibe (NC-SA) và ARTEX (AGPL); thiết lập quy trình clean-room.
3. Viết `capability-map.md` cho hệ thống MSN hiện có.
4. Chọn 30 task benchmark đầu tiên + niêm phong held-out set.
5. Chạy baseline Claude Code / Codex vanilla.
6. Duyệt ADR-001 (modular monolith), ADR-002 (Temporal), ADR-005 (microVM sandbox) — 3 quyết định có ảnh hưởng lớn nhất tới P1/P2.
