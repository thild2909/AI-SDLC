# 11 — Đối chiếu hệ thống với chuẩn Agentic AI (02/12/2026)

Đối chiếu từng khái niệm và flow trong bộ chuẩn Agentic AI (loại agent, vai trò, các flow, memory và context,
kỹ thuật nâng cao, hallucination, harness) với code thật của repo v3. Ký hiệu:

- **✅** có đầy đủ
- **🟡** có một phần
- **⛔** chưa có hoặc không làm theo chủ đích; luôn kèm lý do và ảnh hưởng tới độ thông minh và hiệu quả

Hai lớp agent được đánh giá riêng khi chúng khác nhau:

- **Platform agents:** BA, Architect, Planner, Developer, QA, Security, Reviewer, Verifier, DevOps. Chạy qua
  orchestrator (Temporal) → LangGraph → harness-runner, với tool-gateway, guard, ai và model-gateway hỗ trợ.
- **Workspace assistant:** agent chat trong console (`apps/console/lib/server/assistant.ts`, Claude Agent SDK).
  Xem `docs/modules/workspace-assistant.md`.

Mục 13 liệt kê những gì đã bổ sung trong đợt rà soát này.

---

## 1. Phân loại theo kiến trúc (Agent types)

| Loại | | Hiện thực |
|---|---|---|
| Simple Reflex | ✅ | Hook profile và `decide()` theo capability (harness `loop/controller.go`); shell analyzer của guard; builtin policy của PDP |
| Model-Based | ✅ | `LoopState` được journal và checkpoint (harness); `FeatureState` (LangGraph, Postgres checkpointer); knowledge graph |
| Goal-Based | ✅ | Acceptance criteria trong TaskContract, completion guard, gate G1–G6. Graph không đóng task nếu chưa có verdict `passed`. Workspace assistant: vòng goal → plan → evaluate |
| Utility-Based | 🟡 | Có hàm tiện ích cho memory (`ranking.py`), cho RAG (RRF + reranker) và cho thứ tự task (critical path). Chưa có lựa chọn model theo kỳ vọng chi phí × xác suất thành công; điểm `model_tier` của decision plane đang chạy shadow để gom dữ liệu trước |
| Learning | 🟡→✅ | `record_task_outcome` khi task kết thúc (feedback cho memory); Loop C candidate → held-out → approve → adopt/rollback qua admin API; skill do consolidation đề xuất; decision plane đo agreement. **Còn thiếu:** chưa cấu hình held-out evaluator thật và chưa có trainset cho DSPy → xem 14.3 |
| Planning | ✅ | `rule_plan`/model planner + consensus planner→architect→critic; Workspace assistant `update_plan` |
| Tool-Calling | ✅ | tool-gateway (registry, schema, policy, MCP, connector); local tools của harness có schema; MCP tools của assistant |
| Autonomous | ✅ (có giới hạn) | Autonomy L0–L4 theo risk tier; breaker; budget. Assistant: Autonomous chỉ khi admin cho phép, hành động tác động lớn vẫn phải xác nhận |
| Multi-Agent System | ✅ | FeatureGraph: mỗi task theo vai trò là một agent; verifier chạy khác vendor |

## 2. Vai trò Agent trong doanh nghiệp

| Vai trò | | Hiện thực / lý do |
|---|---|---|
| Supervisor | 🟡 (chủ đích) | Supervisor tất định: Temporal lifecycle + router của LangGraph; nay có thêm re-plan có giới hạn và các judgment point (shadow). Không dùng LLM-supervisor: xem 14.1 |
| Planner | ✅ | Vai trò `planner` + `product/planning.py` (decomposition, dependency, priority/critical path, task devops) |
| Research | 🟡 | `product/discovery.py`, capability web.fetch. Một phiên khác đang xây `research/` (tìm kiếm và tổng hợp từ nhiều nguồn) |
| RAG | ✅ | Context Engine + HybridRetriever (vector + BM25 → RRF → **reranker** → evidence check) |
| Retrieval | ✅ | Memory: pipeline 8 bước. Code RAG: `knowledge/rag` |
| Re-ranking | ✅ (mới) | `knowledge/rag/rerank.py`: LexicalReranker (rule) và LlmReranker (model), có giới hạn chi phí |
| Verification | ✅ | Vai trò verifier (read-only, khác vendor), gate G0–G6, completion guard, kiểm tra claim và citation (mới), groundedness (mới) |
| Critic | 🟡 | `critique()` rule-based trong consensus planning; review agent dùng LLM. Chưa có LLM-critic cho plan, vì critic tất định chặn được loại lỗi đã biết, không tốn chi phí và lặp lại được |
| Coding | ✅ | Vai trò developer qua adapter claude-code/codex trong sandbox |
| Testing | ✅ | Vai trò qa, skill tdd/test-design, required checks |
| Browser | 🟡 | Có contract `browser.qa` (Playwright) nhưng chưa có runner thật trong sandbox: xem 14.5 |
| Data / SQL | ⛔ (chủ đích) | Xem 14.4 |
| Security | ✅ | Vai trò security, guard Rust, review SAST/SCA/secret scan |
| Monitoring | 🟡 | Release verify tất định (smoke, canary, telemetry) + rollback tự động; chưa có LLM-SRE agent: xem 14.6 |
| Human-in-the-loop | ✅ | Inbox (question/approval/escalation), `interrupt()` của LangGraph, `requestApproval` của harness, proposal của assistant |

