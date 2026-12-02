# Test report

Generated 2026-12-02 16:18:06 SE Asia Standard Time by `tools/test_matrix.py` on the local docker compose stack.
Machine-readable copy: `docs/test-report.json`; raw runner output: `.devstack/test-logs/`.

**Total: 3360 passed, 10 failed, 340 skipped across 12 suites — FAILURES PRESENT.**

| Language | Suite | Result | Passed | Failed | Skipped | Duration (s) | Command |
|---|---|---|---:|---:|---:|---:|---|
| Go | orchestrator unit | pass | 188 | 0 | 0 | 7.1 | `go test -json -count=1 ./...   (in services\control-plane\orchestrator)` |
| Go | orchestrator integration (Temporal) | FAIL | 188 | 7 | 0 | 7.5 | `go test -json -count=1 -tags integration ./...   (in services\control-plane\orchestrator)` |
| Go | harness-runner unit | pass | 292 | 0 | 0 | 43.6 | `go test -json -count=1 ./...   (in services\execution-plane\harness-runner)` |
| Go | harness-runner integration (Postgres+Docker) | pass | 293 | 0 | 10 | 71.6 | `go test -json -count=1 -tags integration ./...   (in services\execution-plane\harness-runner)` |
| Rust | guard (cargo test) | FAIL | 0 | 0 | 0 | 8.8 | `cargo test   (in services\execution-plane\guard)` |
| TypeScript | platform (vitest, unit + *.int) | FAIL | 605 | 1 | 147 | 89.1 | `pnpm --filter @msn/platform test` |
| TypeScript | tool-gateway (vitest, unit + *.int) | pass | 226 | 0 | 12 | 7.7 | `pnpm --filter @msn/tool-gateway test` |
| TypeScript | console (vitest) | pass | 345 | 0 | 0 | 7.9 | `pnpm --filter @msn/console test` |
| Python | ai (offline) | FAIL | 1082 | 2 | 1 | 108.2 | `python -m pytest services/intelligence/ai/tests -q -m not integration -p no:cacheprovider` |
| Python | ai integration | pass | 0 | 0 | 164 | 343.3 | `python -m pytest services/intelligence/ai/tests -q -m integration -p no:cacheprovider` |
| Python | model-gateway (offline) | pass | 141 | 0 | 0 | 32.2 | `python -m pytest services/intelligence/model-gateway -q -m not integration -p no:cacheprovider` |
| Python | model-gateway integration | pass | 0 | 0 | 6 | 41.4 | `python -m pytest services/intelligence/model-gateway -q -m integration -p no:cacheprovider` |

## Failures

- **Go / orchestrator integration (Temporal)** (exit 1): package github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/integration failed, github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/integration TestIntegrationT1HappyPathViaGRPC, github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/integration TestIntegrationT2ApprovalsAndCancel, github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/integration TestIntegrationLeaseRecoverySweep, github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/integration TestIntegrationProjectRequesterViaGRPC, github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/integration TestIntegrationReleaseHappyPathViaGRPC, github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/integration TestIntegrationReleaseDeployFailureAutoRollback, github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/integration TestIntegrationLocalProcessDriverAgainstHTTPServer
- **Rust / guard (cargo test)** (exit 101): see log
- **TypeScript / platform (vitest, unit + *.int)** (exit 1): @msn/platform@0.1.0 test: `vitest run`, test/monitoring.test.ts > MonitoringService > opens a sev1 incident with RCA, rollback suggestion and an automatic bug work item; emits events
- **Python / ai (offline)** (exit 1): services\intelligence\ai\tests\architecture\test_arch_codelinks_service.py::test_real_repo_generation_is_fast, services\intelligence\ai\tests\product\test_agent_runs.py::test_time_budget_aborts_before_the_lm_call

Counting rules: Go = top-level tests from `go test -json` (subtests not counted separately); Rust = sum of `test result:` lines (unit + integration + doc tests); pytest/vitest = the runner's summary line. Skipped includes tests that skip themselves when their infrastructure is unavailable.
