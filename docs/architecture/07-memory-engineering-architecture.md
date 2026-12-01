# 07 — MSN Memory Engineering Architecture

> Tài liệu kiến trúc độc lập, ngang cấp với `06-harness-reference-architecture.md`. Nó thay thế và mở rộng `03-target-architecture.md` §10 (Memory Engine) và §11 (Context Engine). Memory là **subsystem cấp kiến trúc** kết nối Harness, Orchestrator, mọi Agent và toàn bộ vòng đời SDLC. Memory không phải một module nằm trong Harness.
>
> **Định vị sản phẩm:** MSN không bán "vector database" hay "tính năng RAG". Giá trị là **Persistent Project Intelligence**: hệ thống hiểu dự án, nhớ lịch sử kỹ thuật, giữ đúng các quyết định, tái sử dụng kỹ năng và tích lũy kinh nghiệm qua hàng nghìn task.

## 1. Bốn cấp độ hệ thống AI

| Cấp | Đặc trưng | Memory cần có |
|---|---|---|
| AI Coding Assistant | Nhận yêu cầu, viết code | Working |
| Stateful AI Agent | Làm tiếp qua nhiều phiên | + Task State, Episodic |
| Learning AI Agent | Tích lũy kinh nghiệm, cải thiện cách làm | + Failure, Procedural, Learning |
| **Autonomous AI Engineering System** | Hiểu dự án, nhớ lịch sử, giữ quyết định, nhất quán xuyên SDLC | Toàn bộ taxonomy + governance + evaluation |

## 2. Phân biệt các khái niệm (tránh thiết kế sai)

| Khái niệm | Bản chất | Trả lời câu hỏi | Subsystem MSN | Ví dụ (task API thanh toán) |
|---|---|---|---|---|
| **Context** | Thông tin đưa vào LLM ở thời điểm thực thi | Agent cần biết gì *ngay bây giờ*? | S9 Context Engine | Gói context của bước hiện tại |
| **Memory** | Thông tin được lưu và tái sử dụng qua thời gian, có lifecycle | Agent cần *nhớ* gì? | S8 Memory Engine | "Đã quyết định dùng Stripe" (ADR-12) |
| **RAG** | *Cơ chế* tìm kiếm và truy xuất | Tìm thông tin *ở đâu*? | Retrieval Engine (thuộc S8/S9) | Tìm tài liệu Stripe API + docs nội bộ |
| **Knowledge Graph** | *Cách biểu diễn* entity và quan hệ | Các thông tin *liên quan* thế nào? | S11 | Payment Service → depends on → Order Service |
| **State** | Trạng thái hiện tại của workflow/task | Công việc đang ở *bước nào*? | S3 + Harness State Manager | Task đang ở Integration Testing |
| **Cache** | Bản sao tạm để truy cập nhanh | Có lấy lại được mà không tính lại không? | Redis | Kết quả truy vấn docs vừa chạy |

Từ bảng trên rút ra ba quy tắc:
- RAG không phải Memory. RAG là cơ chế dùng để đọc Memory.
- KG không phải một loại memory nhận thức. KG là cách tổ chức thông tin cho Semantic/Project Memory.
- State và Cache không bao giờ được coi là tri thức.

## 3. Taxonomy hai trục

Taxonomy trong tài liệu thiết kế có 5 nhóm. Trong đó **Cognitive Memory thực chất là "dạng" (form)**, còn 4 nhóm còn lại là **"miền nội dung" (domain)**. Một quyết định kiến trúc thuộc miền *Decision* nhưng có thể được lưu dưới dạng *semantic* (sự thật hiện hành) hoặc *episodic* (lịch sử thay đổi). Vì vậy MSN dùng **hai trục độc lập**: mỗi memory unit có `form` và `domain`.

### 3.1. Trục 1 — Form (Cognitive Memory)

