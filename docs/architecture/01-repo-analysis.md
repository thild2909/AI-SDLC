# 01 — Phân tích chuyên sâu 8 repository nguồn cho MSN AEIP

> Phiên bản 2.0 · 01/12/2026 · Bổ sung cho `docs/draft/MSN_AI_SDLC_AEIP_Architecture_Review_v1.1_with_diagrams.docx`
>
> **Khác biệt so với bản draft:** draft v1.x phân tích chủ yếu dựa trên README. Bản này đọc trực tiếp source code, schema, hook, ADR, test của từng repo (đọc tĩnh, không chạy code) tại commit ghi bên dưới.

## 0. Snapshot và license (đã xác minh trong source)

| Repo | Commit phân tích | Quy mô / độ trưởng thành | License | Kết luận pháp lý |
|---|---|---|---|---|
| Easy-Vibe | `3488e25` (26/11/2026) | Giáo trình VitePress (~4.2k file), không phải phần mềm | **CC BY-NC-SA 4.0** (badge + package.json; repo **thiếu file LICENSE**) | ❌ **Không được tái sử dụng nội dung cho mục đích thương mại.** Chỉ học phương pháp, tự viết lại (re-author). |
| Omnigent | `3e039ef` (01/12/2026) | ~690k LOC Python, 2.801 file test, alpha 0.24, 140 migrations | Apache-2.0 | ✅ Có thể dùng, nhưng churn rất cao → **re-implement pattern, không fork** |
| Oh-My-ClaudeCode (OMC) | `b8fe868` (26/11/2026) | ~216k LOC TS, ~4.4k file test, v5.8.9 | MIT | ✅ Dùng được; gắn chặt Claude Code |
| ECC | `4adeee6` (19/11/2026) | 72 agents, 328 skills, ~570 tests, `ecc2` Rust alpha | MIT | ✅ Dùng được; nhiều nội dung prompt chưa kiểm định |
| Diagram Design | `c2ca51d` (01/12/2026) | v2.6.185, 19 ADR, ~95 script verify/test | MIT | ✅ Dùng được |
| Craft Anything | `5eb87e3` (30/11/2026) | ~334k LOC Rust, ~5.9k test, v0.7.0 early alpha | MIT **hoặc** Apache-2.0 | ✅ Dùng được; chỉ lấy cơ chế, tránh use-case reverse-engineering |
| Agent Reach | `8d9ecc1` (24/11/2026) | ~9.4k LOC Python, ~395 tests, v1.6.1 beta | MIT (nhưng CloakBrowser là binary **non-OSS**) | ⚠️ Lấy pattern Gateway; **không dùng** phần scraping/stealth browser (rủi ro ToS) |
| ARTEX | `9c3e3eb` (01/12/2026) | Go monolith ~120k LOC, 548 file test, schema 1.640 dòng | **AGPL-3.0** + điều khoản "authorised use only" | ❌ **Không copy code/schema.** Clean-room re-implement pattern, cần legal review |

> **Phát hiện mới so với draft:** draft chỉ ghi license của ECC, Agent Reach, ARTEX. Easy-Vibe thực tế là **Non-Commercial** — đây là rủi ro pháp lý lớn nếu MSN sao chép template/prompt của Easy-Vibe vào sản phẩm thương mại.

---

## 1. Easy-Vibe — Phương pháp luận Product Intelligence

**Bản chất:** giáo trình Vibe Coding của Datawhale (10 ngôn ngữ). Giá trị nằm ở *phương pháp*, không ở code.

### Cơ chế chính (tham chiếu file)
- **Spec coding** (`docs/zh-cn/stage-3/core-skills/spec-coding/`):
  - *Tín hiệu leo thang từ vibe → spec:* đa module; đụng auth/payment/privacy; nhiều edge case; nhiều người/agent; bảo trì dài hạn; "chúng ta đã nói rồi mà"; không ai biết khi nào là xong.
  - *Spec 4 lớp:* Goal → Behavior → Rules/Boundaries → Acceptance evidence. Có **non-goals** và **open questions** (không viết giả định chưa xác nhận như kết luận).
  - Tách `spec.md` (hành vi) / `plan.md` (kỹ thuật) / `tasks.md` (thứ tự công việc).
  - Vòng 5 bước Specify → Plan → Tasks → Implement → **Verify** (verify theo spec, *không tin checkbox*).
  - **Rigor ladder theo rủi ro:** prototype → feature nhỏ → cross-module → payment/auth (human review + threat scenario) → multi-agent (version + owner).
  - **Fresh-session replay test:** đưa spec cho một session mới, xem có tái tạo đúng không → đo chất lượng spec.
- **Issue-driven development:** grill-with-docs → to-spec → to-tickets → implement → review; glossary `CONTEXT.md`; ADR chỉ cho quyết định quan trọng; ticket có `Blocked by`; **task frontier** (ticket chưa bị block); *priority tách khỏi readiness*; **vertical slice** thay vì layer ngang; test-first.
- **Review 2 lượt:** (1) code health, (2) requirement coverage có evidence từng requirement — tìm ra 5 lỗ hổng thật dù toàn bộ test đã pass.
- **Long-running task:** agent tự nói "xong" là không đáng tin → **external completion oracle**; giới hạn iteration, thời gian, ngưỡng chi phí `[10, 50, 100]` (pause + notify), phát hiện "không tiến triển" bằng `git diff`.
- **Agent teams:** contract-first trước khi chạy song song; model tiering (lead mạnh, worker trung bình, việc vặt dùng model rẻ); task 15–30 phút; **file ownership**.
- **Discovery:** Mom Test (hành vi > ý kiến), JTBD 5 yếu tố, Double Diamond, PRD template.
- **Context engineering:** static prefix để tận dụng KV-cache, lost-in-the-middle, `llms.txt` làm chỉ mục cho agent.