## 3. Các flow cốt lõi

### 3.1 Basic Agent Loop (Input → Reasoning → Planning → Tool selection → Action → Observation → Evaluation → pass/re-reason)
- **Platform ✅:** Observe → Reason → Act → Verify → Attribute → Recover trong harness. Đạt thì claim đi qua completion guard,
  entropy check và gate. Không đạt thì attribution → repair, hoặc **re-plan** khi lỗi thuộc spec (mới), hoặc escalate.
- **Assistant ✅ (mới):** prompt vòng lặp 6 bước + `update_plan` + **Decision Gate** bằng hook `Stop`:
  - đã lập kế hoạch hoặc đã hành động mà chưa đánh giá thì chưa được trả lời;
  - "partially achieved" còn bước mở thì lập kế hoạch lại một lần;
  - link entity trong câu trả lời không có trong kết quả tool thì phải kiểm chứng lại;
  - tối đa 3 lần chặn (`agent-gate.ts`).

### 3.2 Planning flow
| Kỹ thuật | | Hiện thực |
|---|---|---|
| Task Decomposition | ✅ | Vertical slice theo AC + contract/threat/QA/docs/review/verify |
| Task Prioritization | ✅ (mới) | `planning.prioritize`: đường dài nhất theo budget; `priority` và `critical_path` truyền qua consensus notes |
| Dependency Management | ✅ | `depends_on`, contract-first, join, tuần tự hoá khi xung đột ownership |
| Re-planning | ✅ (mới) | Critic hoặc người yêu cầu thay đổi plan; **orchestrator re-plan sau lỗi thực thi thuộc spec hoặc khi người chọn "replan"** (`MaxReplans`, GetVersion `wil-replan`) |
| Hierarchical Planning | 🟡 | Hai cấp: work item → plan task, và task → các turn của agent. Không có sub-plan lồng nhau: xem 14.2 |

### 3.3 Tool Calling flow
Chọn tool → sinh tham số → **validate schema** → thực thi → trả kết quả cho LLM: **✅** ở cả ba nơi:
- tool-gateway: zod/JSON Schema trước mọi side effect;
- local tools của harness: schema (mới);
- tool của assistant: zod, kiểm tra ngữ nghĩa, idempotency key (mới).

Tool Schema, Tool Routing (CapabilityRouter, fallback theo posture), Tool Registry (có version), MCP, Skills và
Function calling: **✅**.

### 3.4 Verification flow (hạn chế hallucination)
| Kỹ thuật | | Hiện thực |
|---|---|---|
| Verification agent vs evidence | ✅ | Verifier khác vendor, AC verdict theo evidence id |
| Check against evidence / Groundedness | ✅ (mới) | `verification/groundedness.py`: tách claim, citation phải tồn tại, ký hiệu/số phải có trong evidence; chế độ model hỏi hai câu đóng. Assistant: grounding check trên link entity |
| Fact verification | ✅ (mới) | Như trên, cho văn bản tự do (summary, finding của review: `ground_findings`) |
| Citation validation | ✅ (mới) | Harness từ chối completion claim trích evidence id không tồn tại (`claimcheck.go`); groundedness kiểm tra `[E1]`/`[evidence:id]` |
| Schema validation | ✅ (mới) | Completion claim được kiểm theo `output_schema` của vai trò (bật bằng `MSN_HARNESS_AGENT_ROLES_DIR`) |
| Rule-based validation | ✅ | Gate tất định G0–G6/GD, completion guard, entropy |
| Cross-checking | 🟡 | Verifier khác vendor; phát hiện xung đột memory và nguồn có thẩm quyền; self-consistency k mẫu. Chưa có đồng thuận N nguồn cho câu trả lời tự do: xem 14.7 |
| LLM-as-a-Judge | ✅ | Judge câu hỏi đóng (attribution, decision plane, groundedness), có **self-consistency** (`MSN_JUDGE_SELF_CONSISTENCY_K`) |
| Human review | ✅ | Escalation, approval review, Inbox |
| Decision gate approve / retry | ✅ | `execute.go` (passed / needs_fix / replan / escalate); assistant Stop-hook gate |

