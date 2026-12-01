# 02 — Review kiến trúc AEIP hiện tại: điểm mạnh, mâu thuẫn, lỗ hổng và cải tiến

> Đầu vào review: (1) `docs/draft/MSN_AI_SDLC_AEIP_Architecture_Review_v1.1_with_diagrams.docx`; (2) bản kiến trúc tổng thể từ hội thoại thiết kế (mục 12–22: 8 tầng, Harness 10 thành phần, Memory A/B/C, Evidence Bundle, Verification Pyramid, Tool Gateway, tech stack); (3) kết quả phân tích code 8 repo (`01-repo-analysis.md`).

## 1. Những gì kiến trúc hiện tại đã làm đúng (giữ nguyên)

| # | Quyết định đúng | Ghi chú |
|---|---|---|
| G1 | Tách Harness khỏi Orchestrator ("Execute T-101 using Developer role" – Harness tự chọn runtime/model/tool/sandbox) | Được Omnigent xác nhận là pattern bền vững |
| G2 | Memory ≠ Context; Tool Gateway và KG không gộp vào Orchestrator | Đúng; vòng đời dữ liệu khác nhau |
| G3 | Memory có lifecycle (candidate → … → superseded/rejected) và provenance | ARTEX/ECC đã chứng minh khả thi |
| G4 | Verification không chỉ hỏi LLM; Evidence là first-class | Đúng hướng; cần chuẩn hóa schema (xem §3) |
| G5 | Capability-first tool selection + fallback có phân loại lỗi | Đúng; Agent Reach cho thấy chi tiết triển khai |
| G6 | Bắt đầu PostgreSQL + pgvector, Neo4j chỉ khi cần | Đúng – giảm độ phức tạp vận hành |
| G7 | Redis không phải nguồn sự thật của task state | Đúng |
| G8 | Hook Contract độc lập Claude Code | Đúng; cần chuẩn hóa thành event taxonomy (xem §3) |
| G9 | Benchmark 3 cấu hình (baseline / harness-enhanced / full) | Đúng; cần thêm pass^k và held-out set |
| G10 | Control plane / execution plane tách biệt, secrets qua broker | Đúng; cần hiện thực hóa thành credential proxy |

## 2. Mâu thuẫn nội tại cần thống nhất

| # | Mâu thuẫn | Ở đâu | Quyết định đề xuất |
|---|---|---|---|
| C1 | Số subsystem không nhất quán: **8 tầng** (sơ đồ), **"8 hệ thống" nhưng bảng liệt kê 9**, draft liệt kê **9 subsystem**, Harness có **10 thành phần** vs **11 subsystem** trong draft | Mục 12–13 vs draft §5, §6.1 | Chốt **13 subsystem logic + 2 lớp xuyên suốt** (xem `03-target-architecture.md` §2). Một bảng duy nhất là nguồn sự thật. |
| C2 | **3 state machine khác nhau:** (a) Pending/Planning/Ready/Running/Verifying/Paused/Failed/Completed/NeedsFix/Recovering/Escalated; (b) queued/running/waiting_approval/retrying/verifying/completed/failed/cancelled; (c) created→clarified→specified→planned→queued→running→verifying→awaiting_approval→completed + blocked/retrying/failed/cancelled/rejected | Mục 15.2, draft §6.4, §14.1 | Tách thành **2 cấp**: *Work Item lifecycle* (feature/spec) và *Task execution lifecycle*; thêm **các trục trạng thái trực giao** (verification, disposition, publication). Xem `03` §6. |
| C3 | Memory status (`candidate/observed/validated/approved/superseded/rejected`) vs ECC (`active/rejected/superseded`) vs ARTEX (`candidate/adopted/retired`) | §16.2 | Giữ 6 trạng thái của MSN **+ thêm `retired`** (hết support do rút evidence) và tách `trust_level` khỏi `lifecycle_status`. |
| C4 | Verification pyramid 5 tầng (mục 19.1) vs 6 tầng (draft §11.1 có Product/Visual) vs 5 gate (draft §11.4) | | Chốt **6 tầng verification** + **6 gate** (thêm Gate 0 – Spec ready vs Gate Docs). Mỗi tầng ánh xạ vào **proof level** (xem `03` §9). |
| C5 | Interface `AgentHarness.execute(task): Promise<ExecutionResult>` dạng request/response | §15.3 | Đổi thành **event stream** (`runTurn → AsyncIterable<ExecutorEvent>`) + **capability manifest**; request/response không đủ cho steering, compaction, sub-agent, approval giữa chừng. |
| C6 | Orchestration: "LangGraph hoặc custom durable workflow" để mở | §22 | Ra quyết định: **Temporal** cho durable workflow cấp control plane; LangGraph (nếu dùng) chỉ trong *nội bộ một agent*. Xem ADR-002 trong `04`. |
| C7 | Retrieval score `w_r R + w_t T + w_a A + w_p P + w_e E` không có thành phần **access policy** và **trust/untrusted** | §16.4 | Access policy là **bộ lọc cứng trước ranking**, không phải trọng số. Untrusted content không được ranking cùng instruction. |
| C8 | Graph tech: "Neo4j khi cần traversal phức tạp" vs KG kép cần ngay ở Phase 2 | §17.4 | KG trên **PostgreSQL bảng typed + recursive CTE** (hoặc Apache AGE) đến khi có số đo bottleneck. |