### Điểm mạnh áp dụng cho MSN
| # | Pattern | Subsystem AEIP | Quyết định |
|---|---|---|---|
| EV1 | Risk-tier process selector (rigor ladder) | Product Intelligence + Governance | **Adopt** – mức rủi ro quyết định artifact & gate bắt buộc |
| EV2 | Spec 4 lớp + non-goals + open questions + EARS/Given-When-Then | Product Intelligence | **Adopt** – spec machine-readable có Acceptance ID |
| EV3 | Spec / Plan / Tasks tách biệt + spec lifecycle (spec-first/anchored/as-source) | Spec & Traceability (mới) | **Adopt** |
| EV4 | Verify theo spec, không theo checkbox; review 2 lượt | Verification | **Adopt** |
| EV5 | Fresh-session replay test cho spec | Verification (Gate 1) | **Adopt** – tự động hóa |
| EV6 | Grill có giới hạn câu hỏi (≤4, mỗi câu kèm khuyến nghị) | Product Intelligence | **Adopt** |
| EV7 | Task frontier, vertical slice, priority ≠ readiness, file ownership | Orchestration | **Adopt** |
| EV8 | External completion oracle + loop safety (cap, cost threshold, no-progress) | Orchestration + Harness | **Adopt** |
| EV9 | Contract-first gate trước fan-out | Orchestration | **Adopt** |
| EV10 | Mom Test / JTBD / PRD template | Discovery agents | **Adapt – tự viết lại** (license NC-SA) |
| EV11 | `llms.txt` per repo | Context Engine | **Adopt** – sinh tự động |

**Rủi ro:** license NC-SA; không có interface/test; gắn với tính năng thử nghiệm của Claude Code; có pattern nguy hiểm (`while true` + auto-approve không sandbox); có config chứa đường dẫn cá nhân tuyệt đối → MSN nên lint config agent.

---

## 2. Omnigent — Thiết kế tham chiếu cho Meta-Harness

**Bản chất:** meta-harness mã nguồn mở bọc 17+ coding agent (Claude Code, Codex, Cursor, Goose, Devin, Kiro, Gemini…) dưới một lớp orchestration + policy + sandbox thống nhất. Đây là nguồn **giá trị nhất** cho Harness của MSN.

### Cơ chế chính
1. **Executor contract** (`omnigent/inner/executor.py`): `run_turn(messages, tools, system_prompt, config) -> AsyncIterator[ExecutorEvent]`. Event chuẩn hóa: `TextChunk, ReasoningChunk, ToolCallRequest/Complete, CompactionStarted/Complete, SubAgentStarted/Completed, TurnComplete, TurnCancelled, ExecutorError`. Có `MockExecutor`.
2. **HarnessCapabilities** (`omnigent/harness_capabilities.py`): mỗi adapter *khai báo* năng lực — IntegrationMode (sdk/cli/acp/native-tui/native-server), Elicitation, Resume (warm/cold), ForkHistory, **InstructionDelivery** (per-turn / snapshot / startup / first-user-prefix / không hỗ trợ), steering, compaction…
3. **Harness bench** (`docs/harness-bench-design.md`): probe thật để kiểm tra năng lực đã khai báo → verdict **DRIFT** nếu lệch. *Đây là conformance test cho adapter.*
4. **Policy engine** (`omnigent/policies/`, `docs/POLICIES.md`):
   - 6 phase: `REQUEST, RESPONSE, TOOL_CALL, TOOL_RESULT, LLM_REQUEST, LLM_RESPONSE`; verdict `ALLOW / ASK / DENY`.
   - Scope: session → agent → server. `FAIL_CLOSED_PHASES = (TOOL_CALL, REQUEST)`.
   - Policy có thể **biến đổi nội dung** (redact PII), có **state** (counter, label, risk score) — state update bị giữ lại khi ASK, ASK bị từ chối thì không để lại dấu vết.
   - Ngôn ngữ: Python function, LLM classifier, **CEL**.
   - Built-in: cost budget (session / sub-tree / user/ngày), risk score, **intent-based authorization**, chặn model đắt cho việc vặt, repo/branch glob.
5. **Sandbox & egress** (`omnigent/sandbox/`, `designs/SANDBOX_CREDENTIAL_PROXY.md`): env deny-by-default; DSL egress `"GET,POST api.github.com/repos/myorg/**"` chống smuggling; **secretless credential proxy** (sandbox chỉ thấy placeholder `oa_cred_*`); **model-call signing relay**; copy-on-write; warm pool; >10 cloud sandbox provider.
6. **Session journal** (`docs/session-journal.md`): append-only plan DAG có version, status `started/done/needs_input/failed`, sống qua restart/compaction/fork; `needs_input` đi vào **Human Inbox** có timeout.
7. **Memory xuyên harness** (`docs/MEMORY.md`): ghi chú markdown theo path (`/user`, `/projects/<repo>`…), index được inject dưới dạng **dữ liệu trích dẫn, không phải chỉ thị**; tắt auto-memory của vendor.
8. **OTel xuyên mọi boundary**, tách span khỏi durable event log. Feature map + verify skill làm behavioral spec. RRULE automations. Cross-vendor sub-agent (Claude scan + Codex review).

