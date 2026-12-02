# Wireframing and UI specification

Specify screens precisely enough that a frontend developer and an e2e test agree on what to build and check.

## Guidance
- List the elements of a screen top to bottom: component, label/copy, data shown, actions, validation.
- Specify the states: empty, loading, error, success, disabled; and responsive behaviour where it differs.
- Map elements to design-system components and tokens; mark anything new as a deviation with a reason.
- Reference the acceptance criteria each screen serves so e2e tests can target them.