### 3.5 Multi-Agent flow và pattern
| Pattern | | |
|---|---|---|
| Supervisor | 🟡 (chủ đích) | Supervisor tất định: xem 14.1 |
| Sequential | ✅ | Cạnh `depends_on` |
| Parallel | ✅ | Fan-out và join trên DAG |
| Hierarchical | 🟡 | Temporal → LangGraph → harness (3 cấp cố định), không có department supervisor: xem 14.2 |
| Handoff | ✅ | Output contract của upstream được truyền cho downstream; verifier nhận claim của builder |
| Debate | 🟡 | Vòng planner/architect/critic (rule) + review LLM. Không có tranh luận nhiều LLM: xem 14.7 |
| Consensus | ✅ | Consensus planning bắt buộc cho T3+; self-consistency cho judge |
| Swarm | ⛔ (chủ đích) | Xem 14.1 |

### 3.6 Long-running task flow
Create task → save state → execute step → checkpoint → classify error → retry policy → resume / terminal: **✅**
(Temporal history, journal hash-chain, checkpoint + resume, `errors.go`, `herr`).

| Khái niệm | | |
|---|---|---|
| Persistence / Checkpoint / Resume | ✅ | Platform. Assistant: chat lưu ở trình duyệt; mỗi lượt là một request, không có tác vụ dài |
| Retry / Exponential backoff | ✅ | Temporal `BackoffCoefficient 2`; harness `RetryBackoff` (mới, đồng bộ RATE_LIMITED/BUSY với orchestrator); outbox backoff (mới) |
| Timeout | ✅ | Start-to-close, heartbeat, wall-clock budget, deadline toàn chuỗi của tool-gateway |
| Dead Letter Queue | ✅ (mới) | `events.outbox_dead_letters` + API requeue cho admin; task lỗi vĩnh viễn nằm ở `escalated`/`failed` |
| Idempotency | ✅ | Side-effect ledger, claim/fencing; key bắt buộc cho SE2+; **tạo work item idempotent** (mới, dùng cho assistant) |
| Compensation | ✅ | Mọi trạng thái kết thúc khác `done` đều dọn graph, task và lease; rollback release |
| Human Escalation | ✅ | Inbox; SLA breach → escalate |

### 3.7 Human-in-the-loop flow
Risk assessment → cần duyệt? → chờ → approve/reject → execute/re-plan: **✅**.

| Ví dụ trong chuẩn | Hiện thực |
|---|---|
| Xoá dữ liệu | `DenyDbDropPolicy`, git history rewrite → ask |
| Deploy production | Ask khi apply hạ tầng; G5 release approval với 2 người duyệt |
| Thay đổi quyền | **`platform.ask-permission-change` (mới)**: chmod/chown nhạy cảm, k8s RBAC, IAM trên aws/gcloud/az, capability liên quan role/permission |
| Gửi hàng loạt | **`platform.bulk-messaging` (mới)**: email/Slack/Jira với >5 tin hoặc >10 người nhận → SE3 → ask/deny |
| Chuyển tiền | Không có connector thanh toán trong hệ thống SDLC (không áp dụng) |

Assistant: hành động tác động lớn (khởi chạy agent, work item T3/T4) **luôn** đi qua xác nhận, kể cả ở chế độ Autonomous (mới).

## 4. Memory và Context Engineering

| Loại memory | | Hiện thực |
|---|---|---|
| Short-term | ✅ | Redis cache (platform); hội thoại (assistant) |
| Long-term | ✅ | pgvector + vòng đời và quản trị memory; ghi chú cá nhân của assistant |
| Working | ✅ | Journal + checkpoint của harness là working store; `update_plan` của assistant. Class `WorkingMemory` trong Python chưa nối RPC; journal đảm nhiệm thay (không mất chức năng) |
| Episodic | ✅ | Extractor ở `task.end` (episode, failure signature, ADR, intervention); dùng lại khi recovery |
| Semantic | ✅ | `MemoryForm.SEMANTIC`, 16 domain, xử lý supersede và conflict |
| Procedural | ✅ | `MemoryForm.PROCEDURAL`, skills registry, skill do consolidation đề xuất |
| Context vs Memory vs State | ✅ | Tách rõ trong tài liệu 07 và trong code: `context/`, `memory/`, `state/` |
| Bảo trì memory (TTL / decay / archive) | ✅ (mới) | `MemorySweeper` theo tenant, chạy mỗi giờ |