### Điểm mạnh áp dụng cho MSN
| # | Pattern | Subsystem | Quyết định |
|---|---|---|---|
| OG1 | Executor event stream chuẩn hóa | Harness – Agent Adapter | **Adopt** – thay interface `AgentHarness` trong draft |
| OG2 | Capability manifest + Conformance bench (DRIFT) | Harness + Verification | **Adopt** |
| OG3 | Instruction-delivery taxonomy | Harness + Context | **Adopt** |
| OG4 | Policy pipeline 6 phase, ALLOW/ASK/DENY, fail-closed constant | Permission/Policy Engine | **Adopt làm lõi**; thêm phase `AGENT_START` và scope `project`/`tenant` |
| OG5 | Policy có state/label/taint, transform (redaction) | Policy Engine | **Adopt** |
| OG6 | Intent-based authorization | Governance | **Adapt** – neo intent vào **spec/ticket đã duyệt**, không vào tin nhắn đầu tiên |
| OG7 | Hierarchical cost budget | Model Router + Governance | **Adopt** |
| OG8 | Secretless credential proxy + egress DSL + model relay | Secrets & Egress Broker (mới) | **Adopt design, tự triển khai** |
| OG9 | Append-only plan journal tách khỏi Memory | State Manager | **Adopt** |
| OG10 | Human Inbox / elicitation | HITL Service (mới) | **Adopt** |
| OG11 | Cross-vendor reviewer | Verification | **Adopt** – verifier khác vendor với builder |
| OG12 | Plugin namespace-isolated | Adapter registry | **Adapt** – thêm chữ ký số + allowlist |
| OG13 | Databricks coupling | – | **Avoid** |

**Rủi ro:** alpha, churn rất cao, bề mặt tấn công lớn; native harness scrape TUI của vendor (dễ vỡ, rủi ro ToS); **Windows không có cô lập FS/network**; không có phase policy khi agent khởi động; attribution giữa các peer không được xác thực; không có khái niệm SDLC (spec, traceability).

---

## 3. Oh-My-ClaudeCode (OMC) — Orchestration kernel & verification semantics

**Bản chất:** plugin TypeScript bổ sung multi-agent orchestration cho Claude Code.

### Cơ chế chính
- **19 role agent** (`agents/*.md`) với `disallowedTools` — *quyền thực thi bằng tool permission*, ví dụ verifier **không có** Write/Edit; không ai tự duyệt việc của mình trong cùng context.
- **Hooks** (`hooks/hooks.json`): UserPromptSubmit, SessionStart (stale-run-reporter, runs-reconciler), PreToolUse (git-guardrails tự bật trong chế độ tự động: chặn `push`, `reset --hard`, `clean -f`, `branch -D`…), PermissionRequest, PostToolUse (rules/directory-context-injector: **chỉ inject README/rule của thư mục khi file trong đó được đọc/sửa**), PostToolUseFailure, SubagentStart/Stop (verify-deliverables), PreCompact, Stop (context-guard 75%, **workflow-drift-guard** chặn tuyên bố "xong" khi chưa verify, budget-guard off/shadow/active), SessionEnd. Có kill switch.
- **Modes:** `ralph` (PRD có story + acceptance criteria + **criterionAmendments** – lịch sử sửa tiêu chí; Stop-hook chặn đến khi mọi story pass + architect duyệt), `autopilot` (RALPLAN → EXECUTION → RALPH → QA; `WorkflowDescriptor` bất biến có `profileHash`), `ralplan` (planner + architect + critic phải đồng thuận; việc rủi ro bật pre-mortem), **`deep-interview`** (điểm *ambiguity score* số học; chặn thực thi đến khi dưới ngưỡng + duyệt), `team` (worker trong git worktree riêng, mailbox, ack, merge coordinator, owner epoch, recovery saga, verdict file JSON cho reviewer không phải Claude).
- **Graph Core** (`src/graph/`): node `agent | command | human-approval | join`; edge `fixed | conditional | fan_out`; mỗi node có **`effect_policy`** (`side_effect_free` / `idempotent` + key template / `reconcile`), timeout, max attempts; scheduler thuần, descriptor được niêm phong + hash, chống replay; `FileJournal`, `FileOwnershipFence`.
- **Model router** (`src/features/model-routing/`): tín hiệu lexical/structural/context → tier; rule engine ưu tiên; trả `RoutingDecision{tier, confidence, reasons, escalated}`.
- **Judgment points "Jev"**: 11 điểm quyết định mờ, mỗi điểm có **bản rule-based song sinh**, trạng thái `off → shadow → active`, promote khi có evidence, fallback về rule khi model lỗi.
- **Verification ledger** (`verification-ledger/ledger.ts`): append-only `ts, kind, ref, sha, verdict, evidence, verifier`; verdict thuộc tập đóng (`live-ui, unit-test, type-check-only, enforcement, formally-verified, verifier-blocked, verifier-failed`) gắn **commit SHA**. "No fake completion": TODO, `test.skip/.only`, stub = blocker.
- **Self-improve:** benchmark file bị **niêm phong** — vòng tự cải tiến không được sửa evaluator của chính nó. Có benchmark so với Claude Code "vanilla".

