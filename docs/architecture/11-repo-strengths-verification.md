# 11 — Đối chiếu điểm mạnh của 8 repo với hệ thống v3 (verification 01/12/2026)

> Bổ sung cho `01-repo-analysis.md`. Tài liệu `01` chọn pattern nào được adopt. Tài liệu này kiểm tra **code v3 hiện tại** có thực sự hiện thực các pattern đó không, ghi lại phần đã bổ sung trong đợt này, và liệt kê các gap còn lại theo mức ưu tiên.

**Phương pháp.** Đọc tĩnh toàn bộ code v3 theo ba plane: Python `services/intelligence/ai`, Go/Rust `execution-plane` + orchestrator, và TS `control-plane` + console + migrations. Mỗi năng lực được xếp loại:
- ✅ **enforce bằng code** (có test);
- 🟡 **một phần**;
- ❌ **thiếu**.

Quy tắc đánh giá giữ nguyên tinh thần invariant 10 (`00` §4): rule chỉ nằm trong prompt thì coi như **chưa tồn tại**.

## 0. Tóm tắt

| Repo | Đã có trước đợt này | Bổ sung trong đợt này | Gap lớn còn lại |
|---|---|---|---|
| Easy-Vibe | Ambiguity gate, spec 4 lớp (EARS + G/W/T), spec replay, rigor ladder theo tier | **Product Discovery engine** (Double Diamond, JTBD, Mom Test, MoSCoW, readiness theo tier, nối vào spec/G1) | User journey/NFR có kiểu; bước prototype UI |
| Omnigent | Executor event stream, capability manifest + bench DRIFT, PDP 5 scope (deny-final), 9 phase, sandbox attest | — | Codex chạy tool trước khi được kiểm tra; harness không gọi phase TOOL_RESULT/LLM_*; budget spend không được ghi |
| OMC | DAG fan-out/join, contract-first, lease/fencing, completion guard, attribution trước retry, consensus T3+ | Verdict của gate được ghi vào execution graph | Không có re-planning động, merge coordinator, execution mode tường minh |
| ECC | Skill registry (route theo keyword/path), memory lifecycle + nonce envelope, Loop C, hook registry | **Instinct → skill**: proposal → draft "learned" → chỉ activate sau Loop C adopt | Mới có 3 hook thật; danh sách disable hook chưa nối config |
| Diagram Design | Diagram sinh từ `DiagramModel` có kiểu (ERD/API/C4 container deterministic) | — | Chưa có diagram threat-model/state/task-DAG; chưa có drift checker giữa diagram và code |
| Craft Anything | Evidence record (confidence/authority/coverage/limitations, CAS id), Unknown chặn gate, proof ladder P0–P4 | — | Visual verification: chưa có baseline/diff, chưa bind kết quả vào AC |
| Agent-Reach | Capability contract, mã lỗi final/retryable + hint, breaker, health-as-evidence, phát hiện trang login | **Research assessment** (credibility, freshness, dedup, corroboration, contradiction, ADR readiness) + skill + quyền `web.search` cho architect | Tool `web.search` chưa có backend ở Tool Gateway |
| ARTEX | Dual-graph schema + anchor + state machine; ghi work_item→task→agent_run→evidence | **Anchor execution → requirement**, failure node, code_change, verdict; requirement chỉ `satisfied` khi verifier độc lập pass | Platform chưa chiếu event (spec/gate/finding) vào KG; finding chưa có trạng thái trực giao/retest |

## 1. Easy-Vibe — Product Intelligence