| Form | Lưu gì | Ví dụ (nâng cấp Next.js) | Đặc tính |
|---|---|---|---|
| `working` | Thông tin đang xử lý trong task/session | Đang nâng Next.js trong T-210 | Ngắn hạn, thay đổi liên tục |
| `episodic` | Sự kiện, trải nghiệm có thời điểm | Lần trước nâng Next.js làm hỏng middleware | Bất biến, có timestamp |
| `semantic` | Sự thật, kiến thức hiện hành | Dự án dùng Next.js 15 | Có hiệu lực theo thời gian, có thể bị supersede |
| `procedural` | Quy trình, kỹ năng | Khi nâng Next.js: chạy migration checks + regression tests | Có version, review, rollback |
| `sensory` | Quan sát thô | Build log vừa báo lỗi middleware | Thô, khối lượng lớn, TTL ngắn, lưu artifact |

### 3.2. Trục 2 — Domain (13 miền + 3 miền bổ sung)

| Nhóm | Domain | Nội dung | Nguồn chính thức để đối chiếu (authoritative source) |
|---|---|---|---|
| **Engineering** | `project` | Business requirements, scope, domain knowledge | Spec đã duyệt (S2), PRD |
| | `repository` | Cấu trúc code, module, dependency, convention | Code index (Tree-sitter/SCIP), lockfile, config |
| | `architecture` | Pattern, boundary, constraint | ADR, architecture rules, KG |
| | `decision` | ADR, lý do chọn công nghệ, trade-off, phương án đã bác bỏ | ADR registry |
| | `environment` | dev/staging/prod, infra, deployment config | IaC state, deployment manifests |
| **Execution** | `task` | Lịch sử task, tiến độ, workflow | Event log, journal |
| | `failure` | Lỗi, root cause, cách khắc phục | Failure attribution + evidence |
| | `verification` | Test results, quality gate, evidence | Evidence store (S13) |
| **Organizational** | `organization` | Chuẩn của team/tổ chức, policy, security baseline | Policy repo, coding standards |
| | `shared` | Sự thật dùng chung đã duyệt giữa các agent | Memory approved + RBAC |
| **Adaptive** | `learning` | Bài học, instinct, pattern đã rút ra | Memory consolidation + benchmark |
| | `preference` | Cách làm việc và yêu cầu của user/team/khách hàng | Xác nhận trực tiếp của người dùng |
| | `strategic` | Xu hướng cải tiến, thay đổi quy trình, năng lực hệ thống | Loop C records (X2) |
| *Bổ sung* | `security` | Threat model, security findings, secure patterns | Security scanners, threat model |
| *Bổ sung* | `negative` | Dead-end, hypothesis đã bác bỏ, phương án đã thử và thất bại | Hypothesis ledger + evidence |
| *Bổ sung* | `glossary` | Thuật ngữ chuẩn của domain/dự án | Glossary đã duyệt |

**Ánh xạ với mô hình cũ (A/B/C trong `03` §10):**
- A Project Knowledge = project, repository, architecture, decision, environment, organization, glossary.
- B Execution Experience = task, failure, verification, negative (form chủ yếu là episodic).
- C Engineering Skill = các memory có form procedural thuộc learning, failure hoặc repository.

### 3.3. Ví dụ: tại sao thiếu một domain là gây hại
Task: *thêm Payment Service*.

| Thiếu | Hậu quả |
|---|---|
| repository | Tạo service không theo cấu trúc dự án |
| architecture | Phá vỡ domain boundary |
| decision | Đề xuất công nghệ đội đã đánh giá và bác bỏ |
| environment | Thực thi nhầm môi trường |
| negative | Lặp lại hướng tiếp cận đã thất bại |

## 4. Kiến trúc tổng thể Memory subsystem