### Điểm mạnh áp dụng
| # | Pattern | Subsystem | Quyết định |
|---|---|---|---|
| OM1 | Graph Core (typed DAG, effect_policy, sealed descriptor, journal, approval node) | Orchestration kernel | **Adopt thiết kế** |
| OM2 | Ambiguity score gate (deep-interview) | Product Intelligence | **Adopt** – chuyển scoring ra service có kiểu |
| OM3 | Acceptance criteria + amendment ledger | Spec & Traceability | **Adopt** |
| OM4 | Planner–Architect–Critic consensus + pre-mortem theo rủi ro | Orchestration – Planning | **Adopt** cho risk tier cao |
| OM5 | Role permission bằng tool deny-list; no self-approval | Harness – Permission | **Adopt** |
| OM6 | Explainable router + escalation | Model Router | **Adopt**, mở rộng đa vendor + cost |
| OM7 | Judgment point + rule twin + shadow rollout | **Decision Plane (mới)** | **Adopt** |
| OM8 | Verification ledger gắn SHA, verdict tập đóng | Verification & Evidence | **Adopt** |
| OM9 | Drift guard / fake-completion guard / deliverable check | Harness hooks | **Adopt – luôn bật** |
| OM10 | Guardrail theo autonomy mode | Policy Engine | **Adopt** |
| OM11 | Directory-triggered context injection | Context Engine | **Adopt** |
| OM12 | Worktree isolation + merge coordinator + owner epoch | Execution | **Adopt**; thay tmux bằng container |
| OM13 | Sealed evaluator | Evaluation service | **Adopt** |
| OM14 | Glossary governance | Knowledge Graph | **Adopt** |

**Rủi ro:** gắn chặt Claude Code (Stop-block semantics, Task tool); control flow nằm trong prompt; nhiều hook fail-open; churn cao (v5 bỏ ultrawork/swarm); state file, không multi-tenant; Jev có thể gửi state ra API ngoài (opt-in); learned-skill injection là bề mặt prompt-injection.

---

## 4. ECC (Everything Claude Code) — Portability, policy hooks, learning

**Bản chất:** catalog lớn (72 agents, 328 skills, 99 commands, rule cho ~20 ngôn ngữ) cài vào ~15 công cụ agent; có control plane Rust `ecc2` (alpha).

### Cơ chế chính
- **Agent IR** (`scripts/lib/agent-ir.js`, `ecc.agent-ir.v1`): định dạng agent trung lập, validate bằng JSON Schema, chuyển đổi lossless sang từng tool → **chống vendor lock-in ở tầng định nghĩa agent**.
- **Hook registry** (`hooks.metadata.json`): id ổn định, fingerprint, profile `minimal / standard / strict`, `ECC_DISABLED_HOOKS`; hook an toàn **fail-closed khi input bị cắt cụt**.
- **GateGuard:** buộc agent đưa ra *fact cụ thể* trước lần sửa file đầu tiên. **Config-protection:** chặn sửa config lint/formatter (chống "reward hacking" – agent hạ chuẩn để pass). **Hookify:** DSL rule markdown warn/block. **MCP health circuit-breaker.** Governance-capture (secret, vi phạm policy, finding, approval).
- **Continuous learning v2.1:** observation JSONL → observer → **instinct** `{trigger, confidence 0.3–0.9, domain, evidence, scope}` → `/evolve` thành skill/command/agent → `/promote` lên global khi xuất hiện ở ≥2 project. `provenance.schema.json` bắt buộc cho skill học được; `amendify` tạo đề xuất sửa skill từ lỗi để người duyệt.
- **Memory Vault** (`ecc.memory.v1`): kind (context, decision, fact, handoff, lesson, note, preference, runbook), scope (project/team/user), trust, status (active/rejected/superseded); recall = context, **không phải chỉ thị**; secret scan khi ghi.
- **Context profiles** (`manifests/context-profiles/lean@1.json`): skill eager/required/routed, ngân sách 8k token; **context-carrier** có digest của registry/profile/compiler/plan → context tái lập được.
- **Evidence journal hash-chain** (`eval-harness/envelope.js`): `parent_hash, entry_hash`; lineage plan/attempt/interaction/environment/strategy; **side-effect class SE0 (read-only) … SE4 (kinh tế/bên ngoài)**; `gate.js` **tắt thực thi đến khi có OS sandbox đã xác minh**.
- **Evals:** eval trước code; grader code/model/rule/human; **pass@k và pass^k**; "santa-method" 2 reviewer độc lập cùng pass; harness config `candidate → evaluation → promotion` có bảng audit.
- `ecc2` SQLite: `decision_log`, `context_graph_entities/relations/observations`, `harness_candidates/evaluations`, risk score theo tool call (base risk × file nhạy cảm × blast radius).
- Spec-miner: trích requirement/invariant từ codebase cũ (brownfield). Release-approval gate; SLSA3 trong CI.