| Điểm mạnh | Trạng thái | Bằng chứng / ghi chú |
|---|---|---|
| Product Discovery trước BA (vấn đề, người dùng, quy trình hiện tại, nguồn dữ liệu, quyết định, tiêu chí thành công) | ❌ → ✅ | Trước đây chỉ có schema `IntakeBrief` mà không có engine nào sinh ra. **Mới:** `product/discovery.py` + `ProductIntelligence.discover()` |
| Double Diamond | ❌ → ✅ | `DiscoveryBrief.phase`: `discover` cho đến khi có đủ problem + ≥1 job + ≥1 metric, sau đó mới sang `define` |
| Jobs-To-Be-Done | ❌ → ✅ | Code trích job từ dạng "As a …, I want … so that …" và "When …, I want … so I can …" |
| The Mom Test | ❌ → ✅ | `classify_evidence`: **code** phân loại behaviour/data (đã xác thực) và opinion/speculation (chưa xác thực). Model không được tự đánh dấu "validated". Mỗi giả định chưa xác thực có probe hỏi về hành vi trong quá khứ |
| Requirement validation bằng bằng chứng | ❌ → ✅ | `apply_discovery`: giả định chưa xác thực và topic còn thiếu trở thành open question của spec, **blocking từ T3**. G1 (`orchestrator/internal/workflows/lifecycle.go`) đã chặn khi còn blocking question. Câu trả lời chỉ đóng giả định khi có evidence hành vi/dữ liệu hoặc khi người chấp nhận rủi ro một cách tường minh |
| MVP prioritization | ❌ → ✅ (trong brief) | MoSCoW. Mục WON'T được chuyển thành `non_goals` của spec. Success metric được chuyển thành `constraints` |
| Rigor ladder theo rủi ro | ✅ | `decision/profiles.py` (`TierProfile`). Discovery thêm `required_topics(tier)`: T1 cần problem + users; T2 cần thêm metrics + workflow (với data product thì thêm nguồn dữ liệu và quyết định); T3+ cần thêm jobs + evidence |
| Spec coding (goal → behaviour → rules → acceptance), non-goals, open questions | ✅ | `product/models.py` `SpecDraft`; EARS được kiểm bằng regex; mỗi AC phải đạt được proof level yêu cầu |
| Fresh-session replay | ✅ | `product/replay.py`; G1 yêu cầu replay ≥ 0.8 |
| Prototype-first | ❌ | Mới chỉ là hướng dẫn trong skill `product-discovery`. Chưa có bước prototype trong workflow (gap P2) |
| User journey, NFR có kiểu | 🟡 | NFR vẫn là `constraints` dạng text. Thêm field vào `SpecDraft` proto cần sửa contract (gap P2) |

## 2. Omnigent — Meta-Harness & governance

| Điểm mạnh | Trạng thái | Bằng chứng / ghi chú |
|---|---|---|
| Multi-harness abstraction | 🟡 | `harness-runner/internal/adapters/executor.go`: event stream chuẩn hóa. Hai adapter thật là `claude-code` và `codex`, cộng với `mock`. Chưa có Cursor/OpenCode/Goose. Theo `01` §2, scrape TUI là rủi ro, nên chỉ thêm adapter khi vendor có chế độ headless/SDK |
| Capability manifest + conformance bench | ✅ | `adapters/bench.go`, `conformance.go` (PASS/DRIFT/FAIL) |
| Execution router | 🟡 | Model được chọn theo role/tier (`router/router.go`). Adapter lấy từ `adapter_hint`; verifier khác vendor ở T2+. Chưa có binding harness theo từng role trong registry |
| Policy 3 tầng, chặt nhất thắng | ✅ | `platform/src/policy/engine.ts`: platform → tenant → project → role → session, deny là cuối cùng. Chưa có policy cấu hình theo project/session (chỉ có tham số tenant) |
| Policy có state, redaction | ✅ | `policy/state.ts`, `RedactionPolicy` |
| Sandbox | 🟡 | Docker driver thật và có attest. "Không có sandbox thì không thực thi" được enforce. K8s driver còn là stub. Cloud sandbox (E2B/Modal/Daytona) không nằm trong ADR-005 (microVM) |
| Cost/budget phân cấp | 🟡 | Có model (`platform/src/work/budget.ts`), nhưng **`BudgetManager.charge` không có caller**. PDP chỉ đọc budget của task. Harness chỉ enforce budget theo session (gap P0) |
| Collaboration (observe/steer) | ✅ | `harness-ops`: steer/pause/cancel/resume có hash chain. Console poll 2 giây |

## 3. Oh-My-ClaudeCode — Orchestration