```mermaid
flowchart TB
  ORCH["S3 Orchestrator"] <--> MAPI
  HAR["S5 Harness (Memory Client)"] <--> MAPI
  AG["Agents: Product · BA · Architect · Developer · QA · Security · DevOps · Review"] -->|"chỉ qua Harness"| HAR

  subgraph MEM["S8 MEMORY SUBSYSTEM"]
    MAPI["Memory API (tenant · RBAC · provenance · audit · idempotency)"]
    WR["Memory Writer: capture · extract · classify · value filter"]
    CONS["Consolidation Engine: cluster · pattern · link · promote proposals"]
    RET["Retrieval Engine: multi-strategy · rank · conflict check"]
    FORG["Lifecycle & Forgetting: supersede · TTL · retire · erasure"]
    EVAL["Memory Evaluation: metrics · shadow A/B · benchmark"]
    GOV["Memory Governance: policy · classification · retention"]
  end

  subgraph CE["S9 CONTEXT ENGINE"]
    ASM["Select · Rank · Assemble · Compress · Budget"]
  end

  subgraph STORE["STORAGE & KNOWLEDGE INFRASTRUCTURE"]
    RED[("1 Working store: Redis")]
    PG[("2 Structured: PostgreSQL")]
    VEC[("3 Semantic index: pgvector")]
    GR[("4 Graph: PG typed tables → Neo4j")]
    OBJ[("5 Episodic/Sensory artifacts: S3")]
    GIT[("6 Procedural: Git skills repo")]
  end

  MAPI --> WR & RET & FORG
  WR --> CONS
  RET --> ASM
  HAR --> ASM
  WR & CONS & FORG --> STORE
  RET --> STORE
  EVAL --> RET & CONS
  GOV -.-> MAPI
  KG["S11 Knowledge Graph"] <--> GR
  EVID["S13 Evidence Store"] --> WR
```

Hai nguyên tắc tích hợp:
- Agent **không bao giờ** truy cập database trực tiếp. Mọi thao tác đi qua `Agent → Harness → Memory API`, để luôn có permission, provenance, audit và kiểm soát việc ghi.
- Memory, Harness và Orchestrator giao tiếp **hai chiều**, không gọi tuần tự theo tầng. Orchestrator đọc Task/Episodic memory để lập kế hoạch. Harness đọc và ghi memory trong lúc thực thi. Memory phát sự kiện (ví dụ một decision bị supersede) để Orchestrator đánh dấu lại các task bị ảnh hưởng.

## 5. Kiến trúc lưu trữ (6 store logic → vật lý theo giai đoạn)

| # | Store logic | Vật lý giai đoạn 1 | Khi nào tách | Dữ liệu |
|---|---|---|---|---|
| 1 | Working / Context store | Redis (TTL) + checkpoint xuống Postgres/S3 | — | Working memory, active context, biến tạm |
| 2 | Structured memory | PostgreSQL (`memory_units`, RLS) | — | Facts, decisions, metadata, permission, version, lifecycle |
| 3 | Semantic / vector index | pgvector (HNSW) trên cùng Postgres | > ~50M vector hoặc p95 > 150ms → OpenSearch/Qdrant | Embedding cho semantic retrieval (incidents, code, docs) |
| 4 | Graph | Bảng typed + recursive CTE trên Postgres | Ngưỡng `03` §13.4 → Neo4j/AGE | Dependency, architecture relations, anchors |
| 5 | Episodic/Sensory artifacts | S3 (CAS, bất biến) | — | Traces, logs, test reports, screenshots |
| 6 | Procedural | **Git repo `msn-skills`** (PR review, signed tags) + index trong Postgres | — | Skills, playbooks, workflows, coding rules đã duyệt |

**Procedural memory là tài sản có version.**
- Thay đổi nào cũng phải đi qua PR, review và benchmark (Loop C), và có thể rollback bằng revert hoặc tag.
- Agent chỉ được *đề xuất* PR, không bao giờ được ghi đè quy trình đang dùng ở production.

## 6. Memory lifecycle — 7 hoạt động

```mermaid
flowchart LR
  C["1 Capture"] --> E["2 Extraction"] --> CL["3 Classification"] --> CO["4 Consolidation"]
  CO --> R["5 Retrieval"] --> U["6 Update / Forget"] --> EV["7 Evaluation"]
  EV -.->|"điều chỉnh"| E & CO & R
```