### Điểm mạnh áp dụng
| # | Pattern | Subsystem | Quyết định |
|---|---|---|---|
| EC1 | Agent IR trung lập vendor | Harness / Agent Catalog | **Adopt** |
| EC2 | Hook registry có id, fingerprint, profile, fail-closed/open tường minh | Hook Engine | **Adopt** |
| EC3 | GateGuard, Config-protection, Hookify DSL | Policy Engine | **Adopt** |
| EC4 | Side-effect class SE0–SE4 dùng chung | Policy + Sandbox + Orchestration + Evidence | **Adopt làm từ vựng chung** |
| EC5 | "Không sandbox → không thực thi" | Sandbox | **Adopt làm invariant** |
| EC6 | Instinct pipeline (observation → instinct → skill) + provenance | Memory C – Skill | **Adopt** có cổng duyệt |
| EC7 | Memory Vault kind/scope/trust/status | Memory | **Adopt**, mở rộng lifecycle |
| EC8 | Context profile + digest-pinned carrier | Context Engine | **Adopt** |
| EC9 | Hash-chained evidence journal | Evidence Store / Audit | **Adopt** |
| EC10 | pass@k / pass^k, 2 reviewer độc lập | Evaluation & Benchmark | **Adopt** |
| EC11 | Harness config promotion có audit | Evaluation (Loop C) | **Adopt** |
| EC12 | Spec-miner cho brownfield | Product Intelligence | **Adopt** |
| EC13 | Cài nguyên bộ 328 skill | – | **Avoid** – curate |

**Rủi ro:** rộng nhưng không sâu (nhiều skill marketing); hành vi chủ yếu do prompt; observer xử lý prompt + tool I/O (quyền riêng tư); dependency bên thứ ba (gateguard-ai, x402 payment skill); governance capture và context gate là opt-in.

---

## 5. Diagram Design — Documentation-as-code & progressive skill loading

### Cơ chế chính
- **Router skill có giới hạn byte** (`SKILL.md` ≤ 40.000 byte, CI kiểm tra): chỉ chứa setup gate, bảng định tuyến pattern → type → `references/type-*.md`, anti-pattern, ngân sách độ phức tạp; chi tiết chỉ nạp khi được định tuyến (ADR 0004). **Description = routing API**, CI kiểm tra description nêu đủ mọi type.
- **Taxonomy 2 trục:** semantic pattern (hành vi) ≠ visual type (ngữ pháp bố cục) → chống phình taxonomy (ADR 0002). 52 type, 9 pattern.
- **Brand onboarding:** hỏi nguồn (URL/skill/folder/token/profile) → **xin đồng ý trước khi fetch ngoài** → map role có cột *confidence* → kiểm tra contrast AA → diff preview + **brand fidelity receipt** (exact/fallback) → lưu profile ngoài thư mục cài đặt; project marker grammar chặt (ADR 0006) → tương đương **tenant isolation cho brand**.
- **Vòng sinh + kiểm tra 4 lớp:** `self_check.py` (accessible SVG, single-file, mojibake, viewBox) → `verify_geometry.py` (connector, chồng lấn) với **thông điệp đo lường được, hành động được** ("'API' và 'Cache' chồng 12×64px – dịch 'Cache' sang phải 36px") → render-and-look với danh sách lỗi cố định, tối đa 2 lần render lại, *verifier thắng mắt* → taste gate. Không có Playwright thì phải báo "automated checks passed; not visually reviewed".
- **Import:** "extract, don't render; redraw, never convert" + **fidelity ledger** liệt kê mọi merge/collapse/drop — *không bịa, không âm thầm bỏ*.
- `data-trace-*`: ma trận traceability source × requirement × satisfied-by × verified-by, có `data-trace-missing` tường minh. **Plausible-wrong fixtures** (trông đúng nhưng sai).
- **Docs-sync verifier** với 17 drift class; ADR 0005: *"rule chỉ sống trong văn xuôi thì sẽ hỏng"* → mỗi rule thành checker có test 2 chiều. Merge policy dạng dữ liệu (`.maintainer-policy.json`), lint ratchet, `doctor --json`, MCP server cung cấp **checks** chứ không phải generation; manifest cho 5 host từ một root.

### Điểm mạnh áp dụng
| # | Pattern | Subsystem | Quyết định |
|---|---|---|---|
| DD1 | Router skill + token cap + lazy reference + description-hook CI | Skill Registry + Context Engine | **Adopt** |
| DD2 | Measured, actionable verifier messages | Verification (mọi checker) | **Adopt làm chuẩn định dạng finding** |
| DD3 | Docs-sync drift linter có drift class | Documentation Quality Gate | **Adopt** + mở rộng code↔docs |
| DD4 | Fidelity ledger cho mọi phép biến đổi | Context (compression), Docs, Memory consolidation | **Adopt** |
| DD5 | Traceability diagram sinh từ KG | Knowledge Graph + Docs | **Adapt** |
| DD6 | Brand/profile onboarding có confidence + receipt + consent | Tenant config | **Adopt** |
| DD7 | Plausible-wrong fixtures | Verification test suite | **Adopt** |
| DD8 | Policy-as-data, same-head AI-review gate, lint ratchet | Governance | **Adopt** (provider review cắm được) |
| DD9 | "Rule chỉ trong văn xuôi = rule hỏng" | Toàn platform | **Adopt làm nguyên tắc** |

**Rủi ro:** việc sinh do LLM tự do, không gì *buộc* agent chạy check; heuristic geometry gắn template; chưa kiểm tra drift giữa diagram và hệ thống thật.

---

## 6. Craft Anything — Evidence model & vòng Study → Build → Check → Refine → Ready