Các thành phần của context (system instructions, user input, history, RAG, memory, tool results, task state, rules)
đều **✅**. Riêng current task state là **🟡**: đi qua harness state, proto chưa có field riêng.

| Kỹ thuật context | | |
|---|---|---|
| Context Selection | ✅ | Template, `SourceRule`, k theo domain, abstention |
| Context Window Management | ✅ | Share theo slot, reserve |
| Context Compression | ✅ | Fidelity ledger (truncate / summarize / drop / **quarantine** (mới)) |
| Context Isolation | ✅ | Mỗi task một context package, sandbox và scope memory |
| Context Summarization | 🟡 | Digest cho dữ liệu cold, summarizer dạng port; Claude Code tự compaction. Chưa nối LLM summarizer phía AI: xem 14.8 |
| Dynamic Context Loading | ✅ | Progressive disclosure của skill/reference; lắp ráp lại "deep" khi recovery |

## 5. Kỹ thuật nâng cao

### 5.1 Reasoning
| | | |
|---|---|---|
| CoT | ✅ | Adaptive thinking (assistant), reasoning sẵn có của vendor CLI |
| ReAct | ✅ | Vòng lặp của harness và assistant |
| Plan-and-Execute | ✅ | Planner → FeatureGraph; `update_plan` → act |
| Self-Reflection | ✅ | Vòng critic; `report_outcome` + gate của assistant |
| Self-Correction | ✅ | Repair có attribution; `structured()` hỏi lại khi sai schema; re-plan |
| Self-Consistency | ✅ (mới) | Judge lấy k mẫu, bỏ phiếu đa số, abstain khi bất đồng |
| Least-to-Most | 🟡 | Thứ tự contract → slice → verify là dễ → khó về cấu trúc |
| Tree of Thoughts | ⛔ | Xem 14.7 |
| Graph of Thoughts | ⛔ | Xem 14.7 |

### 5.2 Agent Routing và Model Routing
| | | |
|---|---|---|
| Router / Intent Classification | ✅ (mới) | Judgment point `intent` (rule twin + model) ở bước intake, tự điền loại work item; assistant chọn tool bằng LLM |
| Semantic Routing | 🟡 | Skill được route theo keyword/glob; RAG có reranker. Chưa route skill bằng embedding: xem 14.8 |
| Model Routing | ✅ | Tier fast/balanced/frontier theo vai trò và risk (harness router), tier của gateway; `model_tier` judgment (shadow); assistant chọn Claude/DeepSeek |
| Dynamic Routing | ✅ | Tăng tier khi lỗi MODEL hoặc lỗi code ≥2 lần |
| Fallback Routing | ✅ | Breaker + fallback của gateway, fallback backend của tool-gateway, refusal fallback của assistant |

Loại model (small/fast, reasoning, multimodal, code, embedding, reranker):
- **✅:** fast, balanced, frontier, embedding (tier `msn-embed`, GatewayEmbedder cho RAG (mới)), code (adapter codex).
- **Reranker:** dùng tier chat qua LlmReranker.
- **Vision:** Claude/DeepSeek-flash nhận ảnh (attachment của assistant).