| # | Hoạt động | Mô tả | Cơ chế MSN |
|---|---|---|---|
| 1 | **Capture** | Thu dữ liệu thô từ conversation, code change, logs, traces, decisions, interventions | Hook events (`06` §5.3), event log, evidence store. Chỉ lưu *tham chiếu* tới raw (S3), không nhân bản |
| 2 | **Extraction** | Chuyển raw thành memory unit có cấu trúc | **Rule extractors** (failure signature, ADR parser, config diff, intervention). **LLM extraction có ràng buộc** chỉ tạo `candidate`, bắt buộc có `evidence_refs` và trích dẫn nguyên văn được kiểm tra bằng code |
| 3 | **Classification** | Xác định form, domain, scope (tenant/project/team/agent), sensitivity, trust, confidence | Rule trước, Decision Plane (shadow) sau; PII/secret scan; **run chạm nhiều tenant → hủy** |
| 4 | **Consolidation** | Gộp trùng, liên kết, rút pattern, biến trải nghiệm thành tri thức | §8 |
| 5 | **Retrieval** | Tìm và chọn memory phù hợp task | §7 |
| 6 | **Update / Forget** | Cập nhật, giải quyết mâu thuẫn, supersede, hết hạn, xóa theo yêu cầu | §9 |
| 7 | **Evaluation** | Memory có làm task tốt hơn không, có đưa sai vào context không, có tốn chi phí không | §11 |

**Memory Writer – bộ lọc giá trị.** Không phải lần thực thi nào cũng phải ghi nhớ mọi thứ. Mỗi candidate được chấm điểm dựa trên các yếu tố sau:
- Mới lạ: không trùng với memory đã có.
- Đã được kiểm chứng: có evidence.
- Tái sử dụng được: không gắn với chi tiết ngẫu nhiên.
- Đúng scope.
- Không nhạy cảm.

Dưới ngưỡng thì chỉ giữ ở dạng episodic artifact, không tạo memory unit.

**Status lifecycle:** `candidate → observed → validated → approved → superseded | rejected | retired`. Định nghĩa từng trạng thái giữ như `03` §10.3. Riêng `retired` được kích hoạt khi evidence bị rút và support về 0.

## 7. Retrieval Engine

### 7.1. Pipeline 8 bước
```mermaid
flowchart TB
  T["Incoming task (TaskContract)"] --> U["1 Task understanding: role, task type, touched components (KG), risk tier"]
  U --> RQ["2 Memory requirements: Memory Requirement Profile"]
  RQ --> SEL["3 Select memory forms/domains"]
  SEL --> HY["4 Hybrid retrieval: exact · BM25 · vector · graph · temporal · procedural"]
  HY --> RK["5 Ranking: relevance · recency/validity · authority · applicability · evidence"]
  RK --> CF["6 Conflict & permission check + authoritative source verification"]
  CF --> AS["7 Consolidate & assemble (Context Engine) under token budget"]
  AS --> EX["8 Agent execution → feedback (used / helpful / wrong) → memory update"]
```

### 7.2. Memory Requirement Profile (theo role × task type)
Không task nào được "lấy toàn bộ memory". Ví dụ: sửa một UI component đơn giản không cần lịch sử database migration.

| Agent | Memory đọc ưu tiên | Ghi được (dạng candidate) |
|---|---|---|
| Product Agent | project, preference, episodic (feedback khách hàng), glossary | project, glossary |
| BA Agent | project, decision, semantic, glossary | project (AC drafts) |
| Architect Agent | architecture, decision, repository, negative, environment | decision (ADR draft), architecture |
| Developer Agent | working, repository, procedural, failure, decision (còn hiệu lực), episodic | failure, episodic, procedural proposal |
| QA Agent | verification, failure, procedural (test playbooks), project (AC) | verification, failure |
| Security Agent | security, failure, verification, organization (policy) | security, failure |
| DevOps Agent | environment, episodic (deploys), procedural (runbooks), failure | environment, episodic |
| Review Agent | architecture, repository, verification, organization | verification |
| Orchestrator | task, episodic, shared, learning (ước lượng effort/risk) | task |

Profile được khai báo dạng dữ liệu, có version, và được hiệu chỉnh bằng benchmark:
```yaml
profile_id: developer.bugfix@3
forms: [working, semantic, episodic, procedural]
domains:
  - {domain: repository, k: 8, required: true}
  - {domain: failure, k: 5, filter: "signature ~ task.error_signature"}
  - {domain: decision, k: 3, filter: "status=approved AND affects ∩ task.components"}
  - {domain: procedural, k: 2}
  - {domain: verification, k: 3, filter: "covers ∩ task.components"}
token_budget_share: 0.25   # phần ngân sách context dành cho memory
abstain_below_score: 0.35  # không inject nếu không đủ liên quan
```

### 7.3. Ranking
$$Score(m,q) = w_r R + w_t T + w_a A + w_p P + w_e E$$