### Cơ chế chính
- **`Evidence` record** (`crates/evidence/src/lib.rs`): subject, operation, params, result, summary, **Confidence** (`observed | derived | inferred`), **Authority** (`original-files | our-run | earlier-record | outside-service | reasoning`), Environment, **Limitations** (code + message), **Coverage** (`complete | partial | unknown`, examined/total/next_offset), Locations, **links** (DAG nguồn gốc), `carries_target_content`. **id = `ev_` + SHA-256 của canonical JSON** → phát hiện giả mạo.
- **`Unknown`** (`unknown.rs`): câu hỏi, severity, status (`open/investigating/blocked/contradicted/resolved`), **probes** (cách kiểm chứng), evidence for/against; *resolution chỉ hợp lệ khi trích ≥1 evidence*; optimistic concurrency.
- **Error contract:** 22 `ErrorCode` ổn định, có category + remediation.
- **`ToolSpec` + `Effects` bitflags** (`crates/engine/src/tool.rs`): mutates_session/target, writes_fs, launches_process, network, may_discard, **executes_foreign_code**, mutates_device, idempotent, carries_target_content → **consent, MCP hint và policy đều suy ra từ effects**. Text kép: `summary` cho agent, `beginner` cho người.
- **Progressive toolsets:** chỉ liệt kê core trước; `enable_toolset` mở thêm; gọi tool ẩn thì tự bật. **Response budget** (80KB cho Claude Code) → kết quả quá lớn trả summary + `evidence://<id>` + phân trang.
- **Check verdict:** `good() = passed AND không còn unknown AND mọi claim pass AND similarity ≥ bar` → **thiếu evidence không bao giờ = pass**. Check website: nhiều viewport (390/768/1440), ≤12 route, layout + perceptual + text + structure + **a11y floor**.
- **Circuit breaker:** stall theo content-fingerprint (2 lượt không đổi), `NOT_WORKING_CHECK_LIMIT=10` xuyên run, retry empty-turn ≤2, giới hạn round/thời gian.
- **Investigation memory:** brief / plan / hypotheses (*kèm prediction*) / findings (chỉ báo cáo từ findings) / handoff – có revision. Journal JSONL (tool call, token, cost).
- **`Grants`** (`ai/src/cli_agents/grants.rs`): bảng Yes/No/NotYet cho từng adapter (tool_server, approvals, resume…), **có test đối chiếu**. **Headless parity test:** mọi action UI phải có đường CLI/MCP. Inbox file-based cho câu hỏi/approval. Status ledger ghi "*đã verify bằng cách nào*". AGENTS.md: "không bao giờ báo check chưa chạy là passed", "không làm yếu test", "dừng sau 2 lần fix thất bại".
- Clean room **chỉ là policy, không phải OS sandbox** (tài liệu tự thừa nhận).

### Điểm mạnh áp dụng
| # | Pattern | Subsystem | Quyết định |
|---|---|---|---|
| CA1 | Evidence record chuẩn (confidence, authority, coverage, limitations, links, content-addressed) | Verification & Evidence | **Adopt làm atom của Evidence Bundle** |
| CA2 | Unknown first-class; **unknown chặn Ready** | Verification + Orchestration | **Adopt** |
| CA3 | Hypothesis + prediction ledger tách khỏi findings | Memory B / Investigation | **Adopt** |
| CA4 | ToolSpec + Effects → policy suy ra từ effects | Tool Gateway | **Adopt toàn bộ** (pattern mạnh nhất cho Gateway) |
| CA5 | Progressive toolsets + response budget + `evidence://` paging | Tool Gateway + Context | **Adopt** |
| CA6 | Untrusted-content provenance tag | Context + Policy | **Adopt** |
| CA7 | CheckResult đa tín hiệu, per-claim acceptance | Verification | **Adopt** |
| CA8 | Anti-stall breakers | Harness – State Manager | **Adopt** |
| CA9 | Grants table có test | Harness Adapter | **Adopt** (kết hợp OG2) |
| CA10 | Headless parity test | Governance/UX | **Adopt** – mọi thao tác UI có API |
| CA11 | Status ledger "how verified"; skipped ≠ passed | Evidence | **Adopt làm invariant** |

**Rủi ro:** early alpha; clean room ≠ sandbox; rủi ro pháp lý của reverse-engineering; inbox/journal đơn máy, không RBAC/tenant.

---

## 7. Agent Reach — Capability contract & fallback cho Tool Gateway

### Cơ chế chính
- **Contract khai báo** (`channels/base.py`): `Action(name, params, backends=((label, method), …), live_test, timeout, public_web_scopes)` — một nguồn dữ liệu điều khiển routing, docs, health check và bảng skill.
- **Dispatcher** (`runtime/dispatch.py`): validate *trước* mọi side effect → cooldown theo platform → public-first (least privilege) → slot đồng thời (2/site, 4 tổng) + pacing → duyệt backend theo thứ tự; **pause theo mã lỗi** (`TIMEOUT 60s, UPSTREAM_BROKEN 120s…`) lưu kèm fingerprint môi trường; **một deadline chung cho cả chuỗi**; **FINAL_CODES** (`NOT_FOUND, BAD_INPUT, PLATFORM_BLOCKED, RATE_LIMITED, NEED_LOGIN, BUSY`) **dừng chuỗi** – không đổi backend để lách; fallback public-web chỉ khi mọi lỗi là transient; **attempts trail** trong mọi kết quả.
- **Envelope** (`runtime/result.py`): `{schema_version, ok, channel, action, backend, items[], meta{elapsed_ms, attempts[]}, error{code, message, hint}}` — mỗi mã lỗi kèm **hint cho agent** (nên làm gì / không nên làm gì); message được lọc credential.
- **Health = evidence**, không phải boolean (`runtime/manage.py`): fingerprint SHA-256 (version, source hash, proxy, tool version…), cửa sổ freshness, **kết quả rỗng = unhealthy**, phát hiện **regression** (pass → fail). `doctor` offline ≠ `check` live.
- **Ownership ledger** (`runtime/state.py`): chỉ xóa file do chính tool tạo. **Release gate:** mỗi action cần live evidence gắn source hash hoặc waiver có lý do.

