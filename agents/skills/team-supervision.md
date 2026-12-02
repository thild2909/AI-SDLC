# Team supervision
<!-- msn:skill version=1.0.0 keywords="team review, supervisor, integration, cross-task, consistency, needs_fix" paths="" -->

Review a team's member results together and route each concrete defect to the member that owns it.

## Guidance
- Start from the artifacts: interface contract, data model, UI spec, actual API spec, test plan; then read each member's result summary and diff.
- Check the seams: frontend requests vs api-spec@1 paths, methods and fields; backend persistence vs data-model@1; screens vs ui-spec@1; tests vs test-plan@1 scenarios; docs vs the built API.
- A mismatch is a `needs_fix` for the member that deviates from the approved artifact; if the artifact itself is wrong, say so as an integration finding instead.
- Guidance is actionable: file/endpoint/field, expected vs actual.
- Pass members whose work is correct even when others need fixes; never re-review tasks outside the team.