### 5.3 Guardrails và AI Safety
| | | |
|---|---|---|
| Input Validation | ✅ | zod/JSON Schema, kiểm tra attachment, contract hash |
| Output Validation | ✅ (mới) | Completion claim theo schema và citation; grounding check của assistant; review findings được đánh dấu `grounded` |
| PII Detection / Data Masking | ✅ | Redaction ở gateway (cả stream: chặn khi bật redact), `scan_pii` của memory, `redactDeep`, guard credential substitution. Assistant: đi qua gateway khi đặt `ANTHROPIC_BASE_URL` |
| Prompt Injection Detection | ✅ (mới) | Chạy ở mọi lớp:<br>• tool-gateway (`core/injection.ts`, policy TOOL_RESULT theo tier: allow/ask/deny)<br>• context engine (quarantine)<br>• memory admission<br>• assistant (kết quả tool, attachment, tin nhắn người dùng: `lib/safety.ts`) |
| Jailbreak Detection | ✅ (mới) | `core/safety.py` và `lib/safety.ts`. Không chặn cứng (tránh dương tính giả) nhưng gắn cờ, ghi audit và báo cho model |
| Access Control / RBAC | ✅ | RBAC + RLS; assistant dùng token của chính người dùng, session được xác thực |
| Tool Permission | ✅ | PDP fail-closed, capability allowlist, assistant `dontAsk` + allowlist |
| Policy Enforcement | ✅ | PDP + guard + gates |
| Audit Logging | ✅ | Event hash-chain, policy decision log, **audit theo lượt của assistant** (mới, `.data/assistant-audit.jsonl`) |
| Luồng injection cho tài liệu truy xuất | ✅ (mới) | Screening → phát hiện → (PDP) allow/ask/deny → quarantine; không coi nội dung truy xuất là chỉ thị. Riêng kết quả WebSearch của assistant được xử lý ở phía nhà cung cấp, chỉ được bảo vệ bằng prompt và gate: xem 14.9 |

### 5.4 Error Handling và Recovery
| Lỗi | Xử lý |
|---|---|
| API failure | ✅ retry/fallback (gateway, tool-gateway, SDK) |
| Rate limit | ✅ backoff (orchestrator, harness (mới), assistant: rate limit theo người dùng (mới)) |
| Timeout | ✅ retry/extend, budget hỏi tiếp ở mức 80% |
| Invalid tool args | ✅ validate trả BAD_INPUT cho model (gateway, harness (mới), assistant) |
| Hallucination | ✅ retrieve/verify (groundedness, citation check, grounding gate) |
| Missing context | ✅ `inject_context` / `rebuild_context` |
| Task failure | ✅ resume / **re-plan** (mới) |
| Infinite loop | ✅ max turns, stall breaker, cùng nguyên nhân 2 lần thì escalate; assistant: maxIterations, cost cap, không gọi lại tool đã lỗi 2 lần (mới) |
| Model failure | ✅ fallback model |
| Permission denied | ✅ stop/escalate (neverRetry); assistant dừng ngay khi 401/403 |

Retry flow (classify → temporary/rate/invalid/permission/max → DLQ): **✅**. DLQ là mới.

### 5.5 Agent Evaluation
| Metric | | |
|---|---|---|
| Task Success Rate, Reliability (pass^k), Latency, Cost per Task | ✅ | `evaluation/metrics.py`, KPI của platform |
| Accuracy / Precision / Recall | ✅ (mới cho RAG) | Memory precision@k/recall; RAG `recall_at_k`, `ndcg_at_k` |
| Hallucination Rate, Groundedness | ✅ (mới) | `hallucination_rate`, `groundedness_score`, `ungrounded_claim_rate` |
| Tool Call Accuracy | 🟡 | Mới đếm allow/deny; chưa so với tool kỳ vọng trong bench: xem 14.10 |

Evaluation flow:
- **✅** collect → evaluate → compare → identify failure → improve (Loop C, DSPy) → re-run.
- **🟡 grader cho repo thật:** đang dùng `NotRunGrader` (xem 14.3).

Kỹ thuật: unit, integration, E2E (kịch bản a–e), regression (baseline gate, bỏ baseline mô phỏng (mới)), LLM-as-judge, human
evaluation (Inbox, feedback), adversarial (redteam shell/tool/injection corpus (mới)): **✅**.

### 5.6 Observability
Logging, metrics Prometheus (thêm `/metrics` cho AI service), token tracking, cost tracking (gateway; assistant: audit
cost), latency, error tracking, agent trace (journal; audit của assistant): **✅**.

**Tracing OpenTelemetry (mới):**
- OTLP opt-in (`OTEL_EXPORTER_OTLP_ENDPOINT`) cho platform, tool-gateway, orchestrator (kèm Temporal interceptor),
  harness-runner, ai và model-gateway.
- Truyền W3C tracecontext qua gRPC, HTTP, httpx/undici và header NATS.
- Span chính: task, turn và tool call của harness; LLM call, memory, context, RAG/rerank, judgment, groundedness; policy,
  gate, inbox, event; tool invoke.
- Không đưa nội dung vào span (có test bằng secret marker).
- Có thể trỏ tới Jaeger/Tempo/Langfuse/Phoenix/Datadog qua OTLP. Xem `docs/modules/observability.md`.
- **Chưa trace:**
  - guard (Rust): độ trễ đã hiện trong span client của bên gọi;
  - outbox relay: publish chạy bất đồng bộ nên mở trace mới.

