# Product discovery
<!-- msn:skill version=1.0.0 keywords="discovery, jobs to be done, jtbd, mom test, double diamond, prd, dashboard, stakeholder, assumption, mvp, prototype" -->

Understand the problem, the people and the evidence before anything becomes a requirement.

## Guidance
- Diverge before converging (Double Diamond): first map the problem space (who, what breaks today, how it is done now, which data, which decisions), then narrow to one problem worth solving. Do not draft acceptance criteria while still in the discover phase.
- Write each user goal as a job: "When <situation>, <actor> wants to <motivation>, so they can <outcome>". A feature request without an outcome is a solution looking for a problem.
- Name every stakeholder with a role: user, operator, approver, buyer or affected party. Requirements differ per role.
- Mom Test: an assumption counts as validated only by observed past behaviour or measured data ("last month 412 deliveries were late"). Opinions ("users would love…") and predictions ("this will double sign-ups") are not evidence. Each one gets a probe about the last real occurrence, never "would you use it?".
- For data products (dashboards, reports, monitoring), always ask where the data comes from (system, owner, freshness, access) and which decisions it will support. These decide what to show and how fresh it must be.
- Success metrics are measurable: baseline, target, time frame and how they are observed.
- Scope with MoSCoW: must / should / could / won't. Won't-have items become non-goals.
- When the user experience is the main uncertainty, propose a throwaway prototype (screens or a clickable mock) to validate the workflow before engineering tasks are planned.
- The platform computes discovery readiness per risk tier (`POST /v1/product:discover`). Missing topics and unvalidated assumptions become open questions on the spec, and from T3 they block G1 until answered with evidence or with an explicit risk acceptance.
