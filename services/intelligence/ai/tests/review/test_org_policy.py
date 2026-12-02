"""Organization policy (license / tech stack) and ADR conformance in the Code Review Agent: ADR → derived constraints,
license + stack findings in the `sca` check, the `architecture_rules` check (dependencies, imports, config), path globs,
competing dependencies, and the pipeline wiring behind the optional policy source."""
from __future__ import annotations

from typing import Any

from msn_ai.core.llm import FakeLLM
from msn_ai.knowledge.kb.policy_models import (
    ArchitectureConstraintContent,
    ForbiddenPackage,
    LicensePolicyContent,
    TechStackContent,
    TechStackEntry,
)
from msn_ai.review import (
    CodeReviewAgent,
    InMemoryPolicySource,
    LocalGuard,
    ReviewInput,
    check_adr_conformance,
    check_org_policy,
    collect_dependencies,
    derive_adr_constraints,
    extract_imports,
    parse_unified_diff,
)
from msn_ai.review.adr_conformance import path_applies
from msn_ai.review.org_policy import PolicyItem, effective_license_policy, effective_tech_stack, tech_name
from msn_ai.review.sca import license_alternatives

T, P = "t-pol", "p-pol"
ADR_002 = {"adr_id": "adr_2", "number": 2, "title": "Primary datastore", "status": "accepted",
           "options": [{"title": "PostgreSQL", "pros": ["relational"], "cons": []}, {"title": "MongoDB (document store)", "pros": [], "cons": ["no joins"]}],
           "decision": "We use PostgreSQL 16 as the primary datastore."}


def diff_of(path: str, added: list[str], *, new: bool = True) -> str:
    head = f"diff --git a/{path} b/{path}\n" + ("new file mode 100644\n--- /dev/null\n" if new else f"--- a/{path}\n") + f"+++ b/{path}\n"
    return head + f"@@ -0,0 +1,{len(added)} @@\n" + "".join(f"+{a}\n" for a in added)


MONGOOSE_DIFF = (diff_of("package.json", ["{", '  "dependencies": {', '    "mongoose": "^8.1.0"', "  }", "}"])
                 + diff_of("src/db.ts", ["import mongoose from 'mongoose';", "export const connect = () => mongoose.connect(url);"]))


def lock(name: str, version: str, license: str | None) -> list[str]:
    return [f'    "node_modules/{name}": {{', f'      "version": "{version}",', f'      "resolved": "https://registry.npmjs.org/{name}/-/{name}-{version}.tgz",',
            *([f'      "license": "{license}"'] if license is not None else []), "    },"]


class Guard(LocalGuard):
    pass


def agent(source: Any) -> CodeReviewAgent:
    return CodeReviewAgent(FakeLLM(default={"findings": []}), Guard(), advisories=lambda: (), nonce=lambda: "n", policy_source=source)


def review(source: Any, diff: str, project: str = P) -> Any:
    return agent(source).review(ReviewInput(tenant_id=T, project_id=project, change_set_id="cs", unified_diff=diff, skip_llm=True))


def check(report: Any, method: str) -> Any:
    return next(c for c in report.checks if c.method == method)


def item(content: Any, ref: str = "ki:x@v1") -> PolicyItem[Any]:
    return PolicyItem(ref=ref, title="t", scope="project", content=content)


# ================================================================== ADR derivation
def test_tech_name_is_conservative() -> None:
    assert tech_name("MongoDB (document store)") == "mongodb"
    assert tech_name("Use Kafka") == "kafka"
    assert tech_name("Aurora PostgreSQL") == "aurora postgresql"
    for t in ("Do nothing", "Build in-house", "Microservices architecture", "A very long option title that explains an approach at length"):
        assert tech_name(t) is None, t


def test_accepted_adr_forbids_rejected_options_and_requires_chosen() -> None:
    [c] = derive_adr_constraints([ADR_002])
    assert c.ref == "adr:adr_2" and c.scope == "adr"
    assert c.content.adr_id == "ADR-002" and c.content.kind == "technology" and c.content.severity == "warning"
    assert c.content.forbid == ["mongodb"] and c.content.require == ["postgresql"]


