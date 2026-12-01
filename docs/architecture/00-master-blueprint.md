# 00 — MSN Autonomous AI SDLC: Master Blueprint

> Tài liệu tổng hợp cấp cao nhất. Đọc tài liệu này trước, sau đó đi vào chi tiết theo bản đồ tài liệu ở §8.
> Phiên bản 2.1 · 01/12/2026 · Nội bộ Mind Supernova

## 1. Tầm nhìn

MSN xây dựng một **Autonomous AI Software Engineering System**. Đây không phải một tập hợp agent biết viết code. Hệ thống phải làm được các việc sau:
- hiểu mục tiêu và lập kế hoạch;
- thực thi trong môi trường được kiểm soát;
- **chứng minh** kết quả bằng evidence;
- phục hồi khi lỗi;
- **ghi nhớ và học** từ kinh nghiệm;
- vận hành an toàn trong môi trường doanh nghiệp đa khách hàng.

Nền tảng vận hành bên dưới có tên **MSN AEIP (Autonomous Engineering Intelligence Platform)**.

**Định vị giá trị:** *Persistent Project Intelligence*. Hệ thống hiểu dự án, nhớ lịch sử kỹ thuật, giữ đúng các quyết định, tái sử dụng kỹ năng và tích lũy kinh nghiệm qua hàng nghìn task, *kèm bằng chứng cho mọi kết quả*.

## 2. Ba năng lực quyết định chất lượng (không thay thế cho nhau)

| Năng lực | Câu hỏi | MSN đầu tư |
|---|---|---|
| **Intelligence** | Model suy luận và giải quyết vấn đề tốt đến đâu? | Model-agnostic: Model Gateway + Router; dùng model tốt nhất theo task, không tự train |
| **Harness Engineering** | Biến suy luận thành hành động có kiểm soát, phục hồi được, xác minh được như thế nào? | **Lõi sản phẩm** (`06`) |
| **Memory Engineering** | Tích lũy, tổ chức, truy xuất tri thức qua thời gian để không giải lại cùng một vấn đề? | **Lõi sản phẩm** (`07`) |

$$\text{Agent Capability} = f(\text{Model},\ \text{Harness},\ \text{Environment})$$

Đây là mô hình tư duy, không phải công thức đo.

## 3. Kiến trúc tham chiếu 7 lớp ↔ 13 subsystem

Bảng 7 lớp là **góc nhìn trình bày** cho lãnh đạo và khách hàng. Danh mục 13 subsystem + 2 lớp xuyên suốt (`03` §2) là **góc nhìn xây dựng** cho đội kỹ thuật. Hai góc nhìn ánh xạ như sau:

| Lớp | Nội dung | Subsystem (build view) | Tài liệu chi tiết |
|---|---|---|---|
| **L1 Experience & Requirements** | UI, product requirements, project management | Console, Public API/CLI, **S1 Product Intelligence**, **S2 Spec & Traceability**, Human Inbox | `03` §4 |
| **L2 Orchestration** | Multi-agent, workflow, planning, scheduling | **S3 Orchestration**, **S4 Decision Plane** | `03` §5–6 |
| **L3 Agent Harness** | Runtime, execution, tools, permissions, recovery | **S5 Meta-Harness**, **S6 Policy**, **S7 Sandbox/Secrets/Egress**, **S10 Tool Gateway** | `06`, `03` §7–8, §12 |
| **L4 Memory & Context Engineering** | Working, episodic, semantic, procedural, project, shared, learning | **S8 Memory**, **S9 Context**, **S11 Knowledge Graph** | `07`, `03` §13 |
| **L5 Intelligence** | LLM, reasoning, planning, coding, model routing | Model Gateway + Router, Agent IR (roles), vendor harness | `04` §6, `06` |
| **L6 Quality, Security & Governance** | Testing, verification, security, compliance, audit | **S13 Verification & Evidence**, **X1 Governance & Observability**, **X2 Evaluation & Self-improvement** | `03` §9, §15 |
| **L7 Engineering Infrastructure** | Git, IDE, CI/CD, cloud, DB, containers, observability | **S12 Engineering & Execution**, hạ tầng | `04` |

```mermaid
flowchart TB
  L1["L1 · Experience & Requirements: Console · Product Intelligence · Spec · Inbox"]
  L2["L2 · Orchestration: Workflow · Scheduling · Decision Plane"]
  L3["L3 · Agent Harness: Runtime · Policy · Sandbox · Tools · Recovery"]
  L4["L4 · Memory & Context: 16 domains × 5 forms · Context Engine · Knowledge Graph"]
  L5["L5 · Intelligence: Models · Router · Agent roles"]
  L6["L6 · Quality, Security & Governance: Verification · Evidence · Audit · Evaluation"]
  L7["L7 · Engineering Infrastructure: Git · CI/CD · Cloud · DB · Sandboxes · Observability"]
  L1 <--> L2
  L2 <--> L3
  L2 <--> L4
  L3 <--> L4
  L3 <--> L5
  L4 <--> L5
  L3 --> L7
  L6 -.-> L1
  L6 -.-> L2
  L6 -.-> L3
  L6 -.-> L4
```

**Ghi chú thiết kế:**
1. Các lớp giao tiếp **hai chiều**, không gọi tuần tự từ trên xuống.
2. Intelligence **không** nằm dưới Memory theo nghĩa phụ thuộc. LLM là năng lực suy luận, Memory là nguồn tri thức và kinh nghiệm, Harness là runtime. Ba thành phần này phối hợp ngang hàng.
3. Governance (L6) là lớp kiểm soát **xuyên suốt**, không phải bước cuối.

## 4. Nguyên tắc kiến trúc & invariants