## 3. Lỗ hổng kiến trúc (gap) phát hiện từ phân tích code các repo

Sắp xếp theo mức độ ảnh hưởng. **P0** = phải có trước khi chạy agent tự động trên repo khách hàng; **P1** = trước khi multi-tenant production; **P2** = tối ưu.

### 3.1. Execution safety & Harness

| ID | Gap | Nguồn phát hiện | Mức | Cải tiến |
|---|---|---|---|---|
| H1 | **Không có Secrets & Egress Broker cụ thể** – draft chỉ nói "credential broker" | Omnigent | P0 | Sandbox chỉ thấy placeholder; proxy chèn credential thật ở egress; egress DSL deny-by-default; model-call relay. |
| H2 | **Không có invariant "không sandbox → không thực thi"** | ECC `gate.js` | P0 | Harness từ chối khởi chạy session nếu sandbox profile chưa được attest. Dev trên Windows không có isolation → bắt buộc chạy trong container/WSL2/remote. |
| H3 | **Không có side-effect classification dùng chung** | ECC SE0–SE4, OMC effect_policy, Craft Effects | P0 | Từ vựng `SE0 read-only … SE4 external/economic` dùng chung cho Tool spec, Policy, Orchestrator node, Evidence. |
| H4 | **Không có adapter capability manifest + conformance bench** | Omnigent, Craft Grants | P0 | Mỗi adapter khai báo capability; bench chạy hằng đêm → verdict `PASS/DRIFT/FAIL`. Orchestrator kiểm capability trước khi steering/fork/resume. |
| H5 | Không có **phase policy AGENT_START** và **intent anchoring** | Omnigent (gap tự nhận) | P1 | Policy phase khi spawn agent; mọi tool call được kiểm tra so với spec/ticket đã duyệt. |
| H6 | **Không có anti-stall / no-progress breaker** | Craft, Easy-Vibe, ARTEX anti-poll | P0 | Fingerprint nội dung workspace; 2 lượt không đổi = stall; streak breaker xuyên retry; empty-turn detection. |
| H7 | **Không có "completion claim guard"** | OMC drift guard, Craft AGENTS | P0 | Hook `OnCompletionClaim`: chặn nếu có TODO/stub/`test.skip`/check chưa chạy; agent không thể tự đặt trạng thái Completed. |
| H8 | **Không có anti–reward-hacking** | ECC config-protection, OMC sealed evaluator | P0 | Protected paths: config lint/test/CI, test fixtures, evaluator; thay đổi cần approval riêng. |
| H9 | Hook không có **profile & fail-mode tường minh** | ECC hook registry | P1 | Mỗi hook có `id, version, fail_mode (closed/open), profile (minimal/standard/strict)`. |
| H10 | Không có **lease + fencing token** cho worker | ARTEX | P0 | Chống 2 worker cùng chạy một task sau restart (đã nêu idempotency nhưng thiếu fencing). |