| Điểm mạnh | Trạng thái | Bằng chứng / ghi chú |
|---|---|---|
| Team pipeline Plan → PRD → Exec → Verify → Fix | ✅ | Temporal `WorkItemLifecycle` → `PlanWork` (planner/architect/critic consensus, pre-mortem) → LangGraph `FeatureGraph`. Khi verdict là `needs_fix`/`rejected`, task chạy lại dưới lease mới kèm guidance |
| Agent specialization + tool deny-list | ✅ | `agents/roles/*.json` + `platform/src/policy/builtins.ts` (verifier không có quyền ghi) |
| Parallel execution + ownership | 🟡 | Fan-out/join theo DAG; ownership fence được kiểm khi cấp lease và trong hook ghi file. **Chưa có merge coordinator, chưa checkout SCM thật** (gap P0, xem README "Known gaps") |
| Persistent loop đến khi được kiểm chứng | ✅ | Harness: Verify → Attribute → Recover có giới hạn (`loop/recovery.go`, breakers). Completion guard (`loop/guard.go`) |
| Execution modes (autopilot/team/plan…) | 🟡 | Mức tự chủ bị giới hạn theo tier (`cap_autonomy`). Chưa có chế độ plan-only/autonomous tường minh và chưa có giới hạn concurrency theo plan |
| Re-planning khi lỗi | ❌ | Hiện tại lỗi chỉ dẫn đến retry, escalate hoặc chạy lại cùng plan (gap P1) |
| Verification ledger gắn evidence | ✅ → mở rộng | Evidence + gate ở platform. **Mới:** verdict từng attempt được ghi vào execution graph (`GraphDeps.on_verdict`) |

## 4. ECC — Skills, hooks, memory, learning, evals

| Điểm mạnh | Trạng thái | Bằng chứng / ghi chú |
|---|---|---|
| Skill engineering (load theo nhu cầu) | ✅ | `agents/skills.py` + `context/disclosure.py`. Skill được route theo keyword/path, có giới hạn kích thước, binding theo role, và cần four-eyes khi activate. **Mới:** thêm skill `product-discovery` và `engineering-research` |
| Hooks engineering | 🟡 | `harness-runner/internal/hooks`: registry có id, fail-mode và profile. Mới có 3 hook thật (protected-paths, autonomy-guardrails, completion-guard). Chưa có lint-on-write. Disable list chưa nối config (gap P1) |
| Instinct → skill evolution | 🟡 → ✅ | Trước: consolidation sinh `SkillProposal`, nhưng proposal không đi tới registry nào. **Mới:** `SkillRegistry.import_proposal` + `POST /v1/skills:fromProposal`. Proposal phải trùng bản ghi trong `memory.skills_index` (cùng tenant, version, signature và đang ở `proposed`). Draft mang provenance và **chỉ được activate khi Loop C đã adopt đúng version đó** (`loop_c_adoption_check`); nếu không có checker thì fail closed (invariant 9) |
| Memory persistence + lifecycle | ✅ | `memory/`: 5 form × 16 domain, admission scan, nonce envelope, lesson tự retire khi bị rút evidence |
| Security rules | ✅ | Guard Rust, protected paths, redaction, egress |
| Evaluation (pass@k / pass^k, held-out, sealed evaluator) | ✅ | `evaluation/`. Lưu ý: Loop C mới là thư viện, chưa được nối vào server/HTTP (gap P1) |

## 5. Diagram Design — Visualization

| Điểm mạnh | Trạng thái | Bằng chứng / ghi chú |
|---|---|---|
| Diagram sinh từ dữ liệu cấu trúc | ✅ | `architecture/model.py` `DiagramModel` được validate, `mermaid.py` render. ERD, API và C4 container được trích deterministic từ SQL/proto/layout |
| Diagram do LLM soạn nhưng bị ràng buộc | ✅ | `architecture/drafting.py`: kết quả được validate theo schema và có rule fallback |
| Thiếu loại diagram | ❌ | Threat model, state diagram (từ `KIND_STATES`) và task DAG (từ `WorkPlan`) (gap P2) |
| Quality check / drift | 🟡 | Có validate model. Chưa có checker so diagram với code (gap P2) |

## 6. Craft Anything — Understanding & verification

| Điểm mạnh | Trạng thái | Bằng chứng / ghi chú |
|---|---|---|
| Evidence-based understanding | ✅ | Evidence record trong `platform/src/evidence/core.ts`; Unknown ≥ medium chặn mọi gate |
| Existing-system understanding (brownfield) | 🟡 | Đã trích được route, ERD, proto, C4 vào KG (`knowledge/codeintel`, `architecture/extractors`). Chưa có bước sinh "Existing System Specification" (gap P2) |
| Visual & functional verification | 🟡 | Có `browser.qa` (viewport 390/768/1440, a11y) nhưng chỉ proxy sang sandbox. Chưa có baseline/diff, chưa bind vào AC, chưa có proto (gap P1) |