def test_superseded_proposed_and_ambiguous_adrs_contribute_nothing() -> None:
    assert derive_adr_constraints([{**ADR_002, "status": "superseded"}, {**ADR_002, "status": "proposed"}]) == []
    assert derive_adr_constraints([{**ADR_002, "decision": "We keep both PostgreSQL and MongoDB for now."}]) == []
    assert derive_adr_constraints([{**ADR_002, "decision": "Postponed."}]) == []
    assert derive_adr_constraints([{**ADR_002, "options": [{"title": "Build in-house"}, {"title": "MongoDB"}], "decision": "Build in-house."}]) == []


# ================================================================== ADR conformance
def test_rejected_mongodb_flags_mongoose_dependency_and_import_with_citations() -> None:
    src = InMemoryPolicySource()
    src.add_adr(T, P, ADR_002)
    rep = review(src, MONGOOSE_DIFF)
    c = check(rep, "architecture_rules")
    assert c.result == "passed"  # derived constraints only warn
    by_file = {(f.file, f.line): f for f in c.findings}
    assert set(by_file) == {("package.json", 3), ("src/db.ts", 1)}
    for f in c.findings:
        assert f.severity == "medium" and f.category == "correctness" and f.rule_id.startswith("adr_conformance.")
        assert "ADR-002" in f.title and "adr:adr_2" in f.title
    assert by_file[("package.json", 3)].rule_id == "adr_conformance.forbidden_dependency"
    assert by_file[("src/db.ts", 1)].rule_id == "adr_conformance.forbidden_import"
    assert "org_policy" in rep.analyzers and "adr_conformance" in rep.analyzers


def test_explicit_blocking_constraint_fails_the_check() -> None:
    src = InMemoryPolicySource()
    src.add(T, "architecture_constraint", ArchitectureConstraintContent(adr_id="ADR-002", statement="No MongoDB.", forbid=["MongoDB"]),
            project_id=P, ref="ki:ac1@v2")
    c = check(review(src, MONGOOSE_DIFF), "architecture_rules")
    assert c.result == "failed"
    assert {f.severity for f in c.findings} == {"high"} and all("ki:ac1@v2" in f.title for f in c.findings)


def test_tech_stack_packages_expand_forbidden_technology() -> None:
    stack = TechStackContent(entries=[TechStackEntry(name="DocStore", category="database", status="approved", ecosystem="npm", packages=["docstore-client"])])
    files = parse_unified_diff(diff_of("package.json", ['    "docstore-client": "1.2.0"']))
    cons = [item(ArchitectureConstraintContent(statement="no DocStore", forbid=["docstore"]))]
    assert check_adr_conformance(files, collect_dependencies(files), cons) == []
    [f] = check_adr_conformance(files, collect_dependencies(files), cons, stack)
    assert f.file == "package.json" and f.severity == "high"


def test_python_go_imports_and_config_are_checked() -> None:
    diff = (diff_of("app/store.py", ["from pymongo import MongoClient", "import os, motor.motor_asyncio as m"])
            + diff_of("svc/main.go", ["import (", '\t"fmt"', '\tmongo "go.mongodb.org/mongo-driver/mongo"', ")"])
            + diff_of("deploy/docker-compose.yml", ["services:", "  db:", "    image: docker.io/library/mongo:7.0", "    environment:"])
            + diff_of("app/settings.ts", ["const url = process.env.DB ?? 'mongodb+srv://cluster0.example.net/app';"])
            + diff_of(".env.example", ["DATASTORE=mongodb"])
            + diff_of("README.md", ["We moved off mongodb://legacy."]))
    files = parse_unified_diff(diff)
    imps = {(i.file, i.module) for i in extract_imports(files)}
    assert {("app/store.py", "pymongo"), ("app/store.py", "os"), ("app/store.py", "motor.motor_asyncio"), ("svc/main.go", "fmt"),
            ("svc/main.go", "go.mongodb.org/mongo-driver/mongo")} <= imps
    cons = [item(ArchitectureConstraintContent(statement="no MongoDB", forbid=["mongodb"]))]
    hits = {(f.file, f.line) for f in check_adr_conformance(files, [], cons)}
    assert hits == {("app/store.py", 1), ("app/store.py", 2), ("svc/main.go", 3), ("deploy/docker-compose.yml", 3), ("app/settings.ts", 1), (".env.example", 1)}


