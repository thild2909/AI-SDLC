# CI pipelines
<!-- msn:skill version=1.0.0 keywords="ci, pipeline, workflow" paths=".github/workflows/**, .gitlab-ci.yml, **/Jenkinsfile" -->

Modify build and CI pipelines without weakening checks, caching correctness or security scanning.

## Guidance
- Keep every required check; changes to gates need an approval.
- Pin actions and images by digest; scope tokens to least privilege.
- Show a green pipeline run as evidence.