### 5.7 Khái niệm nâng cao khác
- **✅:** Agentic workflow, State machine, DAG, Workflow orchestration, Async, Parallel, Streaming, Structured output,
  Schema enforcement, Handoff, Agent sandbox (attested Docker), Agent governance.
- **Event-driven 🟡:** outbox → NATS publish, có DLQ (mới). Agent nối nhau qua Temporal (Temporal đóng vai trò hàng đợi
  bền); không có consumer NATS: xem 14.6.
- **Agent delegation 🟡:** orchestrator → graph → harness; agent không tự spawn sub-agent (`agent.spawn` bị chặn có chủ
  đích: xem 14.1).
- **Agent identity 🟡:** principal kind `agent`, fencing token, attestation; chưa có workload identity (mTLS/SPIFFE): xem 14.11.
- **Agent negotiation ⛔, Agent swarm ⛔:** xem 14.1 và 14.7.

## 6. Hallucination: 7 nguyên nhân → biện pháp

| Nguyên nhân | Biện pháp trong hệ thống |
|---|---|
| 1. Bản chất dự đoán token | Tool grounding bắt buộc, structured output, judge câu hỏi đóng, gate tất định |
| 2. Thiếu dữ liệu | Abstention của memory; evidence check của RAG → "insufficient"; assistant có kết quả `insufficient_evidence` (mới) |
| 3. Dữ liệu lỗi thời | Lifecycle, decay và revalidation của memory (sweep (mới)); kiểm tra nguồn có thẩm quyền; dữ liệu platform luôn đọc trực tiếp |
| 4. Đầu vào kém chất lượng | Admission/scanners của memory, phát hiện conflict, trust framing, quarantine |
| 5. Retrieval sai | Hybrid search + **reranker** + ngưỡng relevance + độ phủ từ khoá (mới) |
| 6. Reasoning sai | Critic, verifier khác vendor, self-consistency, re-plan, Decision Gate |
| 7. Tool/API failure | Validate tham số, phân loại lỗi, đọc lại sau khi ghi (assistant), side-effect ledger |

Tám kỹ thuật (prompt rule "không biết thì nói không biết", RAG, hybrid search, reranking, structured output,
verification agent, tool grounding, HITL) và flow 8 bước (intent → retrieval (hybrid + rerank) → evidence check →
generation → verification theo claim → decision gate → trả lời kèm nguồn hoặc "không đủ bằng chứng"): **✅**. Phần
"intent" là mới (judgment point `intent`); với assistant là Decision Gate và grounding.

## 7. AI Agent Harness: 10 thành phần

| Thành phần | | Ở đâu |
|---|---|---|
| Model Interface | ✅ | model-gateway (LiteLLM, tier, failover, ZDR, budget), adapter claude-code/codex, Agent SDK (Claude/DeepSeek) |
| Context Engineering | ✅ | `ai/context` (slot, budget, fidelity ledger, disclosure, quarantine) |
| Tool Engineering | ✅ | tool-gateway, MCP, skills, local tools có schema |
| Orchestration | ✅ | Temporal + LangGraph, re-plan |
| State & Memory | ✅ | Journal/checkpoint/ledger, `ai/memory` |
| Runtime & Execution | ✅ | Attested Docker sandbox, breaker, completion guard |
| Security & Governance | ✅ | Guard, PDP, RBAC/RLS, redaction, phát hiện injection/jailbreak, policy HITL |
| Verification & Evaluation | ✅ | Gate, attribution, groundedness, citation/schema check, bench, Loop C |
| Observability | ✅ | Prometheus, journal, metering, OTel (mới), audit của assistant |
| Recovery & Human Control | ✅ | PlanRecovery, checkpoint resume, steer/pause/cancel, Inbox, re-plan |

**Một harness dùng chung cho mọi vai trò:** ✅ ở runtime (`Controller.RunTask` dùng chung). Task devops nay đã được lập
kế hoạch (mới). BA/spec/plan chạy trong product engine của AI service, không qua harness: xem 14.12.

---

## 13. Bổ sung trong đợt rà soát này