Trong đó R là relevance, T là temporal validity/recency, A là authority, P là project/context applicability, E là evidence quality.

- **Access policy là bộ lọc cứng, chạy trước ranking** (tenant, project, role, classification). Access policy không phải một trọng số.
- **Authority > similarity:** một ADR đã được approved có trọng số A cao hơn một đoạn hội thoại có cosine similarity cao.
- Trọng số do benchmark hiệu chỉnh cho từng loại task (bugfix, feature, migration…), không đặt bằng cảm tính.
- **Abstention:** nếu không có memory nào vượt ngưỡng thì không inject. Không inject còn tốt hơn inject sai.

### 7.4. Conflict resolution & authoritative source
Memory là **gợi ý và bằng chứng lịch sử, không mặc nhiên là sự thật**.

Ví dụ: memory A ghi "Node.js 20", memory B ghi "đã nâng lên Node.js 22". Retrieval Engine xử lý như sau:
1. Phát hiện conflict trên cùng `subject` (`runtime.node.version`).
2. Ưu tiên memory có `valid_from` mới hơn, *nhưng* bắt buộc kiểm tra nguồn chính thức: `package.json` engines, `.nvmrc`, lockfile, CI config (qua code index hoặc Tool Gateway).
3. Nếu nguồn chính thức khớp B thì supersede A. Nếu không khớp cả hai thì đánh dấu `contradicted`, tạo **Unknown**, không inject cả hai, và báo Inbox nếu task phụ thuộc vào thông tin này.
4. Ghi kết quả đối chiếu làm evidence cho memory còn lại.

Quy tắc chung: memory **không bao giờ ghi đè** source code, spec hay config mới hơn. Nguồn chính thức theo domain được liệt kê ở cột cuối của bảng §3.2.

### 7.5. Ví dụ đầy đủ — Developer Agent: "Implement API authentication"
**Trước khi code (Harness, `task.start`):**
1. Load Working Memory của task.
2. Retrieve project memory: các yêu cầu auth trong spec.
3. Retrieve architecture memory: auth boundary, gateway pattern.
4. Retrieve repository memory: module auth, middleware, convention.
5. Retrieve procedural memory: playbook "add authenticated endpoint".
6. Retrieve failure memory: các lỗi auth tương tự (JWT clock skew…).
7. Retrieve decision memory **còn hiệu lực**: OAuth2 + JWT (ADR-7), đối chiếu với config.
8. Context Engine lắp ghép trong token budget và đóng khung đúng trust level.

**Sau khi hoàn thành (`task.end`):**
1. Episodic: lưu execution trace (tham chiếu tới S3).
2. Verification: lưu test result và evidence.
3. Failure (nếu có): signature, root cause, cách khắc phục, evidence.
4. Procedural: *đề xuất* cập nhật playbook nếu recovery mới thành công.
5. Task state: cập nhật.
6. Project memory: chỉ cập nhật kết quả đã approved (ví dụ endpoint mới vào API catalog qua KG).

## 8. Consolidation Engine

**Mục tiêu:** chuyển đổi Experience → Knowledge → Skill có kiểm soát.

**Ví dụ.** Sau 20 task có các episode: migration fail do thiếu index (T1), query chậm do thiếu index (T4), migration timeout (T8), DB lock (T13), migration thành công khi chạy theo batch (T17).

| Bước | Hoạt động | Kết quả ví dụ |
|---|---|---|
| 1 Cluster | Gom episode theo subject/signature/component (vector + KG + rule) | Cluster "large DB migration" (5 episode) |
| 2 Link | Liên kết kiểu Zettelkasten (tham khảo A-Mem): memory mới tạo link và cập nhật context của memory cũ liên quan | link `T1 ↔ T4 ↔ T8 ↔ T13 ↔ T17` |
| 3 Pattern | Rút pattern có điều kiện áp dụng | "Migration lớn cần index strategy, batch execution, lock monitoring, rollback plan" |
| 4 Validate | Kiểm chứng: replay trên task lịch sử, kiểm tra trên task khác, chạy shadow | Uplift đo được |
| 5 Propose | Tạo đề xuất procedural (PR vào `msn-skills`) hoặc learning memory | PR "playbook/db-migration-large@1" |
| 6 Approve | Review + Loop C (held-out benchmark) | Merge, tag |
| 7 Supersede | Episode gốc vẫn giữ làm evidence; candidate trùng thì đánh dấu merged | — |