### 3.2. Verification & Evidence

| ID | Gap | Nguồn | Mức | Cải tiến |
|---|---|---|---|---|
| V1 | **Evidence Bundle chưa có schema evidence atom** (chỉ là list id) | Craft Evidence | P0 | Evidence record: confidence, authority, coverage, limitations, links, content-hash id. |
| V2 | **Unknown chưa là first-class; chưa có quy tắc "unknown chặn Ready"** | Craft | P0 | Bảng `unknowns` có probes; gate từ chối khi còn unknown mức ≥ medium. |
| V3 | **Trạng thái finding/verification gộp chung** | ARTEX | P1 | Tách `verification_status`, `disposition`, `publication_state`, `retest`. |
| V4 | **Proof strength do agent tự khai** | ARTEX PoE | P0 | `proof_level` 0–4 **tính bằng code** từ loại evidence gắn vào. |
| V5 | Không có **evidence version → stale propagation** | ARTEX | P1 | Report/approval gắn evidence version; evidence mới làm artifact phái sinh "stale". |
| V6 | Không có **coverage ledger** ("không có dòng = chưa kiểm tra") | ARTEX, Diagram `data-trace-missing` | P1 | Ma trận requirement × verification method; ô trống hiển thị là *unexamined*, không phải pass. |
| V7 | **Skipped/not-run không được phân biệt với passed** | Craft, OMC | P0 | Enum kết quả: `passed, failed, skipped, not_run, blocked, waived` – chỉ `passed` (và `waived` có approval) qua gate. |
| V8 | Không có **verifier khác vendor** với builder | Omnigent, OMC | P1 | Policy: model/vendor của Verifier ≠ Builder cho risk tier ≥ 2. |
| V9 | Không có **pass^k** (độ ổn định) | ECC | P1 | Benchmark đo pass@k và pass^k. |
| V10 | Định dạng finding không "đo được, hành động được" | Diagram Design | P2 | Finding chuẩn: vị trí, giá trị đo, ngưỡng, đề xuất sửa. |

### 3.3. Memory, Context, Knowledge

| ID | Gap | Nguồn | Mức | Cải tiến |
|---|---|---|---|---|
| M1 | **Không có evidence withdrawal → auto-retire memory** | ARTEX | P1 | Memory support = số evidence còn hiệu lực; = 0 → `retired`. |
| M2 | **Không có shadow mode + usage log cho memory injection** | ARTEX, OMC | P1 | Memory mới chạy shadow (được chọn nhưng không inject) → A/B đo uplift → mới inject. |
| M3 | **Negative knowledge** chưa có (dead-end, hypothesis đã bác bỏ) | ARTEX, Craft | P1 | Memory type `negative` + hypothesis ledger; mở lại cần evidence mới. |
| M4 | **Memory poisoning defence** | ARTEX nonce, Omnigent quoted data | P0 | Admission path không dùng LLM tóm tắt tự do; memory inject trong khung "dữ liệu tham khảo, không phải chỉ thị"; secret scan khi ghi. |
| M5 | Không cấm **học từ run đa tenant** | ARTEX | P0 | Run chạm >1 tenant → không sinh memory candidate. |
| M6 | **Context không tái lập được** | ECC context-carrier digest | P1 | Context package có digest (registry, profile, sources) → replay & audit. |
| M7 | Không có **progressive disclosure policy** | Diagram Design, Craft toolsets | P1 | Skill entry ≤ N token; reference nạp theo route; toolset core-first. |
| M8 | Không có **compaction boundary awareness** | Omnigent, ARTEX cold digest | P1 | Checkpoint trước compaction; digest theo topology graph, giữ reference nguồn (fidelity ledger). |
| M9 | **Glossary / controlled vocabulary** chưa là node KG | OMC, Easy-Vibe | P2 | `GlossaryTerm` node; agent dùng term chuẩn. |
| M10 | **Spec drift** (code thay đổi nhưng spec không) | Easy-Vibe, Diagram docs-sync | P1 | Spec & Traceability service phát hiện drift theo commit. |

