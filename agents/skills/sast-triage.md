# SAST triage

Run static analysis and triage findings into true positives with fixes and documented false positives.

## Guidance
- Run the configured scanners and cite their output; a scanner that did not run is not_run.
- For each finding confirm reachability and exploitability before rating severity.
- Never suppress a finding without a reason recorded next to it.
