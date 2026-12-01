# Test report

Generated 2026-12-01 17:00:15 SE Asia Standard Time by `tools/test_matrix.py` on the local docker compose stack.
Machine-readable copy: `docs/test-report.json`; raw runner output: `.devstack/test-logs/`.

**Total: 1294 passed, 0 failed, 2 skipped across 13 suites — ALL GREEN.**

| Language | Suite | Result | Passed | Failed | Skipped | Duration (s) | Command |
|---|---|---|---:|---:|---:|---:|---|
| Go | orchestrator unit | pass | 40 | 0 | 0 | 9.3 | `go test -json -count=1 ./...   (in services\control-plane\orchestrator)` |
| Go | orchestrator integration (Temporal) | pass | 43 | 0 | 0 | 31.7 | `go test -json -count=1 -tags integration ./...   (in services\control-plane\orchestrator)` |
| Go | harness-runner unit | pass | 106 | 0 | 0 | 7.6 | `go test -json -count=1 ./...   (in services\execution-plane\harness-runner)` |
| Go | harness-runner integration (Postgres+Docker) | pass | 112 | 0 | 0 | 8.6 | `go test -json -count=1 -tags integration ./...   (in services\execution-plane\harness-runner)` |
| Rust | guard (cargo test) | pass | 100 | 0 | 1 | 25.0 | `cargo test   (in services\execution-plane\guard)` |
| TypeScript | platform (vitest, unit + *.int) | pass | 94 | 0 | 0 | 20.3 | `pnpm --filter @msn/platform test` |
| TypeScript | tool-gateway (vitest, unit + *.int) | pass | 125 | 0 | 0 | 7.9 | `pnpm --filter @msn/tool-gateway test` |
| TypeScript | console (vitest) | pass | 72 | 0 | 0 | 3.0 | `pnpm --filter @msn/console test` |
| Python | ai (offline) | pass | 431 | 0 | 1 | 40.1 | `python -m pytest services/intelligence/ai/tests -q -m not integration -p no:cacheprovider` |
| Python | ai integration | pass | 95 | 0 | 0 | 46.1 | `python -m pytest services/intelligence/ai/tests -q -m integration -p no:cacheprovider` |
| Python | model-gateway (offline) | pass | 69 | 0 | 0 | 27.6 | `python -m pytest services/intelligence/model-gateway -q -m not integration -p no:cacheprovider` |
| Python | model-gateway integration | pass | 1 | 0 | 0 | 9.4 | `python -m pytest services/intelligence/model-gateway -q -m integration -p no:cacheprovider` |
| Python | E2E (tests/e2e, live dev stack) | pass | 6 | 0 | 0 | 406.1 | `python -m pytest tests/e2e -m e2e -v -p no:cacheprovider` |

Counting rules: Go = top-level tests from `go test -json` (subtests not counted separately); Rust = sum of `test result:` lines (unit + integration + doc tests); pytest/vitest = the runner's summary line. Skipped includes tests that skip themselves when their infrastructure is unavailable.
