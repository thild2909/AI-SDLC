"""`iac_scan` analyzer (msn_ai.review.iac): built-in IaC rules over Terraform, Kubernetes/Helm, Dockerfiles, compose,
GitHub Actions and CloudFormation; optional external scanners (faked — never executed in tests); scheduling in the
Code Review Agent (IaC touched or T3+) and not_run when it cannot run. Fixtures: tests/review/fixtures/iac/*.fixture
(named `.fixture` so no tool mistakes them for real infrastructure)."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from msn_ai.core.llm import FakeLLM
from msn_ai.review import CodeReviewAgent, LocalGuard, ReviewInput, parse_unified_diff
from msn_ai.review.iac import (
    ExternalScanners,
    iac_goal_note,
    iac_kind,
    is_iac_path,
    parse_checkov,
    parse_tfsec,
    parse_trivy,
    run_iac_scan,
)
from msn_ai.review.types import SecurityCheck

FIX = Path(__file__).parent / "fixtures" / "iac"


def fixture(name: str) -> list[str]:
    return (FIX / f"{name}.fixture").read_text(encoding="utf-8").splitlines()


def diff_of(path: str, added: list[str], *, new: bool = True, start: int = 1) -> str:
    head = f"diff --git a/{path} b/{path}\n" + ("new file mode 100644\n--- /dev/null\n" if new else f"--- a/{path}\n") + f"+++ b/{path}\n"
    return head + f"@@ -{0 if new else start},0 +{start},{len(added)} @@\n" + "".join(f"+{a}\n" for a in added)


def scan(path: str, fixture_name: str, **kw: object) -> SecurityCheck:
    files = parse_unified_diff(diff_of(path, fixture(fixture_name)))
    c = run_iac_scan(files, **kw)  # type: ignore[arg-type]
    assert c is not None
    return c


def rules(c: SecurityCheck) -> set[str]:
    return {f.rule_id for f in c.findings}


def line_of(c: SecurityCheck, rule: str) -> list[int]:
    return sorted(f.line for f in c.findings if f.rule_id == rule)


# ---------------------------------------------------------------- classification
@pytest.mark.parametrize(("path", "content", "kind"), [
    ("infra/main.tf", [], "terraform"),
    ("infra/prod.tfvars", [], "terraform"),
    ("deploy/k8s/api.yaml", ["apiVersion: v1", "kind: Service"], "kubernetes"),
    ("charts/api/templates/deployment.yaml", ["{{- if .Values.enabled }}"], "kubernetes"),
    ("Dockerfile", [], "dockerfile"),
    ("services/api/Dockerfile.prod", [], "dockerfile"),
    ("docker-compose.override.yml", [], "compose"),
    (".github/workflows/ci.yml", [], "github_actions"),
    ("cfn/stack.json", ['{"AWSTemplateFormatVersion": "2010-09-09", "Resources": {}}'], "cloudformation"),
    ("src/config.yaml", ["name: x"], None),
    ("package.json", ['{"name": "x"}'], None),
    ("src/app.ts", [], None),
])
def test_iac_kind(path: str, content: list[str], kind: str | None) -> None:
    assert iac_kind(path, content) == kind


def test_is_iac_path_for_ownership_globs() -> None:
    assert all(is_iac_path(p) for p in ["infra/**", "deploy/k8s/*.yaml", "terraform/modules/**", "**/*.tf", "Dockerfile", ".github/workflows/**", "charts/api/**"])
    assert not any(is_iac_path(p) for p in ["src/auth/**", "tests/e2e/**", "docs/contracts/**"])
    assert "iac_scan" in iac_goal_note(["infra/**"]) and iac_goal_note(["src/**"]) == ""


# ---------------------------------------------------------------- terraform
def test_terraform_insecure_fixture() -> None:
    c = scan("infra/insecure.tf", "insecure.tf")
    assert c.method == "iac_scan" and c.result == "failed" and c.examined == 1 and c.total == 1
    r = rules(c)
    assert {"iac.s3_public_acl", "iac.s3_public_access_block_off", "iac.open_ingress_sensitive_port", "iac.secret_literal", "iac.rds_public",
            "iac.unencrypted_storage", "iac.iam_wildcard_action"} <= r
    assert line_of(c, "iac.s3_public_acl") == [3]
    assert line_of(c, "iac.open_ingress_sensitive_port") == [18], "only the 5432 ingress; 443 and the egress are fine"
    assert line_of(c, "iac.iam_wildcard_action") == [57, 65], "Action = \"*\" and actions = [\"*:*\"]"
    # whole-file rule: the aws_db_instance has no storage_encrypted = true; the EBS volume says encrypted = false
    assert line_of(c, "iac.unencrypted_storage") == [38, 46, 49], "db instance (whole file), EBS volume block + its `encrypted = false`"
    assert all(f.source == "security" and f.category == "security" for f in c.findings)
    assert c.rule_set_version.startswith("msn-iac@")


def test_terraform_secure_fixture_passes() -> None:
    c = scan("infra/secure.tf", "secure.tf")
    assert c.result == "passed", [(f.rule_id, f.line) for f in c.findings]
    assert not [f for f in c.findings if f.severity in ("critical", "high")]


def test_open_ingress_all_ports_is_critical() -> None:
    lines = ['resource "aws_security_group_rule" "all" {', '  type        = "ingress"', "  from_port   = 0", "  to_port     = 65535",
             '  protocol    = "-1"', '  cidr_blocks = ["0.0.0.0/0"]', "}"]
    c = run_iac_scan(parse_unified_diff(diff_of("infra/sg.tf", lines)))
    assert c is not None and "iac.open_ingress_all_ports" in rules(c) and c.result == "failed"


def test_modified_file_only_scans_added_lines_and_reports_the_limitation() -> None:
    d = diff_of("infra/db.tf", ['  publicly_accessible = true'], new=False, start=10)
    c = run_iac_scan(parse_unified_diff(d))
    assert c is not None and rules(c) == {"iac.rds_public"}
    assert any("whole-file rules" in lim for lim in c.limitations)


def test_commented_lines_and_variables_are_not_findings() -> None:
    lines = ['# acl = "public-read"', 'password = var.db_password', 'token = "${data.vault_generic_secret.t.data["v"]}"']
    c = run_iac_scan(parse_unified_diff(diff_of("infra/x.tf", lines)))
    assert c is not None and c.result == "passed" and not c.findings


# ---------------------------------------------------------------- kubernetes / helm
def test_kubernetes_insecure_fixture() -> None:
    c = scan("deploy/k8s/deployment.yaml", "deployment.yaml")
    assert c.result == "failed"
    assert {"iac.host_namespace", "iac.image_latest", "iac.privileged_container", "iac.privilege_escalation", "iac.run_as_root",
            "iac.dangerous_capability", "iac.secret_env_literal", "iac.host_path", "iac.missing_resource_limits"} <= rules(c)
    assert line_of(c, "iac.secret_env_literal") == [20], "the literal DB_PASSWORD value, not the secretKeyRef token"


def test_kubernetes_secure_fixture_passes() -> None:
    c = scan("deploy/k8s/deployment.yaml", "deployment-secure.yaml")
    assert c.result == "passed" and not c.findings, [(f.rule_id, f.line) for f in c.findings]


def test_helm_values_latest_tag() -> None:
    c = run_iac_scan(parse_unified_diff(diff_of("charts/api/values.yaml", ["image:", "  repository: api", "  tag: latest"])))
    assert c is not None and "iac.image_latest" in rules(c) and c.result == "passed", "medium only"


# ---------------------------------------------------------------- dockerfile / compose
def test_dockerfile_fixture() -> None:
    c = scan("services/web/Dockerfile", "Dockerfile")
    assert {"iac.dockerfile_latest", "iac.secret_env_literal", "iac.dockerfile_curl_pipe_sh", "iac.dockerfile_untagged", "iac.dockerfile_no_user"} <= rules(c)
    assert line_of(c, "iac.dockerfile_untagged") == [8], "`FROM nginx`, not the build stage reference"
    assert c.result == "failed"


def test_compose_fixture() -> None:
    c = scan("docker-compose.yml", "docker-compose.yml")
    r = rules(c)
    assert {"iac.image_untagged", "iac.image_latest", "iac.privileged_container", "iac.host_namespace", "iac.docker_socket",
            "iac.secret_env_literal", "iac.sensitive_port_published"} <= r
    secret_lines = line_of(c, "iac.secret_env_literal")
    assert 6 in secret_lines and 5 not in secret_lines, "`example-not-real` is a placeholder"
    assert c.result == "failed"


# ---------------------------------------------------------------- github actions
def test_github_actions_fixture() -> None:
    c = scan(".github/workflows/pr.yml", "gha-pr.yml")
    r = rules(c)
    assert {"iac.gha_pr_target_checkout", "iac.gha_write_all", "iac.gha_script_injection", "iac.gha_unpinned_action"} <= r
    unpinned = {f.line: f.severity for f in c.findings if f.rule_id == "iac.gha_unpinned_action"}
    assert unpinned == {10: "low", 13: "medium"}, "SHA-pinned and local actions are fine; third-party tags are medium"
    assert c.result == "failed"


def test_checkout_without_pull_request_target_is_fine() -> None:
    lines = ["on: [pull_request]", "jobs:", "  b:", "    steps:", "      - uses: actions/checkout@1a4442cacd436585916779262731d5b162bc6ec7",
             "        with:", "          ref: ${{ github.event.pull_request.head.sha }}"]
    c = run_iac_scan(parse_unified_diff(diff_of(".github/workflows/ci.yml", lines)))
    assert c is not None and c.result == "passed" and not c.findings


# ---------------------------------------------------------------- cloudformation
def test_cloudformation_fixture() -> None:
    c = scan("cfn/stack.cfn.json", "stack.cfn.json")
    assert {"iac.cfn_public_acl", "iac.unencrypted_storage", "iac.rds_public", "iac.iam_wildcard_action", "iac.open_ingress_sensitive_port"} <= rules(c)
    assert c.result == "failed"


# ---------------------------------------------------------------- scheduling + not_run semantics
def test_no_iac_below_t3_is_not_reported_and_from_t3_is_a_classified_pass() -> None:
    files = parse_unified_diff(diff_of("src/app.py", ["print('x')"]))
    assert run_iac_scan(files, risk_tier="T2") is None
    c = run_iac_scan(files, risk_tier="T3")
    assert c is not None and c.result == "passed" and c.examined == 1 and "no Infrastructure-as-Code" in c.summary


def test_empty_change_at_t3_examines_nothing() -> None:
    c = run_iac_scan([], risk_tier="T4")
    assert c is not None and c.examined == 0, "the platform never counts an empty run as a pass"


def test_analyzer_error_is_not_run(monkeypatch: pytest.MonkeyPatch) -> None:
    from msn_ai.review import iac

    def boom(*_a: object, **_k: object) -> list[object]:
        raise RuntimeError("rule engine crashed")

    monkeypatch.setattr(iac, "_open_ingress", boom)
    c = run_iac_scan(parse_unified_diff(diff_of("infra/x.tf", ['acl = "private"'])), risk_tier="T3")
    assert c is not None and c.result == "not_run" and "rule engine crashed" in c.summary


def _agent(**kw: object) -> CodeReviewAgent:
    return CodeReviewAgent(FakeLLM(), LocalGuard(), **kw)  # type: ignore[arg-type]


def test_review_agent_runs_iac_scan_when_iac_is_touched() -> None:
    d = diff_of("infra/insecure.tf", fixture("insecure.tf")) + diff_of("src/app.py", ["x = 1"])
    rep = _agent().review(ReviewInput(tenant_id="t", change_set_id="cs", unified_diff=d, risk_tier="T1", skip_llm=True))
    iac = next(c for c in rep.checks if c.method == "iac_scan")
    assert iac.result == "failed" and iac.examined == 1 and iac.total == 2
    assert "iac_scan" in rep.analyzers
    assert [c.method for c in rep.checks][:4] == ["secret_scan", "sca", "sast", "iac_scan"]


def test_review_agent_schedules_iac_scan_from_t3_only_without_iac() -> None:
    d = diff_of("src/app.py", ["x = 1"])
    low = _agent().review(ReviewInput(tenant_id="t", change_set_id="cs", unified_diff=d, risk_tier="T2", skip_llm=True))
    high = _agent().review(ReviewInput(tenant_id="t", change_set_id="cs", unified_diff=d, risk_tier="T3", skip_llm=True))
    assert "iac_scan" not in {c.method for c in low.checks}
    assert next(c for c in high.checks if c.method == "iac_scan").result == "passed"


def test_review_agent_unparseable_diff_reports_iac_scan_not_run() -> None:
    truncated = "diff --git a/infra/x.tf b/infra/x.tf\n--- a/infra/x.tf\n+++ b/infra/x.tf\n@@ -1,3 +1,3 @@\n+acl = 1\n"
    rep = _agent().review(ReviewInput(tenant_id="t", change_set_id="cs", unified_diff=truncated, risk_tier="T3", skip_llm=True))
    by = {c.method: c.result for c in rep.checks}
    assert by["iac_scan"] == "not_run" and set(by.values()) == {"not_run"}


# ---------------------------------------------------------------- external scanners (faked runner)
def test_parsers() -> None:
    assert parse_checkov((FIX / "checkov.json").read_text())[0] == ("infra/insecure.tf", 1, "CKV_AWS_20", "high", "S3 Bucket has an ACL defined which allows public READ access.")
    assert parse_checkov("{}") == [] and parse_checkov("[]") == []
    assert parse_tfsec((FIX / "tfsec.json").read_text()) == [("infra/insecure.tf", 18, "aws-ec2-no-public-ingress-sgr", "critical", "Security group rule allows ingress from public internet.")]
    assert parse_tfsec('{"results": null}') == []
    assert parse_trivy((FIX / "trivy.json").read_text()) == [("infra/insecure.tf", 38, "AVD-AWS-0080", "high", "RDS encryption has not been enabled at a DB Instance level.")]


def test_external_scanners_merged_and_failures_are_limitations() -> None:
    calls: list[list[str]] = []
    outputs = {"checkov": (FIX / "checkov.json").read_text(), "tfsec": (FIX / "tfsec.json").read_text()}

    def runner(argv: list[str], timeout: int) -> tuple[int, str, str]:
        calls.append(argv)
        name = Path(argv[0]).name
        if name == "trivy":
            raise subprocess.TimeoutExpired(argv, timeout)
        tmp = Path(argv[2] if name == "checkov" else argv[1])
        assert (tmp / "infra" / "insecure.tf").is_file(), "the added IaC file is materialised for the scanner"
        return 1, outputs[name], ""

    ext = ExternalScanners({"checkov": "/opt/bin/checkov", "tfsec": "tfsec", "trivy": "trivy"}, run=runner, timeout_s=5)
    c = scan("infra/insecure.tf", "insecure.tf", external=ext)
    assert [Path(a[0]).name for a in calls] == ["checkov", "tfsec", "trivy"]
    assert calls[0][0] == "/opt/bin/checkov" and "--quiet" in calls[0]
    r = rules(c)
    assert "iac.checkov.CKV_AWS_20" in r and "iac.tfsec.aws-ec2-no-public-ingress-sgr" in r
    assert not any("CKV_AWS_99" in x for x in r), "findings on files outside the change are dropped"
    assert any("trivy timed out" in lim for lim in c.limitations)
    assert c.rule_set_version == "msn-iac@1.0.0+checkov+tfsec"
    assert "built-in, checkov, tfsec" in c.summary


def test_external_scanners_skip_modified_files_and_unsafe_paths() -> None:
    called: list[list[str]] = []
    ext = ExternalScanners({"tfsec": "tfsec"}, run=lambda a, t: (called.append(a), (0, '{"results": []}', ""))[1])
    d = diff_of("infra/a.tf", ["acl = \"private\""], new=False, start=3)
    c = run_iac_scan(parse_unified_diff(d), external=ext)
    assert c is not None and not called and any("only see files added in full" in lim for lim in c.limitations)


def test_detect_is_optional_and_can_be_disabled(monkeypatch: pytest.MonkeyPatch) -> None:
    found = ExternalScanners.detect(which=lambda n: f"/usr/bin/{n}" if n == "trivy" else None)
    assert found.tools == {"trivy": "/usr/bin/trivy"}
    assert ExternalScanners.detect(which=lambda n: None).tools == {}
    monkeypatch.setenv("MSN_IAC_EXTERNAL", "off")
    assert ExternalScanners.detect(which=lambda n: f"/usr/bin/{n}").tools == {}


def test_check_serialises_like_the_other_analyzers() -> None:
    c = scan("infra/insecure.tf", "insecure.tf")
    d = json.loads(c.model_dump_json())
    assert set(d) == {"method", "result", "examined", "total", "summary", "findings", "rule_set_version", "limitations"}
