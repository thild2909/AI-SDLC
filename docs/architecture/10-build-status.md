# 10 — Trạng thái Build MSN AEIP (01/12/2026)

> Code tại `C:\MSN\SDLC-v1\aeip` (git, 3 commit). Đối chiếu với kế hoạch `09-build-plan.md`.

## 1. Đã build

| Hạng mục | Kết quả |
|---|---|
| Packages | 23: contracts, db, work, events, inbox, policy, tool-gateway, decision-plane, evidence, verification-runners, failure-attribution, entropy-auditor, memory, context, kg, code-intel, harness-core, hooks, agent-ir, adapters, sandbox, platform, api-client |
| Apps | 8: api, orchestrator-worker, harness-runner, model-gateway, credential-proxy, egress-authz, console (Next.js), cli |
| Database | 11 migration (0000–0010). Mọi bảng có `tenant_id` và RLS. Migration được nối chuỗi hash và chỉ sửa tiến (fix-forward) |
| Hạ tầng | Terraform (15 module, 3 môi trường đa tài khoản), Helm (control và exec), Argo CD + Rollouts, Envoy egress, sandbox images, docker-compose local, 3 workflow GitHub Actions, CODEOWNERS |
| Benchmark | 30 task, 12 kịch bản SE-Memory, 9 grader, 3 cấu hình, các tập con nightly/conformance |
| ADR | ADR-001 đến 013, đang ở trạng thái Proposed |
| Quy mô | Khoảng 59.000 dòng TypeScript, cùng IaC và cấu hình |

## 2. Đã kiểm chứng (chạy thật trên máy này)

- **Test:** 92 file / **1.266 test pass**. `tsc` sạch cho toàn repo và cho console.
- **Luồng E2E** chạy in-process trên PGlite:
  - Một work item T1 đi qua các bước intake → spec (G1) → plan → harness → gates → completed → done, kết thúc với evidence bundle `verified`.
  - Có test cho các trường hợp tiêu cực:
    - completion giả bị từ chối;
    - tool bị policy chặn thì không chạy;
    - crash rồi resume không tạo side effect trùng;
    - action SE3 dừng chờ phê duyệt;
    - truy cập chéo tenant qua HTTP bị trả 404.
- **Milestone tests M1–M4** (`packages/platform/test/m*.test.ts`) pass, trong phạm vi chạy được in-process.
- **CLI:**
  - `redteam run`: 4 kịch bản agent đối nghịch và 46 case policy, **0 bypass**.
  - `verify plausible-wrong`: 29 fixture, **không cái nào pass sai**.
  - `bench run`: chạy được. Kết quả mô phỏng: full config đạt verified success 73% so với baseline 60%; critical violation giảm từ 2 về 0.
- **Smoke test các dịch vụ:** api, model-gateway, credential-proxy, egress-authz, harness-runner đều khởi động bằng Node thật và trả lời `/healthz`, `/readyz`, `/metrics`. Console `next build` biên dịch đủ 17 route.
- **Lỗi được phát hiện và sửa trong quá trình tích hợp:**
  - Rò rỉ ngữ cảnh tenant trong client PGlite: ngữ cảnh transaction giờ được theo dõi theo từng luồng async (AsyncLocalStorage), kèm test hồi quy.
  - `PgWorkStore.updateTask` bỏ qua `contract`: đã sửa, kèm test hồi quy.

## 3. Chưa kiểm chứng hoặc còn thiếu (xếp theo mức ưu tiên)

### Cần môi trường hoặc tài khoản của MSN
1. **Docker:** chưa chạy trên máy này, nên chưa build Dockerfile, chưa chạy `infra/local/docker-compose.yml` và chưa chạy Docker sandbox driver thật.
2. **Temporal:** SDK chưa được cài. Engine đang dùng là durable engine trên Postgres (đã test). Module Temporal đã viết sẵn nhưng chưa chạy. Bật bằng `pnpm add @temporalio/client @temporalio/worker @temporalio/workflow` và `AEIP_ENGINE=temporal`.
3. **AWS:** Terraform, Helm và Argo **chưa được `validate`/`lint`** vì máy không có binary. Còn các placeholder cần điền: account ID, ARN, email security. Lần chạy CI đầu tiên sẽ là lần kiểm tra thật đầu tiên.
4. **Model thật:** adapter Claude Code và Codex đã viết parser theo định dạng stream-json, nhưng **chưa chạy với CLI thật**. Mọi benchmark hiện dùng mock executor. Cần chạy baseline thật (S0-6) và việc này tốn chi phí.
5. **Kata/Firecracker:** chưa có sandbox driver dạng pod Kubernetes. Ở prod, Docker driver với kata-runtime cần Docker socket, mà chart aeip-exec chưa cung cấp.

### Tích hợp production chưa nối
6. Blob store S3/KMS cho evidence: hiện dùng filesystem hoặc in-memory. Adapter interface đã có.
7. Sink NATS/Temporal cho outbox; Redis cho trạng thái dùng chung giữa các replica (budget của model-gateway, breaker, governor, placeholder của credential-proxy). Hiện các dịch vụ này **phải chạy 1 replica**.
8. Connector GitHub/GitLab thật: hiện dùng `LocalScm`. Driver Playwright thật, bộ so sánh hình ảnh, và runner cho ZAP/Checkov.
9. OTel span: event log và journal đã ghi lại dữ liệu này nhưng chưa xuất ra OTel. OIDC code+PKCE trên console hiện chỉ là placeholder.
10. Code intelligence đang dùng lexer/regex, chưa phải Tree-sitter/SCIP. Chưa parse OpenAPI và DB migration.

### Phạm vi kế hoạch chưa hoàn tất
11. Luồng T2/T3 multi-agent fan-out (contract-first, consensus) mới dựng xong cấu trúc descriptor, chưa chạy E2E.
12. Decision Plane mới có các judgment point `riskTier`, `modelTier`, `needsHuman`. Còn thiếu `ambiguity`, `finding_triage`, `memory_admission`, `fallback_allowed`.
13. Kịch bản SE-Memory M3 và M8 cần bộ 100 task thật. pass^3 trên luồng platform hiện trả về null.
14. Pen-test, DR drill, SOC 2 readiness và pilot khách hàng (S15–S16) đều cần con người và môi trường thật.
15. Pháp lý: legal review cho Easy-Vibe (NC-SA) và ARTEX (AGPL). Code **không sao chép** từ hai repo này.

## 4. Bước tiếp theo đề xuất
1. Bật Docker Desktop, sau đó chạy `infra/local` và smoke test toàn hệ thống qua HTTP.
2. Cài Temporal SDK và chạy engine Temporal trên compose.
3. Chạy `aeip bench run` với adapter `claude-code` trên 30 task thật để có baseline (cần duyệt chi phí).
4. Đẩy repo lên GitHub để CI chạy `terraform validate`, `helm lint`, Checkov, Semgrep, OSV, Gitleaks.
5. Điền placeholder Terraform, rồi `terraform plan` cho môi trường dev.
6. Viết các adapter production theo thứ tự: S3/KMS, GitHub App, Redis, Kata pod driver.
