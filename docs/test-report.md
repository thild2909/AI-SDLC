# Test report

Generated 2026-12-01 15:52:58 SE Asia Standard Time by `tools/test_matrix.py` on the local docker compose stack.
Machine-readable copy: `docs/test-report.json`; raw runner output: `.devstack/test-logs/`.

**Total: 1191 passed, 0 failed, 2 skipped across 12 suites — ALL GREEN.**

| Language | Suite | Result | Passed | Failed | Skipped | Duration (s) | Command |
|---|---|---|---:|---:|---:|---:|---|
| Go | orchestrator unit | pass | 40 | 0 | 0 | 9.0 | `go.EXE test -json -count=1 ./...   (in services\orchestrator)` |
| Go | orchestrator integration (Temporal) | pass | 43 | 0 | 0 | 43.1 | `go.EXE test -json -count=1 -tags integration ./...   (in services\orchestrator)` |
| Go | harness-runner unit | pass | 106 | 0 | 0 | 11.7 | `go.EXE test -json -count=1 ./...   (in services\harness-runner)` |
| Go | harness-runner integration (Postgres+Docker) | pass | 112 | 0 | 0 | 7.7 | `go.EXE test -json -count=1 -tags integration ./...   (in services\harness-runner)` |
| Rust | guard (cargo test) | pass | 100 | 0 | 1 | 28.2 | `cargo.EXE test   (in services\guard)` |
| TypeScript | platform (vitest, unit + *.int) | pass | 94 | 0 | 0 | 25.4 | `pnpm.CMD --filter @msn/platform test` |
| TypeScript | tool-gateway (vitest, unit + *.int) | pass | 125 | 0 | 0 | 6.2 | `pnpm.CMD --filter @msn/tool-gateway test` |
| Python | ai (offline) | pass | 401 | 0 | 1 | 38.1 | `python.exe -m pytest services/intelligence/ai/tests -q -m not integration -p no:cacheprovider` |
| Python | ai integration | pass | 94 | 0 | 0 | 43.1 | `python.exe -m pytest services/intelligence/ai/tests -q -m integration -p no:cacheprovider` |
| Python | model-gateway (offline) | pass | 69 | 0 | 0 | 25.0 | `python.exe -m pytest services/intelligence/model-gateway -q -m not integration -p no:cacheprovider` |
| Python | model-gateway integration | pass | 1 | 0 | 0 | 7.1 | `python.exe -m pytest services/intelligence/model-gateway -q -m integration -p no:cacheprovider` |
| Python | E2E (tests/e2e, live dev stack) | pass | 6 | 0 | 0 | 379.6 | `python -m pytest tests/e2e -m e2e -v -p no:cacheprovider` |

Counting rules: Go = top-level tests from `go test -json` (subtests not counted separately); Rust = sum of `test result:` lines (unit + integration + doc tests); pytest/vitest = the runner's summary line. Skipped includes tests that skip themselves when their infrastructure is unavailable.