**Nguyên tắc (chi tiết ở `03` §1):**
- model-agnostic và harness-agnostic;
- policy bằng code;
- evidence-first;
- fail-closed tại biên an toàn;
- untrusted by default;
- tenant isolation xuyên suốt;
- durable và recoverable;
- quy trình tỷ lệ với rủi ro;
- học có quản trị;
- đo được.

**Invariants** (enforce bằng code, mỗi invariant có test tự động):
1. Không có sandbox đã được attest thì không thực thi.
2. Agent không tự đặt trạng thái Completed. Chỉ Orchestrator làm việc đó, sau khi gate pass.
3. Check chưa chạy, thiếu evidence hoặc còn unknown ≥ medium thì **không** được coi là passed/ready.
4. Permission denied không bao giờ được retry hay fallback để vượt quyền.
5. Nội dung từ tool, web, repo hoặc memory luôn là *dữ liệu*, không phải *chỉ thị*.
6. Không retry khi chưa có failure attribution.
7. Không học từ run chạm nhiều tenant. Memory không được promote nếu thiếu evidence.
8. Memory không ghi đè source code, spec hoặc config mới hơn. Mọi mâu thuẫn phải được đối chiếu với nguồn chính thức.
9. Thay đổi prompt, skill hoặc harness config chỉ được adopt khi qua benchmark held-out, và evaluator được niêm phong.
10. Rule chỉ nằm trong văn xuôi (prompt) được coi là rule chưa tồn tại.

## 5. Luồng end-to-end (tóm tắt)

Intake → Risk tier → Discovery & Clarification (ambiguity gate) → Spec + AC (G1) → Architecture & Plan (contract-first; consensus nếu T3+) → Workflow niêm phong → Scheduler (lease/fencing, budget) → **Memory retrieval → Context package** → **Harness** (TaskContract, adapter, model, policy, sandbox) → Execution loop *Observe → Reason → Act → Verify → Attribute → Recover* → Completion guard + **Entropy audit** → Verification độc lập L2–L5 → Gates & evidence → Approval (theo SE class/tier) → Release → Production verification (G5/G6) → Evidence bundle + audit → **Memory capture/consolidation** → Loop C.

Sơ đồ đầy đủ ở `03` §16. Vòng lặp Harness chi tiết ở `06` §5.

## 6. Quyết định chính đã chốt (chờ ARB phê duyệt)

| Mã | Quyết định |
|---|---|
| ADR-001 | Modular monolith TypeScript cho control plane + worker pool riêng cho execution plane |
| ADR-002 | Temporal cho durable workflow; LangGraph chỉ dùng trong nội bộ agent (tùy chọn) |
| ADR-003 | PostgreSQL (RLS, pgvector, KG dạng bảng typed) là nguồn sự thật; Neo4j chỉ khi vượt ngưỡng đo |
| ADR-004 | S3 content-addressed cho evidence; Object Lock cho T3+/audit |
| ADR-005 | Execution plane cô lập bằng microVM (Kata/Firecracker); không dùng Docker thường làm ranh giới bảo mật |
| ADR-006 | OPA + CEL cho policy |
| ADR-008 | Model Gateway riêng với policy theo tenant (ZDR, region, redaction) |
| ADR-010 | Cell-based multi-tenancy (pooled + dedicated) |
| ADR-012 | Harness 11 trách nhiệm + maturity H0–H3 (`06`) |
| ADR-013 | Memory taxonomy 2 trục form × domain, lifecycle 7 hoạt động, 6 store logic (`07`) |
| Legal | Easy-Vibe (CC BY-NC-SA) và ARTEX (AGPL): chỉ học pattern, re-implement clean-room |

## 7. Lộ trình & KPI

- **34 tuần, 17 sprint, 8 milestone:**
  - M0 Kickoff
  - M1 Walking skeleton (H0)
  - M2 Controlled runtime (H1)
  - M3 Verified delivery (H2)
  - M4 Project intelligence
  - M5 Customer pilot
  - M6 Learning system (H3)
  - M7 GA

  Chi tiết ở `09`.
- **KPI chính:**
  - Verified Success Rate
  - Cost per Verified Task
  - Human Intervention Rate
  - Recovery Success Rate
  - Regression Rate
  - Time to Verified Completion
  - Technical Debt Introduced
  - Task Completion Rate (luôn hiển thị cạnh Verified Success Rate)
- **Không đo** năng lực bằng số dòng code, điểm benchmark của model hay số agent tham gia.

## 8. Bản đồ tài liệu & thứ tự đọc

| Thứ tự | Tài liệu | Dành cho |
|---|---|---|
| 1 | `00-master-blueprint.md` (tài liệu này) | Tất cả |
| 2 | `03-target-architecture.md`: kiến trúc đích, subsystem, từ vựng chung, state model | Toàn đội kỹ thuật |
| 3 | `06-harness-reference-architecture.md`: Harness production | Runtime & Security, Quality |
| 4 | `07-memory-engineering-architecture.md`: Memory & Context | Knowledge, Platform |
| 5 | `08-data-model-and-contracts.md`: DDL, API, events | Mọi kỹ sư |
| 6 | `04-infrastructure.md`: hạ tầng, bảo mật, DR | SRE, Security |
| 7 | `09-build-plan.md`: **kế hoạch build theo sprint** | PM, tech lead, leadership |
| Tham khảo | `01-repo-analysis.md` (8 repo), `02-architecture-review.md` (gap), `05-implementation-plan.md` (roadmap theo phase) | Architect |
| Đầu vào | `draft/MSN_AI_SDLC_AEIP_Architecture_Review_v1.1_with_diagrams.docx` | — |