### Điểm mạnh áp dụng
| # | Pattern | Subsystem | Quyết định |
|---|---|---|---|
| AR1 | Capability contract khai báo, backend có thứ tự | Tool Registry + Capability Router | **Adopt**; thứ tự backend do policy (cost/latency/trust/tenant), registry trong DB |
| AR2 | Phân loại lỗi final vs retryable + hint | Backend Router / Error protocol | **Adopt làm protocol của Gateway** |
| AR3 | Circuit breaker theo mã lỗi + fingerprint invalidation + half-open | Health Monitor | **Adopt** |
| AR4 | Health evidence có fingerprint + freshness + regression | Health Monitor + Skill Memory | **Adopt** |
| AR5 | Global deadline, attempts trail | Tool Gateway | **Adopt** |
| AR6 | Slot/pacing/cooldown theo tài nguyên (CI runner, LLM quota, API) | Resource Governor (mới) | **Adopt** |
| AR7 | Resource ownership ledger (branch, repo, cloud resource agent tạo ra) | Governance | **Adopt** |
| AR8 | Capability release gate có waiver | Gateway lifecycle | **Adopt** |
| AR9 | Content-sufficiency check (trang login/captcha ≠ thành công) | Tool Gateway | **Adopt** |
| AR10 | Cookie harvesting từ Chrome cá nhân, stealth browser, scraping có đăng nhập | – | **Avoid** – vi phạm ToS, rủi ro credential |

---

## 8. ARTEX — Dual graph, evidence-backed findings, governed self-improvement

### Cơ chế chính
- **Asset graph** (`db/schema.sql`, `db/assets.go`): identity & containment **do code tính** (partial unique index theo type), agent chỉ nộp quan sát thô; provenance của liên kết (`explicit | scope`).
- **Exploration graph** theo task: node `goal | intent | fact | finding | hint | digest`, mỗi kind có **state machine enforce bằng DB CHECK**; edge tập đóng `spawns | derived_from | yields | proves | covers`; `exploration_anchors(node_id, asset_id)` nối 2 graph. Fact con: *capability ledger* (held/required/closed), *hypothesis* (đóng/mở lại cần evidence mới).
- **Findings & evidence:** các trục **trực giao** — `status` (disposition của người), `verification_status` + `poe_level 0–4` (proof ladder; "verified" cần ≥3 + trích dẫn được server **kiểm tra nguyên văn**), `report_state`; `counterevidence`, `confidence_rationale`. Evidence blob **content-addressed bất biến** (`evidence/blobs/<hash>`), đọc sai hash là lỗi; binding role `baseline | proof | verification | supporting`; **`evidence_version`** → báo cáo dựa trên version cũ bị đánh dấu stale. Thứ tự ghi: file → 1 transaction PG → notify sau commit. `finding_retests` first-class. Dedup bằng fingerprint xác định, **bỏ phiếu trắng khi mơ hồ** rồi mới triage bằng model rẻ.
- **Engine:** planner là nguồn sinh intent duy nhất; worker claim intent bằng **lease + fencing token + heartbeat (TTL 90s)**; debounce theo thay đổi graph; quiet mode theo fingerprint goal; operator steering không giết run; hủy có ghi nguyên nhân.
- **Context:** cold-graph digest (node không nằm upstream intent sống ≥6 round → gộp thành digest, `content_version` làm digest cũ mất hiệu lực); deferred tool/skill index giữ prompt cacheable; spill output lớn; đo kích thước context *trước khi* tối ưu.
- **Governance:** intercept gate allow/deny/ask, **lệnh shell ghép không thừa hưởng allow** (fail-closed), `decided_by ∈ human/rule/model/system`; risk score tính tại thời điểm đọc; **closed-question judge: model trả lời câu hỏi cố định, code quyết định**; DNS pin tại connect-time (chống TOCTOU); nonce-tagged data envelope cho tool output; AES-256-GCM có AAD theo cột; budget phân cấp task → intent → round có dự trữ wrap-up; anti-poll & discovery-exhaustion gate; LLM pool failover có cooldown ladder 1/5/30 phút.
- **RSI lessons** (`docs/rsi-lessons.md`): lesson = cue + action + ≥1 evidence row, **ghi bằng rule, không bằng LLM**; kind positive/negative/caution; `candidate → adopted → retired`; khi phán quyết bị đảo → **rút evidence** → lesson hết support thì tự retire; scope theo tenant; **task đa tenant không tạo lesson**; inject ≤8 lesson/1.800 ký tự, đóng khung "kết quả trước đây, không phải chỉ thị"; mode `off/shadow/inject` + usage log để A/B.
- **Loop C contract** (`RSI.md`): task live chỉ *đề xuất*; **chỉ benchmark held-out mới được adopt**; owner duyệt; safety gate bất biến; prompt có version, rollback 1 bước.
- `coverage_ledger`: **không có dòng = chưa kiểm tra, không phải sạch**. `skill_gaps`: biến lần trượt thành backlog có evidence. Release có SHA-256, SBOM CycloneDX, provenance attestation; migration hash, fix-forward.

