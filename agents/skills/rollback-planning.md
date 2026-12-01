# Rollback planning
<!-- msn:skill version=1.0.0 keywords="rollback, migration, deploy, release" paths="**/migrations/**" -->

Prepare and verify a rollback path before any deployment or migration.

## Guidance
- Document the rollback trigger signals and the exact rollback steps.
- Check data migrations for reversibility; plan forward-fixes where they are not.
- After deploy, watch health signals and roll back on failure with an incident note.