| Lớp | Bổ sung |
|---|---|
| Workspace assistant | Planning (`update_plan`); Evaluation (`report_outcome` có `insufficient_evidence`); Decision Gate (hook Stop: bắt đánh giá, re-plan, grounding); đọc lại sau khi ghi; memory cá nhân; cost cap; HITL theo mức rủi ro; sàng lọc injection/jailbreak; không gọi lại tool đã lỗi 2 lần; rate limit; audit + cost; idempotency key |
| AI service | Reranker (rule/model) + evidence check; GatewayEmbedder cho RAG; groundedness/claim verification + API; self-consistency; metric hallucination/groundedness/RAG; nối decision plane (Pg store, model, mode, `model_tier`); judgment point `intent`; learning loop (`record_task_outcome`, admin API của Loop C, event); memory sweeper; module safety + quarantine trong context; priority/critical path; task devops |
| Platform / tool-gateway | Phát hiện injection trên kết quả tool + policy TOOL_RESULT theo tier; DLQ cho outbox + requeue; policy đổi quyền và gửi hàng loạt; tạo work item idempotent (migration 0026) |
| Orchestrator / harness | Re-plan có giới hạn (`wil-replan`); đồng bộ mã lỗi retry và backoff; schema cho local tool; kiểm tra completion claim (schema + citation) |
| Quan sát | OpenTelemetry cho mọi service (opt-in), `/metrics` cho AI service |

## 14. Những phần chưa làm hoặc làm khác chuẩn: lý do và ảnh hưởng

**14.1 Swarm, LLM-Supervisor, agent tự spawn sub-agent, negotiation.**
- **Lý do:** SDLC cần tính tất định, audit được và ownership rõ ràng. Hiện mỗi bước đều có journal, fencing và gate;
  swarm hay supervisor bằng LLM làm mất khả năng tái lập và tăng chi phí.
- **Ảnh hưởng tới độ thông minh:** rất nhỏ. Các thứ swarm mang lại ở đây đã có cách khác: song song qua fan-out DAG,
  thích nghi qua re-plan, dynamic routing và judgment point.
- **Ảnh hưởng tới hiệu quả:** tốt hơn, vì ít token và ít vòng điều phối hơn.
- **Hướng mở:** khi decision plane chứng minh agreement cao ở chế độ shadow, chuyển `model_tier`/`needs_human` sang
  active để supervisor tự điều chỉnh thêm.

**14.2 Hierarchical planning lồng nhau và department supervisor.**
- **Lý do:** ở quy mô một work item, 3 cấp (lifecycle → graph → agent loop) là đủ.
- **Ảnh hưởng tới độ thông minh:** với epic rất lớn, plan phẳng có thể dài.
- **Giảm thiểu:** chia epic thành nhiều work item; ưu tiên theo critical path.
- **Hướng mở:** subgraph LangGraph theo nhóm (Build, Assurance).

**14.3 Learning tự động hoàn toàn.**
- Loop C và DSPy đã nối nhưng chưa thể adopt ở production:
  - chưa có held-out evaluator thật (`UnconfiguredHeldoutEvaluator`);
  - chưa có trainset cho DSPy;
  - grader cho repo thật còn `NotRunGrader`.
- **Lý do:** theo CONVENTIONS, mọi thay đổi prompt hay harness chỉ được adopt khi qua held-out. Thà chặn còn hơn
  học sai.
- **Ảnh hưởng tới độ thông minh:** hệ thống chưa tự cải thiện prompt/skill. Memory feedback và skill proposal vẫn
  hoạt động.
- **Việc cần làm:** bộ 30 task thật cùng grader (tốn chi phí model, cần duyệt).

**14.4 Data Agent / SQL Agent.**
- **Lý do:** ngoài phạm vi SDLC. Truy vấn DB trực tiếp mở ra rủi ro dữ liệu lớn (exfiltration, PII), trong khi
  dữ liệu delivery đã có API/KPI đã được kiểm quyền.
- **Ảnh hưởng tới độ thông minh:** agent không trả lời được câu hỏi ad-hoc trên DB nghiệp vụ.
- **Hướng mở:** connector `db.query` read-only qua guard SQL analyzer + policy (M).

**14.5 Browser Agent.**
- **Lý do:** cần Playwright chạy trong sandbox; hiện mới có contract HTTP. Việc này phụ thuộc môi trường (L).
- **Ảnh hưởng tới độ thông minh:** chưa có QA hình ảnh và a11y mức L4, nên lỗi UI chỉ được bắt qua unit/E2E test.

**14.6 Monitoring agent bằng LLM và event consumer NATS.**
- **Lý do:** release verify tất định kèm rollback tự động an toàn và nhanh hơn. Temporal đã là hàng đợi bền
  (signal/activity), nên NATS chỉ cần cho tích hợp bên ngoài.
- **Ảnh hưởng:** không có phân tích nguyên nhân sự cố tự động sau deploy.
- **Hướng mở:** agent triage telemetry dạng SE0.