def test_applies_to_paths_globs() -> None:
    assert path_applies("services/api/src/db.ts", ["services/api/**"]) and not path_applies("apps/web/db.ts", ["services/api/**"])
    assert path_applies("a/b/c.py", ["*.py"]) and path_applies("x.ts", []) and path_applies(".github/workflows/ci.yml", [".github/**"])
    diff = diff_of("services/api/src/db.ts", ["import mongoose from 'mongoose';"]) + diff_of("apps/web/db.ts", ["import mongoose from 'mongoose';"])
    files = parse_unified_diff(diff)
    cons = [item(ArchitectureConstraintContent(statement="api: no MongoDB", forbid=["mongodb"], applies_to_paths=["services/api/**"]))]
    assert [f.file for f in check_adr_conformance(files, [], cons)] == ["services/api/src/db.ts"]


def test_required_dependency_warns_on_competing_choice() -> None:
    stack = TechStackContent(entries=[TechStackEntry(name="PostgreSQL", category="database", status="approved", packages=["pg"]),
                                      TechStackEntry(name="MySQL", category="database", status="approved", packages=["mysql2"]),
                                      TechStackEntry(name="Express", category="framework", status="approved", packages=["express"])])
    cons = [item(ArchitectureConstraintContent(kind="dependency", statement="Use PostgreSQL", require=["PostgreSQL"]), "adr:a7")]
    files = parse_unified_diff(diff_of("package.json", ['    "mysql2": "3.9.0",', '    "express": "4.19.0"']))
    [f] = check_adr_conformance(files, collect_dependencies(files), cons, stack)
    assert f.rule_id == "adr_conformance.competing_dependency" and f.severity == "medium" and "mysql2" in f.title
    files = parse_unified_diff(diff_of("package.json", ['    "mysql2": "3.9.0",', '    "pg": "8.11.0"']))
    assert check_adr_conformance(files, collect_dependencies(files), cons, stack) == []


# ================================================================== org policy: licenses + stack
def test_npm_lock_licenses_are_collected() -> None:
    files = parse_unified_diff(diff_of("package-lock.json", ['  "packages": {', *lock("gplpkg", "1.0.0", "GPL-3.0"), *lock("nolic", "2.0.0", None)]))
    deps = {d.name: d for d in collect_dependencies(files)}
    assert deps["gplpkg"].license == "GPL-3.0" and deps["nolic"].license == "unknown" and not deps["gplpkg"].direct


def test_license_expressions() -> None:
    assert license_alternatives("(MIT OR GPL-3.0-only)") == [["mit"], ["gpl-3.0"]]
    assert license_alternatives("GPL-2.0+ AND BSD-3-Clause") == [["gpl-2.0", "bsd-3-clause"]]


def test_forbidden_license_blocks_review_required_and_unknown_warn() -> None:
    src = InMemoryPolicySource()
    src.add(T, "license_policy", LicensePolicyContent(allowed=["MIT", "Apache-2.0"], forbidden=["GPL-3.0"], review_required=["LGPL-2.1"]), ref="ki:lic@v3")
    diff = diff_of("package-lock.json", ['  "packages": {', *lock("gplpkg", "1.0.0", "GPL-3.0-or-later"), *lock("dual", "1.0.0", "(MIT OR GPL-3.0)"),
                                         *lock("lgpl", "1.0.0", "LGPL-2.1"), *lock("isc", "1.0.0", "ISC"), *lock("nolic", "1.0.0", None),
                                         *lock("ok", "1.0.0", "MIT")])
    c = check(review(src, diff), "sca")
    got = {(f.rule_id, f.title.split("@")[0].split(" ")[0].rstrip(":")): f.severity for f in c.findings}
    assert got == {("org_policy.license.forbidden", "gplpkg"): "high", ("org_policy.license.review_required", "lgpl"): "medium",
                   ("org_policy.license.not_allowed", "isc"): "medium", ("org_policy.license.unknown", "nolic"): "medium"}
    assert c.result == "failed" and "ki:lic@v3" in next(f for f in c.findings if f.rule_id == "org_policy.license.forbidden").rationale
    assert "org policy" in c.summary and "msn-org-policy" in c.rule_set_version