## 7. Agent-Reach — Research

| Điểm mạnh | Trạng thái | Bằng chứng / ghi chú |
|---|---|---|
| Unified capability, health, error protocol | ✅ | `tool-gateway/src/core` (capability contract, breaker, governor, health có fingerprint) |
| Multi-source research cho Architect | ❌ → 🟡 | **Mới:** `research/` đánh giá nguồn bằng code:<br>- phân loại nguồn (docs/standard/advisory/release/code/issue/Q&A/blog/forum/social);<br>- credibility × freshness (half-life ngắn hơn cho fact biến động);<br>- canonical URL + dedup theo hash;<br>- độc lập theo publisher (owner trên GitHub);<br>- verdict verified/corroborated/unverified/contested/unsupported;<br>- ADR readiness: claim quyết định phải verified/corroborated và có ≥ 2 phương án;<br>- excerpt được bọc nonce envelope.<br>API `POST /v1/research:assess`. Còn thiếu backend `web.search` trong Tool Gateway (gap P1) |
| Nội dung cộng đồng ≠ sự thật | ✅ (mới) | Forum/social không bao giờ tự verify một claim. Mỗi nguồn đều có limitations |
| Scraping có đăng nhập (X, Xiaohongshu…) | **Không áp dụng** | Giữ quyết định AR10 (`01` §7): rủi ro ToS và credential |

## 8. ARTEX — Autonomy with brakes, two graphs, evidence

| Điểm mạnh | Trạng thái | Bằng chứng / ghi chú |
|---|---|---|
| Planner–worker | ✅ | PlanWork (planner) → orchestrator cấp lease → harness (worker) → verdict quay về graph |
| Two-graph architecture | 🟡 → ✅ (phía AI) | Schema `kg` có engineering graph + evidence graph + anchor. Trước đây chỉ ghi work_item→task→agent_run→evidence, **không có anchor nào**, nên traceability từ requirement luôn rỗng. **Mới:** `knowledge/execution.py` `ExecutionRecorder`:<br>- requirement node cho mỗi AC của spec đã duyệt;<br>- anchor task → requirement (`implements`/`tests`/`references` theo role);<br>- spec, code_change (head commit), failure node, trạng thái agent_run;<br>- verdict gate từng attempt;<br>- requirement chỉ chuyển `satisfied` khi **task VERIFIER độc lập** pass.<br>`KnowledgeService.requirement_traceability(spec, AC)` |
| Evidence-backed findings | 🟡 | Evidence có proof ladder do code tính. Finding mới có một trạng thái; chưa có verification/publication/retest trực giao (gap P1) |
| Autonomy with brakes | ✅ | Approval theo SE class, scope/protected paths, budget theo session, tool output được đóng khung là dữ liệu |

## 9. Thay đổi trong đợt này (code + test)

| Hạng mục | File | Test |
|---|---|---|
| Product Discovery | `msn_ai/product/discovery.py`, `product/engine.py` (`discover`, `draft_spec` áp discovery), `product/programs.py` (`DiscoverProduct`), `agents/outputs.py` (`IntakeBrief` thêm field tùy chọn) | `tests/product/test_discovery.py` (10) |
| Two-graph anchoring + verdict | `msn_ai/knowledge/execution.py`, `knowledge/service.py` (`record_requirements`, `requirement_traceability`), `agents/graph.py` (`on_verdict`), `agents/service.py`, `server_main.py` (`GraphVerdictRecorder`) | `tests/knowledge/test_execution_recorder.py` (3 × memory + Postgres), `tests/agents/test_feature_graph.py` (+1) |
| Instinct → skill (Loop C gated) | `msn_ai/agents/skills.py` (`import_proposal`, `adoption_check`, `loop_c_adoption_check`), `http_api.py` (`/v1/skills:fromProposal`) | `tests/agents/test_learned_skills.py` (9, gồm luồng Loop C thật) |
| Research assessment | `msn_ai/research/` (`models.py`, `assess.py`), `http_api.py` (`/v1/research:assess`, `/v1/product:discover`) | `tests/research/test_research_assess.py` (16) |
| Prose | `agents/skills/product-discovery.md`, `agents/skills/engineering-research.md`; binding vào `product.json` và `architect.json` (thêm `web.search` cho architect, khớp với PDP `builtins.ts`) | qua test registry |

