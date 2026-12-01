# Terraform
<!-- msn:skill version=1.0.0 keywords="terraform, infrastructure, iac" paths="**/*.tf, **/*.tfvars, **/terragrunt.hcl" -->

Change infrastructure-as-code safely and produce a reviewed plan, never an apply.

## Guidance
- Run fmt, validate and plan; attach the plan output as evidence.
- Pin provider and module versions; avoid destructive changes without a migration note.
- Document blast radius and rollback for each changed resource.
