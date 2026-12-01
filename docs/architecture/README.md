# MSN Autonomous AI SDLC (AEIP): Bộ tài liệu kiến trúc & kế hoạch build v2.1

**MSN Autonomous Engineering Intelligence Platform (AEIP)** là nền tảng vận hành bên dưới MSN AI SDLC. Nền tảng này tiếp nhận yêu cầu, lập kế hoạch, thực thi, kiểm chứng bằng evidence, phục hồi, ghi nhớ, học hỏi và quản trị toàn bộ quá trình phát triển phần mềm.

👉 **Bắt đầu từ [`00-master-blueprint.md`](00-master-blueprint.md).**

| # | Tài liệu | Nội dung | Đối tượng |
|---|---|---|---|
| 00 | [`00-master-blueprint.md`](00-master-blueprint.md) | Tầm nhìn, 3 năng lực lõi, kiến trúc 7 lớp ↔ 13 subsystem, invariants, quyết định, bản đồ tài liệu | Tất cả |
| 01 | [`01-repo-analysis.md`](01-repo-analysis.md) | Phân tích source 8 repo: cơ chế, điểm mạnh, adopt/adapt/avoid, license đã xác minh | Architect |
| 02 | [`02-architecture-review.md`](02-architecture-review.md) | Review v1: mâu thuẫn, ~45 gap (P0/P1/P2), 15 gap hạ tầng | Architect, CTO |
| 03 | [`03-target-architecture.md`](03-target-architecture.md) | Kiến trúc đích: subsystem, từ vựng chung (risk/autonomy/SE/proof/trust), contract, state model, luồng E2E | Toàn đội kỹ thuật |
| 04 | [`04-infrastructure.md`](04-infrastructure.md) | ADR hạ tầng, topology, multi-tenancy, sandbox microVM, brokers, model gateway, bảo mật, DR | SRE, Security |
| 05 | [`05-implementation-plan.md`](05-implementation-plan.md) | Roadmap theo phase (lịch chi tiết đã chuyển sang `09`) | PM, Leadership |
| 06 | [`06-harness-reference-architecture.md`](06-harness-reference-architecture.md) | **Harness production:** 11 trách nhiệm, execution loop, Failure Attribution, Entropy Auditor, Intervention Logger, H0–H3, Harness API | Runtime, Quality |
| 07 | [`07-memory-engineering-architecture.md`](07-memory-engineering-architecture.md) | **Memory Engineering:** 5 form × 16 domain, 6 store, lifecycle 7 bước, Memory API, retrieval, consolidation, forgetting, evaluation, SE-Memory benchmark | Knowledge, Platform |
| 08 | [`08-data-model-and-contracts.md`](08-data-model-and-contracts.md) | DDL PostgreSQL (RLS), REST API, gRPC/internal contracts, event catalog | Mọi kỹ sư |
| 09 | [`09-build-plan.md`](09-build-plan.md) | **Kế hoạch build:** 17 sprint/34 tuần, 8 milestone, cấu trúc monorepo, chuẩn kỹ thuật, test, CI/CD, DoD, đội ngũ, KPI | PM, Tech lead |
| 11 | [`11-repo-strengths-verification.md`](11-repo-strengths-verification.md) | Đối chiếu điểm mạnh 8 repo với code v3: đã có / bổ sung (discovery, two-graph anchoring, instinct→skill qua Loop C, research assessment) / gap register P0–P2 | Architect, Tech lead |

## Tóm tắt điều hành
1. **Chiến lược:** giá trị của MSN là *Persistent Project Intelligence* có evidence. Harness Engineering và Memory Engineering là hai lõi sản phẩm. Model được dùng qua lớp trung lập vendor.
2. **Kiến trúc:** 7 lớp trình bày, ánh xạ sang 13 subsystem build cùng 2 lớp xuyên suốt. Policy, sandbox và evidence được enforce bằng code. Có 10 invariant bắt buộc, mỗi invariant đều có test.
3. **Harness:** vòng lặp *Observe → Reason → Act → Verify → Attribute → Recover*. Ba thành phần mới so với bản trước:
   - **Failure Attribution:** không retry khi chưa phân loại lỗi.
   - **Entropy Auditor:** chặn test bị làm yếu, config bị sửa, residue; đo technical debt.
   - **Intervention Logger:** đo mức tự chủ thực tế.
4. **Memory:** subsystem cấp kiến trúc, độc lập với Harness. Phân loại theo taxonomy 2 trục (5 form × 16 domain). Memory là gợi ý, không phải chân lý, nên luôn được đối chiếu với nguồn chính thức. Có shadow mode, abstention, cơ chế forget có kiểm chứng, và benchmark SE-Memory gồm 12 kịch bản.
5. **Hạ tầng:** modular monolith TypeScript; Temporal; PostgreSQL (RLS, pgvector, KG); S3 CAS; execution plane chạy microVM ở account riêng; credential/egress proxy; Model Gateway có policy theo tenant.
6. **Pháp lý:** Easy-Vibe dùng CC BY-NC-SA và ARTEX dùng AGPL. Chỉ học pattern và re-implement theo quy trình clean-room.
7. **Lộ trình:** 34 tuần, đi từ H0 đến H3, qua pilot nội bộ (S7) và pilot khách hàng (S11), đến GA ở S16.

## Phương pháp & giới hạn
- 8 repo được shallow-clone ngày 01/12/2026 và đọc tĩnh, không chạy code. Commit SHA ghi ở `01` §0.
- Các paper và bài viết 2026 về Harness và Memory (`06` §12, `07` §15) được trích theo tài liệu thiết kế nội bộ và **chưa được xác minh trực tiếp**. Việc đọc và xác minh nằm trong S0–S2 trước khi chốt ADR-012 và ADR-013.
- Đây là kiến trúc tham chiếu và kế hoạch, không phải security audit. Ước lượng thời gian giả định đội 8–10 người (`09` §0).