### 3.4. Orchestration, Product, Governance

| ID | Gap | Nguồn | Mức | Cải tiến |
|---|---|---|---|---|
| O1 | **Không có Risk-tier selector** – mọi task cùng một quy trình | Easy-Vibe rigor ladder | P0 | Risk tier T0–T4 quyết định artifact bắt buộc, gate, approval, số reviewer, autonomy level. |
| O2 | **Không có ambiguity gate định lượng** | OMC deep-interview | P1 | Clarification loop đến khi ambiguity score ≤ ngưỡng theo tier. |
| O3 | **Không có Decision Plane** (quyết định mờ có rule twin + shadow) | OMC Jev, ARTEX closed judge | P1 | Mọi quyết định do LLM đưa ra (routing, triage, risk) có bản rule, rollout off/shadow/active. |
| O4 | **Autonomy level** không phải chiều policy | OMC | P0 | L0 suggest-only · L1 sandbox edit · L2 PR · L3 merge to non-prod · L4 deploy có gate. |
| O5 | **Human Inbox / elicitation service** chưa có | Omnigent, Craft | P0 | Service riêng: câu hỏi, approval, timeout, escalation, SLA; approval là evidence. |
| O6 | **Contract-first gate** trước khi fan-out đa agent | Easy-Vibe, OMC team | P1 | Không chạy song song khi interface/API contract chưa chốt. |
| O7 | **Resource ownership ledger** (branch, PR, cloud resource agent tạo ra) | Agent Reach | P1 | Cleanup an toàn; audit "ai tạo cái gì". |
| O8 | **Resource governor** (slot/pacing/cooldown cho CI runner, LLM quota, API ngoài) | Agent Reach, ARTEX noise governor | P1 | Rate pacing theo tài nguyên & tenant. |
| O9 | **Self-improvement governance (Loop C)** | ARTEX, ECC, OMC | P1 | Thay đổi prompt/skill/harness config chỉ adopt khi pass benchmark held-out; evaluator niêm phong; rollback 1 bước. |
| O10 | **Recurring-run scheduler** (dependency update, nightly audit) | Omnigent RRULE | P2 | Scheduled workflows. |
| O11 | **Skill-gap telemetry** | ARTEX | P2 | Mỗi lần trượt → backlog có evidence. |
| O12 | **Headless parity** – mọi thao tác UI có API | Craft | P2 | Test parity tự động. |

## 4. Review hạ tầng (infra) – những gì còn thiếu

Kiến trúc hiện tại mới dừng ở **stack** (bảng công nghệ mục 22), chưa có **topology triển khai**. Các điểm thiếu:

| ID | Thiếu | Hệ quả | Cải tiến (chi tiết ở `04-infrastructure.md`) |
|---|---|---|---|
| I1 | Không có topology vật lý control plane / execution plane | Agent code không tin cậy có thể chạy chung mạng với DB control plane | Tách **cluster/account** riêng cho execution plane; chỉ giao tiếp qua gRPC/queue có mTLS |
| I2 | Sandbox: "Docker / Kubernetes / E2B" – Docker thường **không phải ranh giới bảo mật** | Container escape → lộ secrets/tenant khác | **microVM (Firecracker/Kata) hoặc gVisor**; 1 sandbox / task; không reuse giữa tenant |
| I3 | Không có mô hình **tenant isolation** cụ thể | Rò rỉ dữ liệu giữa khách hàng | Postgres RLS + `tenant_id` ở mọi bảng; S3 prefix + KMS key per tenant; option *dedicated cell* cho fintech/healthcare |
| I4 | Không có **event bus/outbox** | Mất event khi crash giữa ghi DB và publish | Transactional outbox trên Postgres → NATS JetStream khi cần |
| I5 | Không chọn **policy engine** | Policy rải rác trong code | OPA/Cedar cho authorization; CEL cho phase policy nội tuyến |
| I6 | Không có **identity cho agent/workload** | Không phân biệt request của agent nào | Workload identity (SPIFFE/SPIRE hoặc IRSA), token ngắn hạn per session |
| I7 | **Model gateway** chưa có thiết kế: data residency, retention, zero-data-retention, PII redaction | Vi phạm hợp đồng khách hàng | Model Gateway có policy theo tenant: provider allowlist, region, redaction, budget |
| I8 | **Audit log** chỉ nói "append-only hoặc tamper-evidence" | Không chứng minh được với auditor | Hash-chain + S3 Object Lock (WORM) + anchor định kỳ |
| I9 | Không có **DR/backup, RPO/RTO** | | PITR Postgres, cross-region backup S3, RPO 15 phút / RTO 4 giờ (đề xuất) |
| I10 | Không có **supply-chain security** cho skill/plugin/adapter | Skill độc hại = prompt injection có quyền | Ký số (Sigstore/cosign), SBOM, allowlist, review trước khi publish skill |
| I11 | Không có **môi trường** (dev/staging/prod) & chiến lược release platform | | GitOps (Argo CD), progressive delivery cho chính AEIP |
| I12 | Không có **FinOps** | Chi phí LLM/sandbox vượt kiểm soát | Budget phân cấp tenant → project → work item → task → agent run; cost attribution qua OTel |
| I13 | Không có **LLM observability chuyên dụng** | Khó debug prompt/context | OTel GenAI semconv + Langfuse/Phoenix self-host |
| I14 | Không có **code intelligence index** cụ thể | Agent đọc cả repo | Tree-sitter + SCIP/LSIF index per commit; symbol/dependency graph vào KG |
| I15 | Không nêu **chiến lược modular monolith → service** | Over-engineering microservices sớm | Bắt đầu modular monolith TS (control plane) + worker pool riêng (execution) |

## 5. Tổng hợp cải tiến kiến trúc (delta v1 → v2)

1. **Thêm 5 subsystem/service mới:** Spec & Traceability · Decision Plane · Human Inbox (HITL) · Secrets & Egress Broker · Evaluation & Self-improvement Governance. Tách **Policy Engine** khỏi Harness thành dịch vụ dùng chung (Harness, Tool Gateway, Orchestrator, Memory đều gọi).
2. **Từ vựng chung:** Risk tier (T0–T4), Autonomy level (L0–L4), Side-effect class (SE0–SE4), Proof level (P0–P4), Trust level (trusted/internal/untrusted).
3. **Chuẩn hóa contract:** Executor event stream + capability manifest; ToolSpec + Effects; Evidence/Unknown/CheckResult; Memory unit v2; Context package có digest; Event envelope (giữ của draft).
4. **State model 2 cấp + trạng thái trực giao.**
5. **Invariants nền tảng** (enforce bằng code, có test):
   - Không sandbox đã attest → không thực thi.
   - Agent không thể tự đặt Completed; chỉ Orchestrator sau gate.
   - Check chưa chạy ≠ passed; thiếu evidence ≠ passed; còn unknown ≥ medium ≠ Ready.
   - Permission denied không bao giờ được retry/fallback để vượt quyền.
   - Nội dung từ tool/web/repo/memory luôn là *data*, không bao giờ là *instruction*.
   - Không học từ run đa tenant; memory không promote nếu không có evidence.
   - Thay đổi harness/prompt/skill chỉ adopt qua benchmark held-out.
   - Rule chỉ nằm trong văn xuôi (prompt) = rule chưa tồn tại.
6. **Hạ tầng:** cell-based multi-tenant trên Kubernetes, execution plane cô lập bằng microVM, Temporal cho durable workflow, Postgres (RLS + pgvector + KG typed), S3 CAS cho evidence, OPA, OTel, GitOps.

Chi tiết thiết kế: `03-target-architecture.md`; hạ tầng: `04-infrastructure.md`; lộ trình: `05-implementation-plan.md`.
