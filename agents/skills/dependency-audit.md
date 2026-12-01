# Dependency audit
<!-- msn:skill version=1.0.0 keywords="dependency, upgrade, package" paths="**/package.json, **/pnpm-lock.yaml, **/pyproject.toml, **/uv.lock, **/go.mod" -->

Check new and changed dependencies for known vulnerabilities, licences and supply-chain risk.

## Guidance
- Query OSV/advisories for every changed package version in the lockfile.
- Flag unpinned, abandoned or typo-squatting packages.
- Check licence compatibility with the project policy.