**14.7 Tree / Graph of Thoughts, debate nhiều LLM, đồng thuận N nguồn cho câu trả lời tự do.**
- **Lý do:** chi phí tăng N lần. Với SDLC, kiểm chứng bằng tool, test và gate cho độ chính xác cao hơn so với tranh
  luận giữa các LLM.
- **Ảnh hưởng tới độ thông minh:** nhỏ, chỉ với bài toán thiết kế mơ hồ.
- **Đã có:** consensus planning cho T3+, self-consistency (tăng k khi cần).
- **Hướng mở:** sinh N plan và chọn bằng `critique()` (M).

**14.8 LLM summarizer cho context; semantic routing skill bằng embedding.**
- **Lý do:** ưu tiên tính tất định. Digest và fidelity ledger giữ nguyên dữ liệu gốc; summarizer LLM có thể làm mất
  chi tiết.
- **Ảnh hưởng:** context dài bị cắt thay vì tóm tắt, nên mất ít ngữ nghĩa hơn nhưng tốn token hơn. Route skill bằng
  keyword có thể bỏ sót skill liên quan nhưng khác từ vựng.

**14.9 WebSearch của assistant không đi qua bộ lọc injection.**
- **Lý do:** kết quả do nhà cung cấp model xử lý (server tool), console không nhận được nội dung trước model.
- **Giảm thiểu:** prompt quy định dữ liệu chỉ là dữ liệu, Decision Gate và grounding, và WebFetch bị tắt.

**14.10 Tool Call Accuracy trong bench.**
- Thiếu bộ nhãn "tool kỳ vọng" cho từng task, nên chưa đo được chất lượng chọn tool. Chỉ ảnh hưởng tới khả năng đo
  lường, không ảnh hưởng hành vi.

**14.11 Workload identity (mTLS/SPIFFE).**
- Thuộc giai đoạn triển khai hạ tầng. Hiện dùng bearer token gRPC (bắt buộc ở staging/prod), fencing token và
  attestation.
- Không ảnh hưởng tới độ thông minh. Đây là rủi ro bảo mật nội bộ mạng.

**14.12 BA/spec/plan chưa chạy qua harness.**
- Chúng chạy trong product engine của AI service, có rule twin và judgment.
- **Ảnh hưởng:** evidence cho bước spec/plan có định dạng khác task. Không giảm độ thông minh.

**14.13 Khoảng trống cần đổi contract (proto).** Theo CONVENTIONS phải gửi yêu cầu, không tự sửa:
- `SearchResult.evidence` (hiện truyền qua trailing metadata);
- `GraphNodeResult.failure_class` (hiện nhận diện SPEC bằng khớp text);
- `TaskContract.model_tier`;
- `ToolEnvelope.untrusted/injection`;
- `InboxService.GetItem` (đối soát signal bị mất);
- trường task state trong `AssembleRequest`;
- field intake cho `RiskAssessment`.

Khi bổ sung được, độ tin cậy của re-plan, routing và quarantine sẽ tăng.

**14.14 RAG vector chưa lưu pgvector.**
- Index nằm trong bộ nhớ và được dựng lại khi re-index; memory thì đã dùng pgvector.
- **Ảnh hưởng:** hiệu năng khởi động lại và khả năng mở rộng, không ảnh hưởng độ chính xác.
- Cần thêm migration và `llama-index-vector-stores-postgres` (M).

**14.15 Các lỗ hổng luồng đã nêu ở lần review trước, vẫn còn mở:**
- harness chưa checkout SCM, chưa có merge coordinator và PR, nên verifier chưa thấy diff thật;
- ~~G0 chưa được đánh giá~~ — đã đóng: orchestrator ghi evidence `discovery_brief` mỗi vòng sign-off, platform đánh giá
  G0 (brief ready + approval `discovery_signoff`), G0 không đạt ⇒ escalate (retry/cancel); transition
  `discovery → clarifying` lý do `g0_passed` được platform kiểm (`wil-g0-evaluation`);
- ~~chưa có analyzer `iac_scan`~~ — đã đóng: `msn_ai/review/iac.py` (rule tất định + Checkov/tfsec/trivy nếu có trên
  PATH), chạy khi change chạm IaC và luôn từ T3, `not_run` khi không chạy được (migration 0052);
- verifier giải quyết conflict memory chưa có (chỉ có phát hiện).

Mục đầu là ảnh hưởng lớn nhất tới độ thông minh thực tế: agent verify trên evidence, không trên code thật của người
khác.