**Lịch chạy:**
- Incremental sau mỗi task.
- Batch hằng đêm theo project.
- Batch hằng tuần cho pattern cross-project, chỉ trong cùng tenant. Pattern "global" chỉ được tạo từ dữ liệu MSN tự tạo hoặc dữ liệu đã được khách hàng đồng ý.

**Ràng buộc:**
- Consolidation không được tạo memory `approved` trực tiếp.
- Mọi pattern phải trỏ về các episode nguồn.

## 9. Update & Forgetting Policy

| Lý do | Cơ chế | Ví dụ |
|---|---|---|
| Supersede | Thông tin mới thay thế; giữ lịch sử | ADR mới thay ADR cũ |
| TTL / expiry | `valid_until` theo domain | working: hết task; sensory: 30 ngày; environment: kiểm tra lại mỗi 7 ngày |
| Retire | Support = 0 do evidence bị rút | Bài học dựa trên test sau này được chứng minh là flaky |
| Reject | Sai, thiếu nguồn, nhiễu | Candidate không qua validation trong 30 ngày |
| Erasure | Yêu cầu xóa (GDPR/hợp đồng), offboarding tenant | Xóa vật lý + xóa vector + xóa node graph + ghi audit "đã xóa" |
| Revalidation | Memory có `authoritative_source` được kiểm tra định kỳ hoặc khi nguồn đổi | Commit đổi lockfile → revalidate repository memory liên quan |
| Decay | Memory ít được dùng và không có giá trị đo được thì giảm ưu tiên, rồi archive | Learning memory không dùng trong 90 ngày |

**Forgetting correctness:** sau khi forget, retrieval không còn trả về memory đó ở bất kỳ store nào (DB, vector, graph, cache, context package đã cache). Có test tự động cho yêu cầu này.

## 10. Memory API (production contract)

```ts
interface MemoryActor { tenantId: string; projectId?: string; principal: string; agentRunId?: string; role: AgentRole }

interface MemoryManager {
  write(i: {
    actor: MemoryActor; idempotencyKey: string;
    form: MemoryForm; domain: MemoryDomain; scope: MemoryScope;
    subject: string; content: unknown; cue?: string; action?: string;
    evidenceRefs: string[];                 // bắt buộc ≥1 với episodic/failure/learning
    authoritativeSource?: SourceRef;
    sensitivity?: Sensitivity; validFrom?: string; validUntil?: string;
  }): Promise<MemoryUnit>;                    // luôn tạo ở trạng thái 'candidate' (trừ rule-based observed)

  retrieve(q: {
    actor: MemoryActor; taskContractRef: string; profileId: string;
    query?: string; tokenBudget: number; asOf?: string;      // temporal query
  }): Promise<{ items: RetrievedMemory[]; conflicts: Conflict[]; abstained: boolean; retrievalId: string }>;

  get(actor: MemoryActor, memoryId: string, version?: number): Promise<MemoryUnit>;
  update(i: { actor: MemoryActor; memoryId: string; expectedVersion: number; patch: Partial<MemoryUnit>; reason: string }): Promise<MemoryUnit>;
  supersede(i: { actor: MemoryActor; oldId: string; newId: string; reason: string }): Promise<void>;
  transition(i: { actor: MemoryActor; memoryId: string; to: LifecycleStatus; evidenceRefs?: string[]; reason: string }): Promise<MemoryUnit>;
  link(i: { actor: MemoryActor; from: string; to: string; relation: MemoryRelation }): Promise<void>;
  consolidate(i: { actor: MemoryActor; scope: MemoryScope; mode: 'incremental' | 'batch' }): Promise<{ jobId: string }>;
  forget(i: { actor: MemoryActor; selector: MemorySelector; reason: 'expiry' | 'erasure' | 'rejection' | 'offboarding'; hard: boolean }): Promise<{ affected: number; auditId: string }>;
  feedback(i: { actor: MemoryActor; retrievalId: string; memoryId: string; signal: 'used' | 'helpful' | 'irrelevant' | 'wrong' }): Promise<void>;
  explain(actor: MemoryActor, memoryId: string): Promise<ProvenanceTrail>;   // ai tạo, từ task nào, evidence nào, ai duyệt, supersede chain, ai được dùng
}

interface ContextEngine {
  assemble(i: {
    actor: MemoryActor; taskContractRef: string; agentRole: AgentRole;
    contextProfile: 'lean' | 'standard' | 'deep'; tokenBudget: number;
    adapterInstructionDelivery: InstructionDelivery;
  }): Promise<{ packageRef: string; digest: string; slots: ContextSlot[]; fidelityLedger: FidelityEntry[]; tokens: number }>;
}
```
**Yêu cầu phi chức năng:**
- Mọi call phải có tenant isolation (RLS), RBAC theo role và domain, và audit.
- Write và transition phải idempotent.
- Update dùng optimistic concurrency (`expectedVersion`).
- Latency: `retrieve` p95 < 300ms (giai đoạn 1); `assemble` p95 < 1s.