Không sửa `api/proto/` (CONVENTIONS §2). Mọi năng lực mới đi qua RPC sẵn có (DraftSpec áp discovery) hoặc HTTP admin API.

## 10. Gap register

### 10.1 Đã đóng trong đợt 2

| Gap (ưu tiên cũ) | Cách đóng | Test |
|---|---|---|
| **P0** Budget spend không được ghi | Harness phát `usage.recorded` (usage **lũy kế** của agent run) mỗi turn và khi kết thúc (`loop/controller.go`). Platform append event **cùng transaction** với việc trừ budget (`harness-ops/usage.ts`): trừ `lũy kế − đã ghi` trên agent_run → task → work item → project → tenant, khóa chuỗi `FOR UPDATE`, nên replay/trùng/sai thứ tự không trừ hai lần. Lỗi khi trừ budget rollback về savepoint và ghi `usage.accrual_failed`, không chặn event log. PDP đọc **toàn chuỗi** budget (`chainBudget`): giới hạn tenant/project có hiệu lực ở mọi tool call | `platform/test/usage-accrual.test.ts` (7), `harness loop_test.go` (+1) |
| **P0** Codex chạy tool trước khi kiểm tra policy | `StartTask` từ chối (`POLICY_DENY`) adapter không có pre-tool hook (`ToolHookCoverage != all_tools`) trong sandbox profile có quyền ghi. Codex chỉ chạy profile read-only (verifier/review) với `--sandbox read-only`. Ngoại lệ phải bật tường minh bằng `MSN_HARNESS_ALLOW_UNHOOKED_WRITES` | `service_test.go` (+2) |
| **P0** Không checkout SCM / không merge | `service/scm.go`: **integration repo theo work item** (clone `repo_ref` khi `MSN_HARNESS_SCM_CHECKOUT`, nếu không thì baseline rỗng). Workspace của task là clone tại `base_commit`. Nhiều upstream head thì được **merge trước khi agent chạy**; xung đột thì task bị từ chối (`CONFLICT`). Khi ready-for-verification, harness (không phải agent) publish kết quả lên `task/<id>` mà không di chuyển HEAD của workspace. AI graph đặt `base_commit` của task phụ thuộc = head của các upstream, nên **verifier thấy thay đổi của builder**. Devstack bật `MSN_HARNESS_SCM` | `scm_test.go` (6), `test_feature_graph.py` (+1) |
| P1 Harness không gọi TOOL_RESULT; output sandbox không bọc nonce | `loop/resultpolicy.go`: PDP phase TOOL_RESULT trước khi output quay lại agent (transform → redact; deny/ask → giữ lại nội dung). `loop/untrusted.go`: nonce envelope giống Tool Gateway. LLM_REQUEST/RESPONSE **không** làm được: CLI vendor tự gọi model | `resultpolicy_test.go` (9) |
| P1 Finding không có trạng thái trực giao / retest | Migration `0027_findings_lifecycle.sql` (RLS, retest append-only). `evidence/findings.ts`:<br>- dedupe theo fingerprint;<br>- `fixed` chỉ sau một retest `not_reproduced` có evidence;<br>- `still_present` → `regressed`;<br>- accepted_risk/false_positive/wont_fix cần người và lý do;<br>- proof level do code tính.<br>**G4 đọc finding đã lưu**. REST `/v1/work-items/{id}/findings`, `/v1/findings/{id}:retest`, `:disposition` | `findings.test.ts` (16), `findings.int.test.ts` (2) |
| P1 Không có backend `web.search` | `tool-gateway/src/connectors/web-search.ts`: SearXNG (không cần key) và Brave (key chỉ ở header), backend có thứ tự + breaker + health. URL được chuẩn hóa/dedupe, tối đa 20 kết quả, kết quả bọc nonce, tuân theo egress allow-list | `web-search.test.ts` (14) |
| P1 Hook: disable list, lint-on-write | `MSN_HARNESS_DISABLED_HOOKS`; hook protected/fail-closed **không bao giờ** tắt được. `msn.lint-on-write` (gofmt / node --check / ast.parse, fail-open, profile standard+) | `disable_test.go`, `disabledhooks_test.go` |
| P2 Diagram threat-model / state / task-DAG; drift | `architecture/views.py`: task DAG theo lane song song; state diagram từ `KIND_STATES`; **STRIDE theo interaction** (trust boundary = group; edge chưa gán boundary được báo ra); drift declared ↔ extracted với thông điệp đo được. HTTP `/v1/architecture/views:*` | `test_arch_views.py` (5) |
| P2 Existing System Specification | `knowledge/existing_system.py`: từ KG đã index (chỉ dữ liệu quan sát), mỗi interface thành EARS "as-is", endpoint chưa có test evidence trong execution graph thành unknown. Có coverage/limitations theo section. `GET /v1/knowledge/existing-system` | `test_existing_system.py` (2) |
| P2 Harness binding theo role | `GraphConfig.role_adapters` (`MSN_AGENT_ROLE_ADAPTERS="reviewer=codex,…"`). Adapter không có hook chỉ được gán cho role read-only | `test_feature_graph.py` (+1) |

