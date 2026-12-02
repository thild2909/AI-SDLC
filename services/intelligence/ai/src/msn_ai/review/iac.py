"""`iac_scan` — Infrastructure-as-Code misconfiguration analyzer of the Code Review Agent (docs/03 §9.1 L5, gate G4
requires it from T3). Deterministic, built-in rules over the change (the diff is untrusted DATA: it is pattern-matched,
never interpreted or executed):

  terraform       .tf / .tf.json / .tfvars           public S3 ACL / public-access-block off, 0.0.0.0/0 ingress on
                                                     sensitive ports, unencrypted storage / RDS, public RDS, IAM `*`
                                                     actions, secret literals
  kubernetes/helm manifests (apiVersion + kind),     privileged, hostNetwork/PID/IPC, hostPath, allowPrivilegeEscalation,
                  charts/**/templates, values.yaml   runAsUser 0 / runAsNonRoot false, dangerous capabilities, `latest` /
                                                     untagged images, missing resource limits, secrets in env literals
  dockerfile      Dockerfile*, *.dockerfile,         `latest` / untagged base image, no USER / USER root, secrets in
                  Containerfile                      ENV/ARG, curl|sh, ADD from URL
  compose         docker-compose*.y(a)ml,            privileged, host network/pid, docker socket mount, dangerous caps,
                  compose*.y(a)ml                    `latest` images, secret env literals, sensitive ports published
  github_actions  .github/workflows/*.y(a)ml         pull_request_target + checkout of the PR head, actions not pinned to
                                                     a commit SHA, script injection from event fields, write-all
  cloudformation  JSON/YAML templates (AWS::*)       public bucket ACL, 0.0.0.0/0 ingress on sensitive ports,
                                                     unencrypted storage / RDS, public RDS, IAM `*` actions

Rules match ADDED lines; block rules (open ingress → which ports?) read the new side of the change around the hit
(context + added lines). "Missing X" rules (resource limits, USER, encryption flags) need the whole file and only run on
files the change adds in full — a limitation of modified files is reported. When `checkov`, `tfsec` or `trivy` are on
PATH (optional, never required) they scan the files added in full and their findings are merged.

Result (same contract as sast / sca / secret_scan; platform evidence + gates consume it unchanged):
  failed  ⇐ any critical/high finding          passed ⇐ IaC examined, nothing critical/high, or no IaC in the change
  not_run ⇐ the analyzer could not run (never a pass; docs/00 §4 inv. 3)
The check is reported when the change touches IaC, and always from T3 (G4 requires it there).
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

from .types import DiffFile, Finding, SecurityCheck, Severity

log = logging.getLogger("msn_ai.review.iac")
IAC_VERSION = "msn-iac@1.0.0"

# ================================================================== classification
_TF = re.compile(r"\.(tf|tf\.json|tfvars|tfvars\.json|hcl)$", re.IGNORECASE)
_DOCKERFILE = re.compile(r"(^|/)(Dockerfile|Containerfile)([._-][^/]*)?$|\.dockerfile$", re.IGNORECASE)
_COMPOSE = re.compile(r"(^|/)(docker-)?compose([._-][^/]*)?\.ya?ml$", re.IGNORECASE)
_GHA = re.compile(r"(^|/)\.github/workflows/[^/]+\.ya?ml$", re.IGNORECASE)
_YAML_JSON = re.compile(r"\.(ya?ml|json|template)$", re.IGNORECASE)
_K8S_DIR = re.compile(r"(^|/)(k8s|kube|kubernetes|manifests?|helm|charts?|deploy(ment)?s?|kustomize|overlays|base)/", re.IGNORECASE)
_HELM_TEMPLATE = re.compile(r"(^|/)charts?/[^/]+/templates/|(^|/)templates/[^/]+\.(ya?ml|tpl)$", re.IGNORECASE)
_HELM_VALUES = re.compile(r"(^|/)values([._-][^/]*)?\.ya?ml$", re.IGNORECASE)
_CFN_PATH = re.compile(r"(^|/)(cloudformation|cfn)/|\.(cfn|cloudformation)\.(json|ya?ml)$|\.template$", re.IGNORECASE)
_K8S_CONTENT = re.compile(r"^\s*apiVersion\s*:\s*\S+")
_K8S_KIND = re.compile(r"^\s*kind\s*:\s*['\"]?(\w+)")
_CFN_CONTENT = re.compile(r"AWSTemplateFormatVersion|['\"]?Type['\"]?\s*:\s*['\"]?AWS::\w+::")

KINDS = ("terraform", "kubernetes", "dockerfile", "compose", "github_actions", "cloudformation")


def _new_text(f: DiffFile) -> list[str]:
    return [t for _, t, _ in f.new_side()]


def iac_kind(path: str, new_side: Sequence[str] = ()) -> str | None:
    """IaC kind of a changed file (path first, then content of the new side), None when it is not IaC."""
    if _TF.search(path):
        return "terraform"
    if _GHA.search(path):
        return "github_actions"
    if _DOCKERFILE.search(path):
        return "dockerfile"
    if _COMPOSE.search(path):
        return "compose"
    if not _YAML_JSON.search(path) and not path.lower().endswith(".tpl"):
        return None
    text = "\n".join(new_side[:400])
    if _CFN_CONTENT.search(text) or (_CFN_PATH.search(path) and "Resources" in text):
        return "cloudformation"
    if any(_K8S_CONTENT.match(t) for t in new_side) and any(_K8S_KIND.match(t) for t in new_side):
        return "kubernetes"
    if _HELM_TEMPLATE.search(path) or (_HELM_VALUES.search(path) and _K8S_DIR.search(path)):
        return "kubernetes"
    return None


def is_iac_path(path: str) -> bool:
    """Path-only test (also for ownership globs such as `infra/**` or `deploy/k8s/*.yaml`) used by the contract compiler."""
    p = path.replace("\\", "/")
    if _TF.search(p) or _GHA.search(p) or _DOCKERFILE.search(p) or _COMPOSE.search(p) or _HELM_TEMPLATE.search(p) or _CFN_PATH.search(p):
        return True
    return bool(re.search(r"(^|/)(terraform|infra(structure)?|k8s|kubernetes|helm|charts?|cloudformation|cfn|\.github/workflows)(/|$)", p, re.IGNORECASE))


# ================================================================== rules
SENSITIVE_PORTS: dict[int, str] = {
    20: "ftp-data", 21: "ftp", 22: "ssh", 23: "telnet", 445: "smb", 1433: "mssql", 1521: "oracle", 2375: "docker", 2376: "docker-tls",
    2379: "etcd", 3306: "mysql", 3389: "rdp", 5432: "postgres", 5601: "kibana", 5900: "vnc", 5984: "couchdb", 6379: "redis",
    6443: "kube-apiserver", 8080: "http-admin", 9200: "elasticsearch", 9300: "elasticsearch", 10250: "kubelet", 11211: "memcached",
    27017: "mongodb",
}


@dataclass(frozen=True)
class IacRule:
    id: str
    kinds: frozenset[str]
    pattern: re.Pattern[str]
    severity: Severity
    title: str
    rationale: str
    #: the match is ignored when this pattern also matches the line (e.g. variables / references instead of literals)
    unless: re.Pattern[str] | None = None


def _r(rid: str, kinds: str, pat: str, sev: Severity, title: str, why: str, *, unless: str | None = None, flags: int = re.IGNORECASE) -> IacRule:
    return IacRule(rid, frozenset(kinds.split(",")), re.compile(pat, flags), sev, title, why, re.compile(unless, flags) if unless else None)


_SECRET_NAME = r"(password|passwd|pwd|secret|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|token|client[_-]?secret|credentials?)"
#: values that are references, not literals: variables, templates, secret managers, empty / placeholder values
_REF = r"(\$\{|\$\(|\{\{|var\.|local\.|data\.|module\.|\bref\b|!Ref|!Sub|Fn::|secretKeyRef|valueFrom|vault:|arn:aws:secretsmanager|<[^>]+>|changeme\b|example|xxx+|\*\*\*|^\s*['\"]?\s*['\"]?\s*$)"

LINE_RULES: tuple[IacRule, ...] = (
    # ---- storage / ACL
    _r("iac.s3_public_acl", "terraform", r"\bacl\s*=\s*['\"]public-read(-write)?['\"]", "high", "S3 bucket with a public ACL",
       "A public-read(-write) ACL exposes every object of the bucket to the internet (data exposure, CWE-732); keep buckets private and serve through a CDN / signed URLs."),
    _r("iac.s3_public_access_block_off", "terraform", r"\b(block_public_acls|block_public_policy|ignore_public_acls|restrict_public_buckets)\s*=\s*false\b", "high",
       "S3 public access block disabled", "Turning off the public access block lets ACLs / bucket policies make data public; keep all four settings true."),
    _r("iac.cfn_public_acl", "cloudformation", r"['\"]?AccessControl['\"]?\s*:\s*['\"]?(PublicRead|PublicReadWrite)\b", "high", "Bucket with a public ACL",
       "AccessControl PublicRead/PublicReadWrite exposes the bucket to the internet (CWE-732)."),
    _r("iac.unencrypted_storage", "terraform,cloudformation", r"(\b(storage_)?encrypted\s*=\s*false\b|['\"]?(StorageEncrypted|Encrypted)['\"]?\s*:\s*['\"]?false\b)", "high",
       "Storage encryption disabled", "Volumes / databases must be encrypted at rest (CWE-311); set encrypted / storage_encrypted = true with a managed key."),
    _r("iac.https_only_off", "terraform", r"\b(enable_https_traffic_only|https_only)\s*=\s*false\b", "medium", "HTTPS-only disabled",
       "Allowing plain HTTP transfers data unencrypted in transit (CWE-319)."),
    _r("iac.rds_public", "terraform,cloudformation", r"(\bpublicly_accessible\s*=\s*true\b|['\"]?PubliclyAccessible['\"]?\s*:\s*['\"]?true\b)", "high",
       "Database publicly accessible", "A database reachable from the internet is exposed to brute force and exploits; keep it in private subnets."),
    # ---- IAM
    _r("iac.iam_wildcard_action", "terraform,cloudformation",
       r"(['\"]?Action['\"]?\s*[:=]\s*\[?\s*['\"]\*(:\*)?['\"]|\bactions\s*=\s*\[\s*['\"]\*(:\*)?['\"])", "critical", "IAM policy allows every action (`*`)",
       "Action `*` / `*:*` grants full administrative access (least privilege, CWE-269); list the actions the workload needs."),
    _r("iac.iam_service_wildcard", "terraform,cloudformation", r"(['\"]?Action['\"]?\s*[:=]\s*\[?\s*['\"][a-z0-9-]+:\*['\"]|\bactions\s*=\s*\[[^\]]*['\"][a-z0-9-]+:\*['\"])",
       "medium", "IAM policy allows every action of a service", "`<service>:*` grants more than the workload needs (least privilege); list the actions."),
    # ---- secrets in literals
    _r("iac.secret_literal", "terraform", rf"\b\w*{_SECRET_NAME}\w*\s*=\s*['\"][^'\"]{{4,}}['\"]", "high", "Secret literal in IaC",
       "A credential written into infrastructure code ends up in the repository and the state file; use a secret manager / sensitive variable.", unless=_REF),
    _r("iac.secret_env_literal", "compose,dockerfile", rf"(^\s*-?\s*['\"]?\w*{_SECRET_NAME}\w*['\"]?\s*[:=]\s*['\"]?[^\s'\"$][^'\"]{{3,}}|^\s*(ENV|ARG)\s+\w*{_SECRET_NAME}\w*[= ]\s*['\"]?[^\s'\"$]{{4,}})",
       "high", "Secret in an environment literal", "Credentials in ENV/ARG/environment literals are baked into images / committed; inject them at runtime from a secret store.", unless=_REF),
    # ---- containers (kubernetes / compose)
    _r("iac.privileged_container", "kubernetes,compose", r"^\s*privileged\s*:\s*true\b", "critical", "Privileged container",
       "A privileged container has full access to the host (container escape); drop privileged and grant only the capabilities required."),
    _r("iac.host_namespace", "kubernetes", r"^\s*host(Network|PID|IPC)\s*:\s*true\b", "high", "Container shares a host namespace",
       "hostNetwork/hostPID/hostIPC break the isolation between the pod and the node."),
    _r("iac.host_namespace", "compose", r"^\s*(network_mode|pid|ipc)\s*:\s*['\"]?host['\"]?\s*$", "high", "Container shares a host namespace",
       "network_mode/pid/ipc: host break the isolation between the container and the host."),
    _r("iac.host_path", "kubernetes", r"^\s*-?\s*hostPath\s*:", "high", "hostPath volume",
       "hostPath mounts the node's file system into the pod (container escape, node tampering); use a PVC / emptyDir / CSI volume."),
    _r("iac.docker_socket", "compose,kubernetes", r"/var/run/docker\.sock", "critical", "Docker socket mounted",
       "Access to the Docker socket is root on the host."),
    _r("iac.privilege_escalation", "kubernetes", r"^\s*allowPrivilegeEscalation\s*:\s*true\b", "high", "allowPrivilegeEscalation: true",
       "Lets a process gain more privileges than its parent (setuid binaries); set allowPrivilegeEscalation: false."),
    _r("iac.run_as_root", "kubernetes", r"^\s*(runAsUser\s*:\s*0\b|runAsNonRoot\s*:\s*false\b)", "high", "Container runs as root",
       "Running as UID 0 turns any container compromise into root inside the container; set runAsNonRoot: true and a non-zero runAsUser."),
    _r("iac.dangerous_capability", "kubernetes,compose", r"^\s*(-\s*|add\s*:\s*\[?\s*)['\"]?(SYS_ADMIN|ALL|NET_ADMIN|SYS_PTRACE|SYS_MODULE)['\"]?", "high",
       "Dangerous Linux capability added", "SYS_ADMIN/ALL/NET_ADMIN/SYS_PTRACE/SYS_MODULE give near-root power to the container; drop ALL and add only what is required."),
    _r("iac.image_latest", "kubernetes,compose", r"^\s*-?\s*image\s*:\s*['\"]?[^\s'\"{}]+:latest['\"]?\s*$", "medium", "Image pinned to `latest`",
       "`latest` is mutable: deployments are not reproducible and a compromised tag is pulled silently; pin a version (better: a digest)."),
    _r("iac.image_untagged", "kubernetes,compose", r"^\s*-?\s*image\s*:\s*['\"]?(?![^\s'\"]*[:@])[a-z0-9][a-z0-9._/-]*['\"]?\s*$", "medium", "Image without a tag",
       "An untagged image resolves to `latest` (mutable, not reproducible); pin a version or a digest."),
    _r("iac.image_latest", "kubernetes", r"^\s*tag\s*:\s*['\"]?latest['\"]?\s*$", "medium", "Image tag `latest` in chart values",
       "`latest` is mutable: releases are not reproducible; pin a version (better: a digest)."),
    _r("iac.sensitive_port_published", "compose", r"^\s*-\s*['\"]?(0\.0\.0\.0:)?(" + "|".join(str(p) for p in (22, 2375, 3306, 5432, 6379, 9200, 11211, 27017, 1433)) + r"):\d+['\"]?\s*$",
       "medium", "Sensitive port published on all interfaces", "Database / admin ports published without a bind address are reachable from the network; bind to 127.0.0.1 or keep them internal."),
    # ---- dockerfile
    _r("iac.dockerfile_latest", "dockerfile", r"^\s*FROM\s+(--platform=\S+\s+)?[^\s:@]+:latest\b", "medium", "Base image pinned to `latest`",
       "`latest` makes builds non-reproducible and silently pulls changed images; pin a version (better: a digest)."),
    _r("iac.dockerfile_user_root", "dockerfile", r"^\s*USER\s+(root|0)(:\S+)?\s*$", "medium", "Image runs as root",
       "The container process runs as root; create and switch to an unprivileged USER."),
    _r("iac.dockerfile_curl_pipe_sh", "dockerfile", r"\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b", "medium", "Remote script piped into a shell",
       "Executing a downloaded script without verification lets whoever controls the URL run code in the build (CWE-494); download, verify a checksum, then run."),
    _r("iac.dockerfile_add_url", "dockerfile", r"^\s*ADD\s+(--\S+\s+)*https?://", "low", "ADD from a URL",
       "ADD fetches remote content without integrity verification; use curl + checksum verification (or ADD --checksum)."),
    # ---- github actions
    _r("iac.gha_write_all", "github_actions", r"^\s*permissions\s*:\s*write-all\b", "medium", "Workflow token with write-all permissions",
       "GITHUB_TOKEN with write-all lets any compromised step push code / releases; grant the minimal permissions per job."),
    _r("iac.gha_script_injection", "github_actions",
       r"\$\{\{\s*github\.(event\.(issue|pull_request|comment|review|review_comment|discussion|head_commit|commits|pages)[^}]*(title|body|message|name|label|ref|email)|head_ref)\s*\}\}",
       "high", "Untrusted event data interpolated into the workflow", "Expressions such as ${{ github.event.pull_request.title }} are pasted into the script before it runs (script injection); pass them through an env variable."),
)

_ACTION_USES = re.compile(r"^\s*-?\s*uses\s*:\s*['\"]?([^\s'\"@]+)@([^\s'\"#]+)")
_SHA = re.compile(r"^[0-9a-f]{40}$")
_OPEN_CIDR = re.compile(r"(['\"]0\.0\.0\.0/0['\"]|['\"]::/0['\"]|CidrIpv?6?['\"]?\s*:\s*['\"]?(0\.0\.0\.0/0|::/0)|source_address_prefix(es)?\s*=\s*\[?\s*['\"](\*|Internet|0\.0\.0\.0/0)['\"])", re.IGNORECASE)
_PORT_KV = re.compile(r"\b(from_port|to_port|FromPort|ToPort|port|destination_port_ranges?|ports?)['\"]?\s*[:=]\s*\[?\s*['\"]?(-?\d+)(?:\s*-\s*(\d+))?", re.IGNORECASE)
_ALL_PROTO = re.compile(r"\b(protocol|IpProtocol)['\"]?\s*[:=]\s*['\"]?(-1|all)['\"]?", re.IGNORECASE)
_EGRESS = re.compile(r"\begress\b|SecurityGroupEgress|type\s*=\s*['\"]egress['\"]|direction\s*=\s*['\"]Outbound['\"]", re.IGNORECASE)


def _comment(text: str, kind: str) -> bool:
    s = text.strip()
    if kind in ("terraform",):
        return s.startswith(("#", "//", "/*", "*"))
    return s.startswith("#")


def _finding(rule_id: str, sev: Severity, path: str, line: int, title: str, why: str) -> Finding:
    return Finding(source="security", rule_id=rule_id, severity=sev, category="security", file=path, line=line, title=title, rationale=why)


# ---------------------------------------------------------------- block rules
def _window(new_side: list[tuple[int, str, bool]], idx: int, radius: int = 10) -> list[str]:
    """New-side lines around a hit, cut at blank-line / top-level block boundaries (same resource / rule block)."""
    lo, hi = idx, idx
    while lo > 0 and idx - lo < radius and new_side[lo - 1][1].strip() and not re.match(r"^(resource|module|data)\s", new_side[lo - 1][1]):
        lo -= 1
    if lo > 0 and re.match(r"^(resource|module|data)\s", new_side[lo - 1][1]):
        lo -= 1
    while hi < len(new_side) - 1 and hi - idx < radius and new_side[hi + 1][1].strip() and not re.match(r"^(resource|module|data)\s", new_side[hi + 1][1]):
        hi += 1
    return [t for _, t, _ in new_side[lo:hi + 1]]


def _brace_block(new_side: list[tuple[int, str, bool]], idx: int) -> list[str] | None:
    """Innermost `{ … }` block (HCL / JSON) around a hit on the new side; None when its opening line is not visible."""
    line = new_side[idx][1]
    if "{" in line and line.count("{") == line.count("}"):
        return [line]  # inline object: { "IpProtocol": "tcp", "FromPort": 22, "CidrIp": "0.0.0.0/0" }
    depth, lo = 0, None
    for j in range(idx - 1, -1, -1):
        s = new_side[j][1]
        depth += s.count("}") - s.count("{")
        if depth < 0:
            lo = j
            break
    if lo is None:
        return None
    depth, hi = 0, len(new_side) - 1
    for j in range(lo, len(new_side)):
        s = new_side[j][1]
        depth += s.count("{") - s.count("}")
        if depth <= 0:
            hi = j
            break
    return [t for _, t, _ in new_side[lo:hi + 1]]


def _open_ingress(path: str, kind: str, new_side: list[tuple[int, str, bool]]) -> list[Finding]:
    out: list[Finding] = []
    braces = kind == "terraform" or any("{" in t for _, t, _ in new_side[:5])
    for i, (ln, text, added) in enumerate(new_side):
        if not added or _comment(text, kind) or not _OPEN_CIDR.search(text):
            continue
        win = (_brace_block(new_side, i) if braces else None) or _window(new_side, i)
        block = "\n".join(win)
        if _EGRESS.search(block) and not re.search(r"\bingress\b|SecurityGroupIngress|type\s*=\s*['\"]ingress['\"]|Inbound", block, re.IGNORECASE):
            continue  # egress to anywhere is normal
        ports: list[tuple[int, int]] = []
        frm = to = None
        for m in _PORT_KV.finditer(block):
            key, a, b = m.group(1).lower(), int(m.group(2)), m.group(3)
            if key in ("from_port", "fromport"):
                frm = a
            elif key in ("to_port", "toport"):
                to = a
            else:
                ports.append((a, int(b) if b else a))
        if frm is not None or to is not None:
            ports.append((frm if frm is not None else to or 0, to if to is not None else frm or 0))
        all_ports = bool(_ALL_PROTO.search(block)) or any(a <= 0 and b in (0, -1) or (a <= 1 and b >= 65535) for a, b in ports)
        hit = sorted({f"{p}/{n}" for p, n in SENSITIVE_PORTS.items() for a, b in ports if a <= p <= b})
        if all_ports:
            out.append(_finding("iac.open_ingress_all_ports", "critical", path, ln, "Ingress open to the internet on all ports",
                                "0.0.0.0/0 (or ::/0) may reach every port of the resource; restrict the source CIDR and the port range."))
        elif hit:
            out.append(_finding("iac.open_ingress_sensitive_port", "high", path, ln, f"Ingress open to the internet on {', '.join(hit[:5])}",
                                "Administrative / database ports reachable from 0.0.0.0/0 are brute-forced and exploited within minutes; use a VPN, bastion or a restricted CIDR."))
        elif not ports:
            out.append(_finding("iac.open_ingress_unknown_port", "medium", path, ln, "Ingress open to the internet (ports not visible in the change)",
                                "A 0.0.0.0/0 source was added but the port range is outside the changed lines; confirm only public service ports (80/443) are exposed."))
    return out


def _unpinned_actions(path: str, new_side: list[tuple[int, str, bool]]) -> list[Finding]:
    out: list[Finding] = []
    for ln, text, added in new_side:
        m = _ACTION_USES.match(text)
        if not added or not m or m.group(1).startswith(("./", "docker://")):
            continue
        action, ref = m.group(1), m.group(2)
        if _SHA.match(ref):
            continue
        first_party = action.split("/", 1)[0].lower() in ("actions", "github")
        out.append(_finding("iac.gha_unpinned_action", "low" if first_party else "medium", path, ln, f"Action {action}@{ref} not pinned to a commit SHA",
                            "Tags and branches are mutable: whoever controls the action repository can change the code your workflow runs with its secrets; pin the full commit SHA (keep the tag in a comment)."))
    return out


def _pr_target_checkout(path: str, new_side: list[tuple[int, str, bool]]) -> list[Finding]:
    text = [t for _, t, _ in new_side]
    if not any(re.search(r"\bpull_request_target\b", t) for t in text):
        return []
    out: list[Finding] = []
    # the trigger and the checkout may be on different (context / added) lines: the file is part of the change either way
    for ln, t, _added in new_side:
        if re.search(r"\$\{\{\s*github\.(event\.pull_request\.head\.(sha|ref)|head_ref)\s*\}\}|refs/pull/\$\{\{\s*github\.event\.(number|pull_request\.number)", t) and \
                re.search(r"\b(ref|repository)\s*:|git\s+(checkout|fetch)", t):
            out.append(_finding("iac.gha_pr_target_checkout", "critical", path, ln, "pull_request_target checks out the pull request head",
                                "pull_request_target runs with repository secrets and a write token; checking out and building untrusted PR code there lets any fork exfiltrate secrets (\"pwn request\"). Use pull_request, or never execute the PR's code."))
    return out


_WORKLOAD = re.compile(r"^\s*kind\s*:\s*['\"]?(Deployment|StatefulSet|DaemonSet|ReplicaSet|Pod|Job|CronJob)\b")


def _k8s_missing_limits(path: str, f: DiffFile) -> list[Finding]:
    """Whole-file rule (added files only): every workload document with containers must declare resource limits."""
    lines = f.new_side()
    docs: list[list[tuple[int, str, bool]]] = [[]]
    for row in lines:
        if row[1].strip() == "---":
            docs.append([])
        else:
            docs[-1].append(row)
    out: list[Finding] = []
    for d in docs:
        kind_line = next((ln for ln, t, _ in d if _WORKLOAD.match(t)), None)
        if kind_line is None or not any(re.match(r"^\s*containers\s*:", t) for _, t, _ in d):
            continue
        if not any(re.match(r"^\s*limits\s*:", t) for _, t, _ in d):
            out.append(_finding("iac.missing_resource_limits", "medium", path, kind_line, "Containers without resource limits",
                                "Without CPU/memory limits one pod can starve the node (noisy neighbour, denial of service); set resources.limits for every container."))
    return out


def _dockerfile_no_user(path: str, f: DiffFile) -> list[Finding]:
    lines = [(ln, t) for ln, t, _ in f.new_side()]
    if not any(re.match(r"^\s*FROM\s", t, re.IGNORECASE) for _, t in lines) or any(re.match(r"^\s*FROM\s+scratch\b", t, re.IGNORECASE) for _, t in lines[-200:]):
        return []
    users = [t for _, t in lines if re.match(r"^\s*USER\s", t, re.IGNORECASE)]
    if users:
        return []
    return [_finding("iac.dockerfile_no_user", "medium", path, lines[0][0] if lines else 0, "Image runs as root (no USER)",
                     "Without a USER instruction the container process runs as root; add an unprivileged USER.")]


def _dockerfile_untagged(path: str, new_side: list[tuple[int, str, bool]]) -> list[Finding]:
    stages = {m.group(1).lower() for _, t, _ in new_side if (m := re.search(r"^\s*FROM\s+\S+(?:\s+\S+)*\s+AS\s+(\S+)", t, re.IGNORECASE))}
    out: list[Finding] = []
    for ln, t, added in new_side:
        m = re.match(r"^\s*FROM\s+(--platform=\S+\s+)?([^\s]+)", t, re.IGNORECASE)
        if not added or not m:
            continue
        image = m.group(2)
        last = image.rsplit("/", 1)[-1]
        if ":" in last or "@" in image or image.lower() in stages or image.lower() == "scratch" or "$" in image:
            continue
        out.append(_finding("iac.dockerfile_untagged", "medium", path, ln, f"Base image {image} without a tag",
                            "An untagged base image resolves to `latest` (mutable, non-reproducible builds); pin a version or a digest."))
    return out


def _secret_env_k8s(path: str, new_side: list[tuple[int, str, bool]]) -> list[Finding]:
    """`- name: DB_PASSWORD` followed by a literal `value:` (not valueFrom / a template)."""
    out: list[Finding] = []
    for i, (ln, t, added) in enumerate(new_side[:-1]):
        if not re.match(rf"^\s*-?\s*name\s*:\s*['\"]?\w*{_SECRET_NAME}\w*['\"]?\s*$", t, re.IGNORECASE):
            continue
        nln, nt, nadded = new_side[i + 1]
        m = re.match(r"^\s*value\s*:\s*(.+)$", nt)
        if not (added or nadded) or not m or re.search(_REF, m.group(1), re.IGNORECASE):
            continue
        if m.group(1).strip().strip("'\"") == "":
            continue
        out.append(_finding("iac.secret_env_literal", "high", path, nln, "Secret in an environment literal",
                            "A credential in a manifest env value is committed in clear text; use a Secret (valueFrom.secretKeyRef) or an external secret store."))
    return out


def _cfn_json_ingress(path: str, f: DiffFile) -> list[Finding]:
    """Full CloudFormation JSON (added file): SecurityGroupIngress entries opened to the internet on sensitive ports."""
    try:
        doc = json.loads("\n".join(_new_text(f)))
    except ValueError:
        return []
    out: list[Finding] = []

    def walk(x: object) -> None:
        if isinstance(x, dict):
            cidr = x.get("CidrIp") or x.get("CidrIpv6")
            if cidr in ("0.0.0.0/0", "::/0") and ("FromPort" in x or "IpProtocol" in x):
                try:
                    a = int(x.get("FromPort") or 0)
                    to = x.get("ToPort", x.get("FromPort"))
                    b = int(to) if to is not None else 65535
                except (TypeError, ValueError):
                    a, b = 0, 65535
                if str(x.get("IpProtocol", "")) == "-1" or (a <= 1 and b >= 65535):
                    out.append(_finding("iac.open_ingress_all_ports", "critical", path, 0, "Ingress open to the internet on all ports",
                                        "0.0.0.0/0 may reach every port; restrict the source CIDR and the port range."))
                else:
                    hit = [f"{p}/{n}" for p, n in SENSITIVE_PORTS.items() if a <= p <= b]
                    if hit:
                        out.append(_finding("iac.open_ingress_sensitive_port", "high", path, 0, f"Ingress open to the internet on {', '.join(hit[:5])}",
                                            "Administrative / database ports reachable from 0.0.0.0/0 are brute-forced and exploited; restrict the source."))
            for v in x.values():
                walk(v)
        elif isinstance(x, list):
            for v in x:
                walk(v)

    walk(doc)
    return out


def _tf_missing_encryption(path: str, f: DiffFile) -> list[Finding]:
    """Whole-file rule (added .tf files): RDS instances / clusters and EBS volumes must enable encryption."""
    out: list[Finding] = []
    rows = f.new_side()
    starts = [(i, m.group(1)) for i, (_, t, _) in enumerate(rows) if (m := re.match(r'^\s*resource\s+"(aws_db_instance|aws_rds_cluster|aws_ebs_volume)"', t))]
    for k, (i, rtype) in enumerate(starts):
        end = starts[k + 1][0] if k + 1 < len(starts) else len(rows)
        body = "\n".join(t for _, t, _ in rows[i:end])
        flag = "encrypted" if rtype == "aws_ebs_volume" else "storage_encrypted"
        if not re.search(rf"\b{flag}\s*=\s*true\b", body):
            out.append(_finding("iac.unencrypted_storage", "high" if rtype != "aws_ebs_volume" else "medium", path, rows[i][0],
                                f"{rtype} without {flag} = true", f"{rtype} stores data unencrypted at rest unless {flag} = true (CWE-311)."))
    return out


# ================================================================== external scanners (optional)
Runner = Callable[[list[str], int], tuple[int, str, str]]


def _subprocess_runner(argv: list[str], timeout: int) -> tuple[int, str, str]:
    p = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=False, shell=False)
    return p.returncode, p.stdout, p.stderr


_SEV = {"CRITICAL": "critical", "HIGH": "high", "MEDIUM": "medium", "LOW": "low", "INFO": "info", "UNKNOWN": "medium"}


def _sev(v: object) -> Severity:
    return _SEV.get(str(v or "").upper(), "medium")  # type: ignore[return-value]


def parse_checkov(out: str) -> list[tuple[str, int, str, Severity, str]]:
    """(file, line, rule, severity, title) from `checkov -o json` (one report or a list per framework)."""
    data = json.loads(out or "null")
    reports = data if isinstance(data, list) else [data] if isinstance(data, dict) else []
    rows: list[tuple[str, int, str, Severity, str]] = []
    for rep in reports:
        for c in ((rep or {}).get("results") or {}).get("failed_checks") or []:
            rng = c.get("file_line_range") or [0]
            rows.append((str(c.get("file_path", "")).lstrip("/"), int(rng[0] or 0), str(c.get("check_id", "")), _sev(c.get("severity")), str(c.get("check_name", ""))))
    return rows


def parse_tfsec(out: str) -> list[tuple[str, int, str, Severity, str]]:
    data = json.loads(out or "null") or {}
    return [(str((r.get("location") or {}).get("filename", "")), int((r.get("location") or {}).get("start_line") or 0), str(r.get("long_id") or r.get("rule_id", "")),
             _sev(r.get("severity")), str(r.get("description", ""))) for r in (data.get("results") or [])]


def parse_trivy(out: str) -> list[tuple[str, int, str, Severity, str]]:
    data = json.loads(out or "null") or {}
    rows: list[tuple[str, int, str, Severity, str]] = []
    for res in data.get("Results") or []:
        for m in res.get("Misconfigurations") or []:
            if str(m.get("Status", "FAIL")).upper() != "FAIL":
                continue
            rows.append((str(res.get("Target", "")), int((m.get("CauseMetadata") or {}).get("StartLine") or 0), str(m.get("AVDID") or m.get("ID", "")),
                         _sev(m.get("Severity")), str(m.get("Title", ""))))
    return rows


@dataclass(frozen=True)
class ExternalTool:
    name: str
    argv: Callable[[str], list[str]]
    parse: Callable[[str], list[tuple[str, int, str, Severity, str]]]


TOOLS: tuple[ExternalTool, ...] = (
    ExternalTool("checkov", lambda d: ["checkov", "-d", d, "-o", "json", "--quiet", "--compact", "--skip-download"], parse_checkov),
    ExternalTool("tfsec", lambda d: ["tfsec", d, "--format", "json", "--no-colour", "--soft-fail"], parse_tfsec),
    ExternalTool("trivy", lambda d: ["trivy", "config", "--format", "json", "--quiet", d], parse_trivy),
)


@dataclass
class ExternalScanners:
    """Optional scanners found on PATH. `tools` = name → executable path (detected, never required)."""
    tools: dict[str, str] = field(default_factory=dict)
    run: Runner = _subprocess_runner
    timeout_s: int = 120

    @classmethod
    def detect(cls, which: Callable[[str], str | None] = shutil.which, *, run: Runner = _subprocess_runner, timeout_s: int = 120) -> ExternalScanners:
        """`MSN_IAC_EXTERNAL=0|off|false` disables detection."""
        if os.environ.get("MSN_IAC_EXTERNAL", "").strip().lower() in ("0", "off", "false", "no"):
            return cls({}, run, timeout_s)
        return cls({t.name: p for t in TOOLS if (p := which(t.name))}, run, timeout_s)


def _safe_rel(path: str) -> PurePosixPath | None:
    p = PurePosixPath(path.replace("\\", "/"))
    if p.is_absolute() or any(part in ("..", "") or ":" in part for part in p.parts) or not p.parts:
        return None
    return p


def run_external(scanners: ExternalScanners, files: list[tuple[DiffFile, str]]) -> tuple[list[Finding], list[str], list[str]]:
    """Writes the IaC files the change adds IN FULL into a temp dir and runs every detected scanner on it.
    Returns (findings, tools that ran, limitations). A scanner failure is a limitation (built-in rules still ran)."""
    if not scanners.tools:
        return [], [], []
    full = [(f, k) for f, k in files if f.status == "added" and not f.binary]
    lim: list[str] = []
    if len(full) < len(files):
        lim.append(f"external scanners only see files added in full ({len(full)} of {len(files)} IaC file(s))")
    if not full:
        return [], [], lim
    findings: list[Finding] = []
    ran: list[str] = []
    with tempfile.TemporaryDirectory(prefix="msn-iac-") as tmp:
        written: dict[str, str] = {}
        for f, _ in full:
            rel = _safe_rel(f.path)
            if rel is None:
                lim.append(f"{f.path}: unsafe path, not given to external scanners")
                continue
            dest = Path(tmp, *rel.parts)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text("\n".join(_new_text(f)) + "\n", encoding="utf-8")
            written[rel.as_posix()] = f.path
        for tool in TOOLS:
            exe = scanners.tools.get(tool.name)
            if not exe or not written:
                continue
            argv = tool.argv(tmp)
            argv[0] = exe
            try:
                _code, out, _err = scanners.run(argv, scanners.timeout_s)
                rows = tool.parse(out)
            except subprocess.TimeoutExpired:
                lim.append(f"{tool.name} timed out after {scanners.timeout_s}s")
                continue
            except Exception as exc:  # noqa: BLE001 - optional scanner: its failure never fails the built-in scan
                lim.append(f"{tool.name} failed: {type(exc).__name__}: {str(exc)[:200]}")
                continue
            ran.append(tool.name)
            for fpath, line, rule, sev, title in rows:
                # scanner paths: absolute under the temp dir, `/rel` (checkov), `./rel` or `rel`
                rel_path = fpath.replace("\\", "/").removeprefix(Path(tmp).as_posix()).removeprefix("./").lstrip("/")
                orig = written.get(rel_path)
                if orig is None:
                    continue  # never report files the change does not touch
                findings.append(_finding(f"iac.{tool.name}.{rule}"[:120], sev, orig, line, (title or rule)[:300] or rule,
                                         f"{tool.name} reports {rule} on {orig}:{line}."))
    return findings, ran, lim


# ================================================================== analyzer
def _kind_of(f: DiffFile) -> str | None:
    if f.status == "deleted" or f.binary:
        return None
    return iac_kind(f.path, _new_text(f))


def _tier_at_least_t3(tier: str) -> bool:
    return tier.strip().upper() in ("T3", "T4")


def run_iac_scan(files: list[DiffFile], *, risk_tier: str = "T1", external: ExternalScanners | None = None, force: bool = False) -> SecurityCheck | None:
    """The `iac_scan` check of a change, or None when the change touches no IaC below T3 (nothing to report; G4
    only requires iac_scan from T3). Never raises: an internal error yields `not_run` (never a pass)."""
    try:
        iac = [(f, k) for f in files if (k := _kind_of(f))]
    except Exception as exc:  # noqa: BLE001
        return SecurityCheck(method="iac_scan", result="not_run", total=len(files), rule_set_version=IAC_VERSION,
                             summary=f"IaC classification failed: {type(exc).__name__}: {str(exc)[:200]}")
    if not iac and not force and not _tier_at_least_t3(risk_tier):
        return None
    if not iac:
        # every changed file was classified: there is no infrastructure code to misconfigure (an empty diff examines
        # nothing ⇒ examined 0 ⇒ the platform never counts it as a pass)
        return SecurityCheck(method="iac_scan", result="passed", examined=len(files), total=len(files), rule_set_version=IAC_VERSION,
                             summary=f"no Infrastructure-as-Code in the change ({len(files)} file(s) classified)")
    findings: list[Finding] = []
    limitations: list[str] = []
    try:
        partial = 0
        for f, kind in iac:
            ns = f.new_side()
            for ln, text, added in ns:
                if not added or _comment(text, kind):
                    continue
                for rule in LINE_RULES:
                    if kind in rule.kinds and rule.pattern.search(text) and not (rule.unless and rule.unless.search(text.split("=", 1)[-1].split(":", 1)[-1])):
                        findings.append(_finding(rule.id, rule.severity, f.path, ln, rule.title, rule.rationale))
            if kind in ("terraform", "cloudformation"):
                findings += _open_ingress(f.path, kind, ns)
            if kind == "github_actions":
                findings += _unpinned_actions(f.path, ns) + _pr_target_checkout(f.path, ns)
            if kind == "kubernetes":
                findings += _secret_env_k8s(f.path, ns)
            if kind == "dockerfile":
                findings += _dockerfile_untagged(f.path, ns)
            if f.status == "added":
                if kind == "kubernetes":
                    findings += _k8s_missing_limits(f.path, f)
                elif kind == "dockerfile":
                    findings += _dockerfile_no_user(f.path, f)
                elif kind == "terraform":
                    findings += _tf_missing_encryption(f.path, f)
                elif kind == "cloudformation" and f.path.lower().endswith(".json"):
                    findings += _cfn_json_ingress(f.path, f)
            else:
                partial += 1
        if partial:
            limitations.append(f"whole-file rules (resource limits, USER, encryption flags) skipped for {partial} modified IaC file(s): only the changed hunks are visible")
        tools: list[str] = []
        if external is not None:
            ext, tools, ext_lim = run_external(external, iac)
            findings += ext
            limitations += ext_lim
    except Exception as exc:  # noqa: BLE001 - a crashing analyzer must report not_run, never a pass
        log.warning("iac_scan failed: %s", exc)
        return SecurityCheck(method="iac_scan", result="not_run", examined=0, total=len(files), rule_set_version=IAC_VERSION,
                             summary=f"IaC analyzer error: {type(exc).__name__}: {str(exc)[:200]}")
    seen: set[tuple[str, int, str]] = set()
    unique: list[Finding] = []
    for x in findings:
        if (x.file, x.line, x.rule_id) not in seen:
            seen.add((x.file, x.line, x.rule_id)); unique.append(x)
    blocking = [x for x in unique if x.severity in ("critical", "high")]
    kinds = sorted({k for _, k in iac})
    engines = ", ".join(["built-in", *tools])
    return SecurityCheck(method="iac_scan", result="failed" if blocking else "passed", examined=len(iac), total=len(files), findings=tuple(unique),
                         rule_set_version=IAC_VERSION + "".join(f"+{t}" for t in tools),
                         summary=f"{len(iac)} IaC file(s) ({', '.join(kinds)}) scanned by {engines}; {len(blocking)} critical/high, {len(unique) - len(blocking)} other",
                         limitations=("pattern rules on the changed lines (block rules read the surrounding new-side lines)", *limitations))


def iac_goal_note(paths: Sequence[str]) -> str:
    """Contract hint for builders whose ownership paths include IaC (msn_ai.agents.harness): what `iac_scan` blocks."""
    if not any(is_iac_path(p) for p in paths):
        return ""
    return ("\nInfrastructure-as-Code: your change is scanned by `iac_scan` (gate G4 from T3). Critical/high findings fail "
            "it: public buckets / ACLs, 0.0.0.0/0 ingress on admin or database ports, unencrypted storage or databases, "
            "public databases, IAM `*` actions, privileged / root / host-namespace / hostPath containers, "
            "allowPrivilegeEscalation, secrets in literals, pull_request_target checking out PR code, untrusted event "
            "data in workflow scripts. Also pin image tags and action SHAs and set container resource limits.")