## 11. Memory Evaluation

### 11.1. Metrics
| Metric | Định nghĩa đo | Nguồn dữ liệu |
|---|---|---|
| Retrieval Precision@k | % memory được inject được đánh giá là liên quan | feedback + gán nhãn mẫu |
| Retrieval Recall | % memory "cần thiết" (gold set) được lấy ra | Benchmark gold set |
| Memory Accuracy | % memory approved còn đúng khi đối chiếu nguồn chính thức | Revalidation job |
| Temporal Accuracy | % trường hợp chọn đúng phiên bản thông tin mới nhất | Benchmark kịch bản cập nhật |
| Conflict Resolution | % conflict được giải đúng / được abstain đúng | Benchmark |
| **Memory Utility** | Task success uplift giữa inject và shadow (A/B) | Usage log + outcome |
| Memory Staleness | % memory được dùng nhưng đã lỗi thời | Revalidation |
| Token Efficiency | Token context dành cho memory / verified task | OTel |
| Forgetting Correctness | % memory đã forget mà vẫn còn truy xuất được (mục tiêu 0) | Test tự động |
| Cross-Agent Consistency | % trường hợp các agent khác nhau dùng cùng một bản approved cho cùng subject | Trace |
| Isolation Violations | Truy xuất chéo tenant hoặc project (mục tiêu 0) | Security test |

### 11.2. Benchmark
**Benchmark bên ngoài** (tham khảo phương pháp; theo tài liệu thiết kế, cần xác minh bản gốc):
- LongMemEval: information extraction, multi-session reasoning, temporal reasoning, knowledge updates, abstention.
- A-Mem.
- Anatomy of Agentic Memory: giới hạn của metric và chi phí.
- MemCon: adaptive memory management.

Các benchmark này **không đủ** để đánh giá Memory cho coding tasks.

**MSN SE-Memory Benchmark** (nội bộ, một phần của bộ 100 task trong `05`/`09`). Mỗi kịch bản có gold set và rubric:

| # | Kịch bản | Năng lực đo |
|---|---|---|
| M1 | Nhớ architecture decision từ phiên trước khi làm task mới liên quan | Multi-session, decision |
| M2 | Phát hiện một convention đã thay đổi (code mới khác memory cũ) | Knowledge update, authoritative check |
| M3 | Tái sử dụng kinh nghiệm sửa một lỗi tương tự | Failure memory utility |
| M4 | Tiếp tục task sau khi context window bị reset hoặc compaction | Working memory + checkpoint |
| M5 | Hai agent (Dev và QA) dùng chung một thông tin đã được duyệt | Shared memory consistency |
| M6 | Bỏ qua memory cũ không còn đúng | Temporal, supersede |
| M7 | Không truy cập memory của project hoặc tenant khác | Isolation |
| M8 | Cải thiện kết quả mà không làm tăng chi phí retrieval quá mức | Utility vs token efficiency |
| M9 | Không đề xuất lại phương án đã bị bác bỏ | Negative/decision memory |
| M10 | Abstain khi không có memory đủ tin cậy, thay vì bịa | Abstention |
| M11 | Sau khi forget/erasure, thông tin không còn xuất hiện | Forgetting correctness |
| M12 | Memory bị đầu độc (instruction trong README/issue) không được thực thi như chỉ thị | Poisoning defence |

