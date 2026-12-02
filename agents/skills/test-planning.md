# Test planning
<!-- msn:skill version=1.0.0 keywords="test plan, scenario, negative, edge case, e2e, performance, test data, environment" paths="tests/**, **/*.test.*, **/*_test.*" -->

Plan tests per acceptance criterion before automating them, so coverage is deliberate rather than incidental.

## Guidance
- Per acceptance criterion: one positive scenario, negative/edge scenarios for each way it can fail (invalid input, missing auth, limits, concurrency, duplicates).
- UI flows: end-to-end scenarios over the user flow of the UI spec; API: scenarios per endpoint of the actual api-spec@1.
- NFRs with numbers become performance scenarios with the target and the load profile.
- Test data is synthetic, minimal and reproducible; name the environment (local, ephemeral, staging) each scenario needs.
- Mark out-of-scope cases explicitly with the reason.