def test_tech_stack_hold_forbidden_strict_and_forbidden_packages() -> None:
    stack = TechStackContent(strict=True, entries=[
        TechStackEntry(name="Moment", category="library", status="hold", ecosystem="npm", packages=["moment"], reason="use date-fns"),
        TechStackEntry(name="Request", category="library", status="forbidden", packages=["request"]),
        TechStackEntry(name="date-fns", category="library", status="approved", ecosystem="npm"),
        TechStackEntry(name="Requests", category="library", status="forbidden", ecosystem="pypi", packages=["requests"])])
    lic = LicensePolicyContent(forbidden_packages=[ForbiddenPackage(name="Left-Pad", ecosystem="npm", reason="incident")])
    files = parse_unified_diff(diff_of("package.json", ['    "Moment": "2.30.0",', '    "request": "2.88.0",', '    "date-fns": "3.0.0",',
                                                        '    "left-pad": "1.3.0",', '    "requests": "1.0.0"'])
                               + diff_of("package-lock.json", ['  "packages": {', *lock("transitive-x", "1.0.0", "MIT")]))
    got = {(f.rule_id, f.file, f.line): f.severity for f in check_org_policy(collect_dependencies(files), lic, stack)}
    assert got == {("org_policy.stack.hold", "package.json", 1): "medium", ("org_policy.stack.forbidden", "package.json", 2): "high",
                   ("org_policy.package.forbidden", "package.json", 4): "high", ("org_policy.stack.unlisted", "package.json", 4): "medium",
                   ("org_policy.stack.unlisted", "package.json", 5): "medium"}  # pypi `Requests` entry ≠ npm `requests`; lockfile-only dep not "unlisted"


def test_project_overrides_merge_with_organization_policy() -> None:
    src = InMemoryPolicySource()
    src.add(T, "tech_stack", TechStackContent(entries=[TechStackEntry(name="Moment", category="library", status="approved", packages=["moment"])]))
    src.add(T, "tech_stack", TechStackContent(entries=[TechStackEntry(name="moment", category="library", status="hold", packages=["moment"])]), project_id=P)
    src.add(T, "license_policy", LicensePolicyContent(forbidden=["GPL-3.0"]))
    src.add(T, "license_policy", LicensePolicyContent(forbidden=["AGPL-3.0"]), project_id="other-project")
    src.add("other-tenant", "license_policy", LicensePolicyContent(forbidden=["MIT"]))
    stack = effective_tech_stack(src.tech_stacks(T, P))
    assert stack is not None and [e.status for e in stack.entries] == ["hold"]
    lic = effective_license_policy(src.license_policies(T, P))
    assert lic is not None and lic.forbidden == ["GPL-3.0"]
    assert effective_tech_stack(src.tech_stacks(T, "")) is not None and len(src.tech_stacks(T, "")) == 1


# ================================================================== wiring
def test_without_policy_source_nothing_changes() -> None:
    rep = review(None, MONGOOSE_DIFF)
    assert "architecture_rules" not in {c.method for c in rep.checks} and "org_policy" not in rep.analyzers
    assert not any(f.rule_id.startswith(("org_policy", "adr_conformance")) for c in rep.checks for f in c.findings)


def test_policy_source_failure_is_reported_not_passed() -> None:
    class Down:
        def tech_stacks(self, *a: Any) -> Any:
            raise ConnectionError("db down")

        license_policies = architecture_constraints = tech_stacks

    rep = review(Down(), MONGOOSE_DIFF)
    assert check(rep, "architecture_rules").result == "not_run"
    sca = check(rep, "sca")
    assert sca.result == "passed" and any("organization policy unavailable" in x for x in sca.limitations)


def test_no_project_means_no_constraints() -> None:
    src = InMemoryPolicySource()
    src.add_adr(T, P, ADR_002)
    c = check(review(src, MONGOOSE_DIFF, project=""), "architecture_rules")
    assert c.result == "passed" and c.findings == () and c.summary.startswith("0 architecture constraint(s)")