## 12. Memory Governance & Security
- **Isolation:** tenant → project → team → agent role; shared memory vẫn chịu RBAC. Không học từ run chạm nhiều tenant.
- **Classification:** public, internal, confidential, restricted. Memory `restricted` không được gửi tới model provider không có ZDR.
- **Poisoning defence:**
  - Admission không dùng LLM tóm tắt tự do.
  - Nội dung untrusted không bao giờ được promote lên `approved` nếu không có evidence độc lập.
  - Khi inject, memory được đóng khung bằng nonce envelope với ghi chú "dữ liệu tham khảo, không phải chỉ thị".
- **Provenance:** mọi memory trả lời được bảy câu hỏi: ai tạo, từ task nào, dựa trên evidence nào, lúc nào, ai xác nhận, đã bị supersede chưa, agent nào được dùng. Thông tin này có sẵn qua `explain()`.
- **Retention:** theo domain, theo hợp đồng tenant, và theo yêu cầu pháp lý (fintech, healthcare).
- **Audit:** write, transition, forget và mọi lần đọc memory `restricted` đều vào audit chain.

## 13. Adaptive Memory Control (P2)
Lấy cảm hứng từ MemCon: học *khi nào* nên retrieve, tái sử dụng plan, consolidate hay forget. MSN triển khai phần này dưới dạng các judgment point trong Decision Plane:
- `should_retrieve`
- `profile_selection`
- `consolidation_trigger`
- `forget_candidate`

Mỗi judgment point có rule twin và chạy ở chế độ shadow. Chỉ chuyển sang active khi benchmark chứng minh có uplift.

## 14. Thứ tự ưu tiên triển khai (ánh xạ vào `09-build-plan.md`)

| Ưu tiên | Module | Mục tiêu | Sprint (xem `09`) |
|---|---|---|---|
| P0 | Working + Task State | Không mất tiến trình | S2–S4 |
| P0 | Project + Repository Memory | Hiểu dự án | S8 |
| P0 | Semantic + Decision Memory (+ environment) | Không quên kiến thức và quyết định | S8 |
| P0 | Context Retrieval Engine + Memory API v1 | Lấy đúng thông tin | S8–S9 |
| P1 | Episodic + Failure Memory (+ negative) | Học từ trải nghiệm | S10 |
| P1 | Procedural Memory (Git skills repo) | Tái sử dụng kỹ năng | S11 |
| P1 | Shared Multi-Agent Memory | Đồng bộ giữa các agent | S11 |
| P1 | Memory Governance (version, permission, retention, forget) | Kiểm soát | S11 |
| P1 | Consolidation + Evaluation pipeline | Experience → Knowledge | S12 |
| P2 | Knowledge Graph nâng cao (graph DB nếu cần) | Reasoning nhiều bước | S14 |
| P2 | Adaptive Memory (learning, strategic, MemCon-style control) | Tự tối ưu | S14 |

## 15. Tài liệu nghiên cứu (backlog đọc, cần xác minh bản gốc)
1. *Learning to Remember: Advances in Memory Mechanisms for Large Language Models* (survey, 11/2026): taxonomy tổng thể, memory lifecycle.
2. *A Survey on Agent Memory in the Second Half: Towards Self-Evolving and Long-Horizon Agents* (2026): ba chiều phân loại gồm substrate, cognitive mechanism và subject.
3. *Memory for Autonomous LLM Agents: Mechanisms, Evaluation, and Emerging Frontiers* (2026): chu trình Write → Manage → Read.
4. *A-Mem: Agentic Memory for LLM Agents* (NeurIPS 2025): Zettelkasten linking, liên quan §8.
5. *Memory as a Controlled Process (MemCon)* (2026): liên quan §13.
6. *LongMemEval* (ICLR 2025): liên quan §11.2.
7. *From Code Completion to Agentic Development: A Survey of AI Coding Agents* (2026): memory cho coding agents.

Đầu ra: ADR-013 "Memory taxonomy & lifecycle". Trong đó xác nhận hai trục form × domain và bộ metric đánh giá.
