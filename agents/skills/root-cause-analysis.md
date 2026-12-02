# Root-cause analysis
<!-- msn:skill version=1.0.0 keywords="root cause, rca, postmortem, regression, failure, incident" -->

Explain why an incident happened with evidence, separating the trigger, the root cause and the contributing factors.

## Guidance
- State hypotheses explicitly and test each one against logs, metrics, traces and the code/commit history; discard the ones the evidence contradicts.
- Distinguish the trigger (what changed), the root cause (why it could fail) and contributing factors (why it was not caught or contained).
- Link the suspected change: commit, work item, migration or config version, with the evidence that ties it to the first bad signal.
- Propose follow-ups as testable items (a regression test, an alert, a guard, a runbook step), never as vague advice.
- Confidence is part of the answer: say what remains unknown and which signal would confirm it.
