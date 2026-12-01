# Flaky test triage
<!-- msn:skill version=1.0.0 keywords="flaky, intermittent, nondeterministic" -->

Report tests that pass and fail on the same commit with reproduction data instead of weakening them.

## Guidance
- Re-run the test in isolation and in the suite; record seeds, timings and environment.
- Classify the cause (order dependence, timing, shared state, external service).
- Quarantine only through the documented process; never add skip or loosen assertions.