### 10.2 Còn lại

| Ưu tiên | Gap | Plane | Lý do |
|---|---|---|---|
| P1 | Re-planning động khi task thất bại sau attribution | Go + Py | Cần signal Temporal mới + ngữ cảnh lỗi trong `PlanWorkRequest` (sửa proto) |
| P1 | Visual verification: baseline/diff, bind `browser.qa` thành evidence theo AC | TS + Go + proto | Contract Playwright vẫn là HTTP và cần chuyển vào proto |
| P1 | Nối Loop C vào server (để `adoption_check` hoạt động ngoài test) | Py | Session `ai-sdlc-84` đang làm (Loop C admin routes) |
| P1 | Platform chiếu event (spec/gate/finding) vào KG | TS | Hiện phía AI ghi KG (execution recorder) |
| P2 | Prototype UI; user journey + NFR có kiểu trong spec | Py + proto | Cần sửa contract `SpecDraft` |
| P2 | Ngân sách theo ngày cho tenant | TS | Cần cửa sổ thời gian trong `exec.budgets` |

### 10.3 Việc vận hành trước khi dùng

1. **Áp migration `0027_findings_lifecycle.sql`** (`tools/migrate.py`). Nếu chưa áp, G4 qua app sẽ lỗi vì thiếu bảng `evidence.findings` (`reviews.api.int.test.ts` hiện fail 500 vì lý do này).
2. **Restart harness-runner, platform, ai, tool-gateway** để nạp code mới (devstack đang dùng chung với các session khác nên chưa restart), rồi chạy lại E2E (`pytest tests/e2e -m e2e`).
3. Cấu hình `web.search`: `MSN_WEB_SEARCH_SEARXNG_URL` hoặc `MSN_WEB_SEARCH_BRAVE_API_KEY`, và thêm host vào `MSN_TOOL_EGRESS_RULES`.
4. Tenant cấu hình `defaultVerdict=deny` sẽ bị giữ lại **toàn bộ** output tool trong sandbox (phase TOOL_RESULT mới). Kiểm tra bundle policy trước khi bật.

## 11. Điều chỉnh so với bản phân tích đầu vào

- **Adapter Cursor/OpenCode/Goose, cloud sandbox E2B/Modal/Daytona:** chưa thêm. `01` §2 đánh giá native/TUI harness là rủi ro (dễ vỡ, ToS). ADR-005 chọn microVM làm ranh giới bảo mật. Chỉ thêm adapter khi vendor có chế độ headless có kiểm soát tool trước khi chạy (bài học từ gap P0 của Codex).
- **Autopilot:** không thêm chế độ "tự chạy đến hết" vượt giới hạn tier. Mức tự chủ đã bị giới hạn theo risk tier, và mọi vòng lặp đều có breaker cùng attribution.
- **Agent-Reach:** chỉ lấy pattern gateway và đánh giá nguồn. Không làm scraping nền tảng cần đăng nhập.
- **Pháp lý:** Easy-Vibe (CC BY-NC-SA) và ARTEX (AGPL) được hiện thực lại từ phương pháp. Không sao chép nội dung hay code.