### Điểm mạnh áp dụng
| # | Pattern | Subsystem | Quyết định |
|---|---|---|---|
| AX1 | Dual graph + anchor; identity do code tính; edge tập đóng; state machine enforce ở DB | Knowledge Graph | **Re-implement** cho ontology SDLC (bảng typed, không dùng 1 bảng rộng) |
| AX2 | Trạng thái trực giao: disposition / verification / publication / retest | Verification & Evidence | **Adopt** |
| AX3 | Proof ladder do code tính (không do agent tự khai) | Verification | **Adapt**: 0 asserted · 1 static · 2 unit · 3 integration/e2e reproduction · 4 production/canary |
| AX4 | CAS evidence bất biến, binding role, evidence version → stale propagation | Evidence Store | **Adopt** |
| AX5 | Lesson có evidence, rút evidence → auto-retire, shadow/inject + usage log | Memory Engine | **Adopt** |
| AX6 | Loop C: chỉ benchmark held-out mới adopt thay đổi | Evaluation & Self-improvement Governance (mới) | **Adopt** |
| AX7 | Lease + fencing token cho work item | Orchestration / Scheduler | **Adopt** |
| AX8 | Hierarchical budget có reserve | Governance | **Adopt** |
| AX9 | Closed-question judge; compound command fail-closed; `decided_by` | Policy Engine | **Adopt** |
| AX10 | DNS pinning, nonce envelope, AAD encryption | Security baseline | **Adopt** |
| AX11 | Coverage ledger "absent = unexamined" | Verification + Governance | **Adopt** |
| AX12 | Negative knowledge (dead-end, hypothesis đã đóng) | Memory B | **Adopt** |
| AX13 | Cold-graph digest compaction | Context Engine | **Adopt** |
| AX14 | Skill-gap telemetry | Product/Platform backlog | **Adopt** |
| AX15 | Copy code/schema AGPL; nội dung offensive dual-use | – | **Avoid** |

---

## 9. Ma trận tổng hợp: subsystem AEIP ← nguồn pattern tốt nhất

| Subsystem | Nguồn chính | Nguồn bổ trợ |
|---|---|---|
| Product Intelligence | Easy-Vibe (method), OMC deep-interview | ECC spec-miner, Craft brief schema |
| Spec & Traceability *(mới)* | Easy-Vibe spec lifecycle, OMC amendments | Diagram Design `data-trace-*` |
| Orchestration | OMC Graph Core | ARTEX lease/fencing, Easy-Vibe task frontier, Craft breakers |
| Decision Plane *(mới)* | OMC Jev (rule twin + shadow) | ARTEX closed-question judge |
| Meta-Harness & Runtime | Omnigent Executor + capabilities + bench | ECC Agent IR, Craft Grants, OMC hooks |
| Policy Engine | Omnigent 6-phase pipeline | ECC GateGuard/config-protection, ARTEX intercept gate, Craft Effects |
| Sandbox / Secrets / Egress | Omnigent credential proxy + egress DSL | ECC "no sandbox no exec", ARTEX DNS pinning |
| Memory Engine | ARTEX RSI lessons | ECC instincts + vault, Omnigent memory, OMC typed project memory |
| Context Engine | ECC context profiles/digests | Diagram Design router skill, OMC directory injection, ARTEX cold digest, Craft paging |
| Tool Gateway | Craft ToolSpec/Effects + Agent Reach capability contract | ARTEX policy layer, ECC MCP breaker |
| Knowledge Graph | ARTEX dual graph | ECC context_graph, OMC glossary |
| Verification & Evidence | Craft Evidence/Unknown/CheckResult + ARTEX CAS/proof ladder | OMC verification ledger, ECC hash-chain + pass^k, Diagram Design verifiers |
| Documentation | Diagram Design | Easy-Vibe ADR/glossary |
| Evaluation & Self-improvement *(mới)* | ARTEX Loop C | ECC harness promotion, OMC sealed evaluator |
| Governance & Observability | Omnigent OTel + budgets | Agent Reach ownership ledger, ARTEX coverage/budget ledgers |
| Human Inbox / HITL *(mới)* | Omnigent Inbox | Craft inbox, OMC approval node |

## 10. Những điều KHÔNG áp dụng

1. Sao chép code/schema ARTEX (AGPL) và nội dung Easy-Vibe (NC-SA).
2. Scraping có đăng nhập, cookie harvesting, stealth browser của Agent Reach.
3. Cài nguyên bộ skill/hook của ECC hoặc OMC (xung đột hook, phình context).
4. Điều khiển luồng bằng văn bản prompt (OMC/ECC) — MSN phải enforce bằng code/policy.
5. tmux làm nền worker (OMC) — dùng container/microVM.
6. Coi "clean room"/policy là sandbox (Craft tự thừa nhận).
7. Gắn Databricks (Omnigent) hoặc gửi state orchestration ra API bên ngoài (OMC Jev).
