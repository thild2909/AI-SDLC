"""MSN AI SDLC local dev stack: build, start, stop, status and logs for every service as a local process.

Infrastructure (Postgres, Redis, NATS, Temporal, S3) comes from deploy/local/compose.yaml and must already be
running. Observability (optional, same compose file): `otel-collector` (OTLP :4317/:4318), `jaeger` (:16686),
`prometheus` (:9090), `grafana` (:3001); when the collector is up, every service gets OTEL_EXPORTER_OTLP_ENDPOINT
(see otel_env, MSN_DEVSTACK_OTEL=auto|on|off). Usage (from the repo root, with the uv venv):

    .venv/Scripts/python.exe tools/devstack.py build            # go build, cargo build --release, pnpm build
    .venv/Scripts/python.exe tools/devstack.py start [svc ...]  # migrate + start (dependency order) + wait healthy
    .venv/Scripts/python.exe tools/devstack.py status
    .venv/Scripts/python.exe tools/devstack.py logs <svc> [-n 80]
    .venv/Scripts/python.exe tools/devstack.py restart <svc>
    .venv/Scripts/python.exe tools/devstack.py kill <svc>       # hard kill (crash simulation, no graceful drain)
    .venv/Scripts/python.exe tools/devstack.py stop [svc ...]
    .venv/Scripts/python.exe tools/devstack.py env <svc>        # print the environment a service runs with

State lives in .devstack/: pids/<svc>.pid, logs/<svc>.log, bin/ (Go binaries), workspaces/ (harness sandboxes),
model-gateway.mock.json (gateway config: DeepSeek deployments only; the file name is historical).

Local profile (documented deviations from production):
* model-gateway runs the REAL gateway with DeepSeek deployments only (no offline mock provider); the AI service uses it
  (MSN_LLM_MODE=gateway) with the tenant's DeepSeek key from Settings → AI providers. Without a key, model calls fail
  and model-backed steps fall back to their rule twins.
  Embeddings use the deterministic hashing embedder (MSN_EMBEDDING_MODE=hashing): no embedding deployment.
* harness-runner: Docker sandbox driver (alpine/git pinned by digest; git is needed for the workspace diff) with MSN_HARNESS_ALLOW_WEAKER_ISOLATION=true
  (runc accepted for microvm profiles) and the contract-driven MockExecutor (MSN_HARNESS_ALLOW_MOCK=true,
  adapter "mock"). Set MSN_DEVSTACK_SANDBOX=fake to use the FakeDriver when Docker images are unavailable.
* Dev auth tokens (MSN_AUTH_DEV_TOKENS) for two tenants: `dev-acme` / `dev-acme-approver` (tenant acme) and
  `dev-globex` (tenant globex).
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATE = ROOT / ".devstack"
PIDS, LOGS, BIN, WS = STATE / "pids", STATE / "logs", STATE / "bin", STATE / "workspaces"
IS_WIN = os.name == "nt"
PY = str(ROOT / ".venv" / ("Scripts/python.exe" if IS_WIN else "bin/python"))
EXE = ".exe" if IS_WIN else ""

DB_URL = "postgresql://msn:msn_dev_password@localhost:15432/msn"
DEV_TOKENS = ("dev-acme=acme:ann:admin|lead|member,dev-acme-approver=acme:bob:approver|lead|member,"
              "dev-acme-viewer=acme:vic:viewer,dev-globex=globex:gus:admin|lead|member|approver")
SERVICE_TOKEN = "dev-service-token"
GATEWAY_MOCK_CONFIG = {
    # Real DeepSeek only (no offline mock provider): usable when the tenant stored a key under Settings → AI providers
    # (provider id "deepseek") or DEEPSEEK_API_KEY is set. Used by the console Workspace assistant through /v1/messages.
    "providers": [{"id": "deepseek", "kind": "deepseek", "api_base": "https://api.deepseek.com", "api_key_env": "DEEPSEEK_API_KEY"}],
    "models": {
        # DeepSeek's Anthropic-compatible endpoint, called natively (anthropic/ provider) so Claude Code's thinking,
        # tool_use and streaming pass through unchanged; the key is the tenant's stored DeepSeek credential.
        **{m: {"deployments": [{"provider": "deepseek", "model": m, "litellm_params": {
            "model": f"anthropic/{m}", "api_base": "https://api.deepseek.com/anthropic"}}]}
           for m in ("deepseek-flash", "deepseek-v4-pro")},
    },
    # AI-service tiers (spec drafting, architecture, planning, verification) use the tenant's DeepSeek key
    # (Settings → AI providers). No embedding tier: devstack embeds with MSN_EMBEDDING_MODE=hashing.
    "tiers": {"msn-fast": ["deepseek-flash"], "msn-balanced": ["deepseek-flash"],
              "msn-frontier": ["deepseek-v4-pro", "deepseek-flash"], "msn-local": ["deepseek-flash"]},
    # agent CLIs in the sandbox ask for claude-* names (harness router); the tier decides the real model
    "model_aliases": {"claude-opus-*": "msn-frontier", "claude-haiku-*": "msn-fast", "claude-*": "msn-balanced", "gpt-*": "msn-balanced"},
    "allow_unknown_tenants": True,
}


@dataclass
class Svc:
    name: str
    cmd: list[str]
    cwd: Path
    env: dict[str, str]
    health: list[str]                 # "http://…" (2xx) | "grpc://host:port[/service]" | "tcp://host:port"
    deps: list[str] = field(default_factory=list)
    timeout: float = 120.0


AGENT_ADAPTER = "mock"
AGENT_IMAGE_FILE = STATE / "agent-image.txt"   # written by `devstack.py sandbox` (registry ref@sha256 digest)
SANDBOX_NETWORK, EGRESS_CONTAINER, REGISTRY_CONTAINER, REGISTRY_PORT = "msn-sandbox", "msn-egress", "msn-registry", "5005"
# Egress: the per-sandbox egress + credential proxy (harness-runner cmd/egress-proxy; guard-decided, per-sandbox
# registration, TLS interception CA) is the default; tinyproxy (static allowlist) is an opt-in fallback:
# `devstack.py sandbox --egress tinyproxy`. The chosen mode is persisted for the harness env.
EGRESS_PROXY_CONTAINER, EGRESS_ADMIN_PORT = "msn-egress-proxy", "3129"
EGRESS_ADMIN_TOKEN = "dev-egress-admin-token"
EGRESS_MODE_FILE = STATE / "egress-mode.txt"
EGRESS_CA_DIR = STATE / "egress-ca"            # bind-mounted into the proxy (CA generated there: ca.pem / ca-key.pem)
EGRESS_MODES = ("proxy", "tinyproxy")


def _egress_mode() -> str:
    """`proxy` (default) | `tinyproxy` (fallback), as chosen by the last `devstack.py sandbox`; MSN_DEVSTACK_EGRESS overrides."""
    m = os.environ.get("MSN_DEVSTACK_EGRESS", "").strip().lower()
    if not m and EGRESS_MODE_FILE.exists():
        m = EGRESS_MODE_FILE.read_text(encoding="utf-8").strip().lower()
    return m if m in EGRESS_MODES else "proxy"


def egress_harness_env(mode: str) -> dict[str, str]:
    """Harness env for the sandbox egress path of `mode`."""
    if mode == "tinyproxy":
        return {"MSN_HARNESS_EGRESS_PROXY_URL": f"http://{EGRESS_CONTAINER}:3128"}
    return {
        "MSN_HARNESS_EGRESS_PROXY_URL": f"http://{EGRESS_PROXY_CONTAINER}:3128",
        "MSN_HARNESS_EGRESS_ADMIN_URL": f"http://127.0.0.1:{EGRESS_ADMIN_PORT}",
        "MSN_HARNESS_EGRESS_ADMIN_TOKEN": EGRESS_ADMIN_TOKEN,
        "MSN_HARNESS_EGRESS_CA_FILE": str(EGRESS_CA_DIR / "ca.pem"),
    }


def egress_proxy_run_args() -> list[str]:
    """`docker run` arguments of the egress proxy container (guard + harness endpoints reached via host.docker.internal)."""
    return [
        "run", "-d", "--name", EGRESS_PROXY_CONTAINER, "--restart", "unless-stopped", "--network", "bridge",
        "--add-host", "host.docker.internal:host-gateway",
        "-e", "MSN_GUARD_GRPC_ADDR=host.docker.internal:50091",
        "-e", f"MSN_EGRESS_ADMIN_TOKEN={EGRESS_ADMIN_TOKEN}",
        "-e", "MSN_EGRESS_CA_DIR=/var/lib/msn-egress",
        # harness endpoints sandboxes must reach: model relay (gateway) and the hook endpoint
        "-e", "MSN_EGRESS_INFRA_HOSTS=host.docker.internal:4000,host.docker.internal:8461",
        "-v", f"{EGRESS_CA_DIR}:/var/lib/msn-egress",
        "-p", f"127.0.0.1:{EGRESS_ADMIN_PORT}:3129",
        "msn/egress-proxy:dev",
    ]


def _agent_image() -> str:
    """The real agent sandbox image (Claude Code CLI + toolchains + hook shim), when `devstack.py sandbox` built it."""
    if AGENT_IMAGE_FILE.exists():
        ref = AGENT_IMAGE_FILE.read_text(encoding="utf-8").strip()
        if "@sha256:" in ref:
            return ref
    return ""


def _sandbox_image() -> str:
    """Agent image when built (real execution); else alpine/git pinned by digest (mock adapter: the harness only needs
    `git` in the sandbox for the workspace diff)."""
    if _agent_image():
        return _agent_image()
    try:
        out = subprocess.run(["docker", "inspect", "--format", "{{index .RepoDigests 0}}", "alpine/git:latest"],
                             capture_output=True, text=True, timeout=20)
        if out.returncode == 0 and "@sha256:" in out.stdout:
            return out.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


HARNESS_PORT_FILE = STATE / "harness.port"


OTEL_COLLECTOR = "http://localhost:4318"  # deploy/local/compose.yaml `otel-collector` (OTLP/HTTP)


def otel_env() -> dict[str, str]:
    """Tracing for every service through the local OpenTelemetry Collector (→ Jaeger :16686, span metrics → Prometheus).
    MSN_DEVSTACK_OTEL=auto (default: on when the collector answers on localhost:4318) | on | off. An explicit
    OTEL_EXPORTER_OTLP_ENDPOINT in the caller's environment is inherited by the services and wins."""
    mode = os.environ.get("MSN_DEVSTACK_OTEL", "auto").lower()
    if mode == "off" or os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
        return {}
    if mode != "on":
        try:
            with socket.create_connection(("localhost", 4318), timeout=0.5):
                pass
        except OSError:
            return {}
    return {"OTEL_EXPORTER_OTLP_ENDPOINT": OTEL_COLLECTOR, "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
            "OTEL_RESOURCE_ATTRIBUTES": "deployment.environment=local"}


def harness_port() -> str:
    """The harness-runner gRPC port, shared by every service that dials it (platform, ai). Order: MSN_DEVSTACK_HARNESS_PORT,
    else the port the RUNNING harness-runner was started on (.devstack/harness.port, written at start), else 50061.
    Without the remembered port, restarting one service without the override (e.g. `restart platform`) pointed it at
    50061 while the runner listened elsewhere → /harness "ECONNREFUSED :50061"."""
    env = os.environ.get("MSN_DEVSTACK_HARNESS_PORT")
    if env:
        return env
    if HARNESS_PORT_FILE.exists() and pid_of("harness-runner") is not None:
        remembered = HARNESS_PORT_FILE.read_text(encoding="utf-8").strip()
        if remembered.isdigit():
            return remembered
    return "50061"


def services() -> dict[str, Svc]:
    global AGENT_ADAPTER
    AGENT_ADAPTER = os.environ.get("MSN_DEVSTACK_ADAPTER") or ("claude-code" if _agent_image() and os.environ.get("MSN_DEVSTACK_SANDBOX", "docker") == "docker" else "mock")
    common = {"MSN_ENV": "local", "MSN_DATABASE_URL": DB_URL, "PYTHONUNBUFFERED": "1", "NO_COLOR": "1", **otel_env()}
    sandbox = os.environ.get("MSN_DEVSTACK_SANDBOX", "docker")
    # override when 50061 is taken (on Windows an editor/IDE can hold it as an ephemeral port); remembered while running
    hport = harness_port()
    harness_env = {
        **common, "MSN_HARNESS_PORT": hport, "MSN_HARNESS_METRICS_PORT": "9465", "MSN_HARNESS_HOOK_PORT": "8461",
        "MSN_PLATFORM_GRPC_ADDR": "localhost:50071", "MSN_TOOL_GATEWAY_GRPC_ADDR": "localhost:50081",
        "MSN_GUARD_GRPC_ADDR": "localhost:50091", "MSN_AI_GRPC_ADDR": "localhost:50051",
        "MSN_HARNESS_ALLOW_MOCK": "true", "MSN_HARNESS_MOCK_SCRIPT": "contract",
        # real agents (Claude Code in the sandbox, models through the gateway relay) once the agent image exists;
        # MSN_DEVSTACK_ADAPTER=mock forces the offline contract mock
        "MSN_HARNESS_DEFAULT_ADAPTER": AGENT_ADAPTER,
        "MSN_HARNESS_SANDBOX_DRIVER": sandbox, "MSN_HARNESS_ALLOW_WEAKER_ISOLATION": "true",
        "MSN_HARNESS_WORKSPACE_ROOT": str(WS), "MSN_HARNESS_WORKSPACE_GIT_INIT": "true",
        # per-work-item integration repo: dependants/verifier start from upstream results (no repo_ref clone locally)
        "MSN_HARNESS_SCM": "true",
        "MSN_HARNESS_ATTESTATION_KEY": "devstack-attestation-key-0001",
        # each dev-build sandbox may use up to 8 GB: 3 concurrent sessions keep a 16 GB dev machine responsive
        "MSN_HARNESS_MAX_SESSIONS": "3", "MSN_HARNESS_SHUTDOWN_GRACE": "20s", "MSN_HARNESS_INTERRUPT_GRACE": "5s",
    }
    if AGENT_ADAPTER != "mock":
        # role → output_schema (claim schema check + design/report artifact capture for the SDLC deliverables). The
        # offline contract mock answers with a plain-text claim, so it stays without schemas.
        harness_env["MSN_HARNESS_AGENT_ROLES_DIR"] = str(ROOT / "agents" / "roles")
    if _agent_image() and sandbox == "docker":
        harness_env.update({
            # sandboxes sit on an internal network; the egress proxy is the only way out (allowlist: gateway, hooks,
            # package registries — tools/sandbox/allowlist)
            "MSN_HARNESS_PROXY_NETWORK": SANDBOX_NETWORK, **egress_harness_env(_egress_mode()),
            "MSN_HARNESS_HOOK_PUBLIC_URL": "http://host.docker.internal:8461", "MSN_HARNESS_PULL_IMAGES": "false",
            # model relay: short-lived gateway session tokens per session (no provider key in the sandbox)
            "MSN_HARNESS_MODEL_GATEWAY_URL": "http://localhost:4000", "MSN_HARNESS_MODEL_GATEWAY_TOKEN": "dev-token-harness",
            "MSN_HARNESS_MODEL_RELAY_URL": "http://host.docker.internal:4000",
            # relayed turns are priced at the provider behind the gateway (DeepSeek v4-pro list price, USD / 1M tokens:
            # input, cached input, output) — not at the Anthropic price Claude Code reports
            "MSN_HARNESS_CLAUDE_PRICE": "0.66,0.022,1.98",
            # a pre-tool hook that needs an approval waits inline (autopilot decides SE0–SE1 within seconds) instead of
            # pausing the session; the image's PreToolUse hook timeout (660s) outlasts this wait
            "MSN_HARNESS_NATIVE_APPROVAL_WAIT": "10m",
        })
    img = _sandbox_image() if sandbox == "docker" else ""
    if img:
        for prof in ("READONLY_ANALYSIS", "DEV_BUILD", "BROWSER_QA", "DEPLOY_RUNNER"):
            harness_env[f"MSN_HARNESS_IMAGE_{prof}"] = img
    return {
        "guard": Svc("guard", [str(ROOT / "services/execution-plane/guard/target/release" / f"msn-guard{EXE}")], ROOT / "services/execution-plane/guard",
                     {**common, "MSN_GUARD_PORT": "50091", "MSN_GUARD_HOST": "127.0.0.1"},
                     ["grpc://localhost:50091/msn.guard.v1.GuardService"]),
        "model-gateway": Svc("model-gateway", [PY, "-m", "msn_model_gateway"], ROOT,
                             {**common, "MSN_MODEL_GATEWAY_PORT": "4000", "MSN_MODEL_GATEWAY_HOST": "127.0.0.1",
                              "MSN_MODEL_GATEWAY_CONFIG_FILE": str(STATE / "model-gateway.mock.json"),
                              "MSN_MODEL_GATEWAY_SERVICE_TOKENS": "ai:dev-token,harness:dev-token-harness,console:dev-token-console",
                              "MSN_GUARD_ADDR": "localhost:50091"},
                             ["http://localhost:4000/readyz"], ["guard"]),
        "platform": Svc("platform", ["node", str(ROOT / "services/control-plane/platform/dist/main.js")], ROOT / "services/control-plane/platform",
                        {**common, "MSN_PLATFORM_HTTP_PORT": "8080", "MSN_PLATFORM_GRPC_PORT": "50071",
                         "MSN_AUTH_DEV_TOKENS": DEV_TOKENS, "MSN_SERVICE_TOKEN": SERVICE_TOKEN,
                         "MSN_GUARD_ADDR": "localhost:50091", "MSN_ORCHESTRATOR_ADDR": "localhost:50101", "MSN_HARNESS_ADDR": f"localhost:{hport}",
                         "MSN_GRPC_CLIENT_DEADLINE_MS": "10000", "MSN_INBOX_SWEEP_INTERVAL_MS": "15000",
                         "MSN_SHUTDOWN_DRAIN_MS": "1000", "MSN_PROTO_DIR": str(ROOT / "api" / "proto")},
                        ["http://localhost:8080/readyz", "tcp://localhost:50071"], ["guard"]),
        "tool-gateway": Svc("tool-gateway", ["node", str(ROOT / "services/control-plane/tool-gateway/dist/main.js")],
                            ROOT / "services/control-plane/tool-gateway",
                            {**common, "MSN_TOOL_GATEWAY_PORT": "50081", "MSN_TOOL_GATEWAY_HTTP_PORT": "8081",
                             "MSN_POLICY_ADDR": "localhost:50071", "MSN_GUARD_ADDR": "localhost:50091",
                             "MSN_GH_CLI_ENABLED": "false"},
                            ["http://localhost:8081/readyz", "grpc://localhost:50081"], ["platform", "guard"]),
        "ai": Svc("ai", [PY, "-m", "msn_ai"], ROOT,
                  {**common, "MSN_GRPC_PORT": "50051", "MSN_HTTP_PORT": "8090", "MSN_LLM_MODE": "gateway",
                   "MSN_MODEL_GATEWAY_URL": "http://localhost:4000", "MSN_MODEL_GATEWAY_TOKEN": "dev-token",
                   "MSN_EMBEDDING_MODE": "hashing", "MSN_HARNESS_ADDR": f"localhost:{hport}",
                   "MSN_PLATFORM_ADDR": "localhost:50071", "MSN_GUARD_ADDR": "localhost:50091",
                   # console sessions / API tokens on the AI admin API are resolved by the platform (/v1/auth/me)
                   "MSN_PLATFORM_URL": "http://localhost:8080",
                   "MSN_AGENT_BUILDER_ADAPTER": AGENT_ADAPTER, "MSN_AGENT_VERIFIER_ADAPTER": AGENT_ADAPTER,  # one vendor in the dev stack
                   "MSN_AUTH_DEV_TOKENS": DEV_TOKENS, "MSN_SERVICE_TOKEN": SERVICE_TOKEN},
                  ["http://localhost:8090/healthz", "grpc://localhost:50051/msn.ai.v1.AgentGraphService"],
                  ["model-gateway"], timeout=180),
        "harness-runner": Svc("harness-runner", [str(BIN / f"harness-runner{EXE}")], ROOT / "services/execution-plane/harness-runner",
                              harness_env, ["http://localhost:9465/readyz", f"grpc://localhost:{hport}"],
                              ["platform", "tool-gateway", "guard", "ai"]),
        "orchestrator": Svc("orchestrator", [str(BIN / f"orchestrator{EXE}"), "all"], ROOT / "services/control-plane/orchestrator",
                            {**common, "MSN_ORCHESTRATOR_PORT": "50101", "MSN_ORCHESTRATOR_METRICS_PORT": "9464",
                             "MSN_TEMPORAL_ADDRESS": "localhost:7233", "MSN_AI_ADDR": "localhost:50051",
                             "MSN_PLATFORM_ADDR": "localhost:50071", "MSN_WI_GRAPH_POLL_INTERVAL": "2s",
                             "MSN_ORCHESTRATOR_CALL_TIMEOUT": "600s",  # LLM-backed AI calls (PlanWork, DraftSpec) take minutes on a real model
                             # publishes a finished work item's result (harness PublishResult → wi/<id> branch + diff)
                             "MSN_HARNESS_ADDR": f"localhost:{harness_port()}"},
                            ["http://localhost:9464/readyz", "grpc://localhost:50101"], ["platform", "ai"]),
    }


ORDER = ["guard", "model-gateway", "platform", "tool-gateway", "ai", "harness-runner", "orchestrator"]


# ---------------------------------------------------------------------------------------------- process helpers
def _pidfile(name: str) -> Path:
    return PIDS / f"{name}.pid"


def pid_of(name: str) -> int | None:
    f = _pidfile(name)
    if not f.exists():
        return None
    try:
        pid = int(f.read_text().strip())
    except ValueError:
        return None
    return pid if alive(pid) else None


def alive(pid: int) -> bool:
    if IS_WIN:
        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH", "/FO", "CSV"], capture_output=True, text=True)
        return f'"{pid}"' in out.stdout
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _kill(pid: int, hard: bool) -> None:
    if IS_WIN:
        # /T: whole tree; without /F Windows sends WM_CLOSE (console apps ignore it) — try CTRL_BREAK first
        if not hard:
            try:
                os.kill(pid, signal.CTRL_BREAK_EVENT)  # type: ignore[attr-defined]
                return
            except OSError:
                pass
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
    else:
        try:
            os.killpg(pid, signal.SIGKILL if hard else signal.SIGTERM)
        except OSError:
            pass


def check(url: str, timeout: float = 2.0) -> bool:
    try:
        if url.startswith("http"):
            with urllib.request.urlopen(url, timeout=timeout) as r:  # noqa: S310 - local health URLs only
                return 200 <= r.status < 300
        if url.startswith("tcp://"):
            host, port = url[6:].split(":")
            with socket.create_connection((host, int(port)), timeout=timeout):
                return True
        if url.startswith("grpc://"):
            import grpc
            from grpc_health.v1 import health_pb2, health_pb2_grpc

            rest = url[7:]
            addr, _, svc = rest.partition("/")
            with grpc.insecure_channel(addr) as ch:
                r = health_pb2_grpc.HealthStub(ch).Check(health_pb2.HealthCheckRequest(service=svc), timeout=timeout)
                return r.status == health_pb2.HealthCheckResponse.SERVING
    except Exception:  # noqa: BLE001 - not healthy yet
        return False
    return False


def healthy(s: Svc) -> bool:
    return all(check(u) for u in s.health)


def wait_healthy(s: Svc, pid: int) -> bool:
    deadline = time.time() + s.timeout
    while time.time() < deadline:
        if healthy(s):
            return True
        if not alive(pid):
            return False
        time.sleep(1.0)
    return False


def tail(name: str, n: int = 40) -> str:
    f = LOGS / f"{name}.log"
    if not f.exists():
        return "(no log)"
    lines = f.read_text(encoding="utf-8", errors="replace").splitlines()
    return "\n".join(lines[-n:])


# ---------------------------------------------------------------------------------------------- commands
def ensure_dirs() -> None:
    for d in (PIDS, LOGS, BIN, WS):
        d.mkdir(parents=True, exist_ok=True)
    (STATE / "model-gateway.mock.json").write_text(json.dumps(GATEWAY_MOCK_CONFIG, indent=2), encoding="utf-8")


def run(cmd: list[str], cwd: Path, env: dict[str, str] | None = None) -> None:
    print(f"$ {' '.join(cmd)}   (in {cwd.relative_to(ROOT) if cwd != ROOT else '.'})", flush=True)
    r = subprocess.run(cmd, cwd=cwd, env={**os.environ, **(env or {})})
    if r.returncode != 0:
        raise SystemExit(f"build step failed ({r.returncode}): {' '.join(cmd)}")


def cmd_build(_: argparse.Namespace) -> None:
    ensure_dirs()
    go = shutil.which("go") or r"C:\Program Files\Go\bin\go.exe"
    cargo = shutil.which("cargo") or str(Path.home() / ".cargo/bin/cargo")
    pnpm = shutil.which("pnpm") or "pnpm"
    run([go, "build", "-o", str(BIN / f"harness-runner{EXE}"), "./cmd/harness-runner"], ROOT / "services/execution-plane/harness-runner")
    run([go, "build", "-o", str(BIN / f"orchestrator{EXE}"), "./cmd/orchestrator"], ROOT / "services/control-plane/orchestrator")
    run([cargo, "build", "--release"], ROOT / "services/execution-plane/guard")
    run([pnpm, "--filter", "@msn/platform", "build"], ROOT, )
    run([pnpm, "--filter", "@msn/tool-gateway", "build"], ROOT)
    print("build ok")


def migrate() -> None:
    r = subprocess.run([PY, str(ROOT / "tools/migrate.py")], cwd=ROOT, capture_output=True, text=True)
    print(r.stdout.strip() or r.stderr.strip())
    if r.returncode != 0:
        raise SystemExit("migrations failed")


def start_one(s: Svc) -> bool:
    pid = pid_of(s.name)
    if pid is not None and healthy(s):
        print(f"  {s.name:15} already running (pid {pid})")
        return True
    if pid is not None:
        _kill(pid, hard=True)
    log = open(LOGS / f"{s.name}.log", "ab")  # noqa: SIM115 - handed to the child
    log.write(f"\n===== devstack start {time.strftime('%Y-%m-%d %H:%M:%S')} =====\n".encode())
    log.flush()
    env = {**os.environ, **s.env}
    kw: dict = {"cwd": s.cwd, "env": env, "stdout": log, "stderr": subprocess.STDOUT, "stdin": subprocess.DEVNULL}
    if IS_WIN:
        kw["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | 0x08000000  # CREATE_NO_WINDOW
    else:
        kw["start_new_session"] = True
    p = subprocess.Popen(s.cmd, **kw)
    _pidfile(s.name).write_text(str(p.pid))
    if s.name == "harness-runner":
        HARNESS_PORT_FILE.write_text(s.env["MSN_HARNESS_PORT"], encoding="utf-8")
    t0 = time.time()
    ok = wait_healthy(s, p.pid)
    print(f"  {s.name:15} {'healthy' if ok else 'FAILED'} (pid {p.pid}, {time.time() - t0:.1f}s)", flush=True)
    if not ok:
        print(tail(s.name, 30))
    return ok


def _selected(names: list[str]) -> list[str]:
    if not names:
        return ORDER
    bad = [n for n in names if n not in ORDER]
    if bad:
        raise SystemExit(f"unknown service(s): {', '.join(bad)} (known: {', '.join(ORDER)})")
    return [n for n in ORDER if n in names]


def cmd_start(a: argparse.Namespace) -> None:
    ensure_dirs()
    if not a.no_migrate:
        migrate()
    svcs = services()
    for n in _selected(a.services):
        if not start_one(svcs[n]):
            raise SystemExit(f"{n} did not become healthy; see .devstack/logs/{n}.log")
    print("stack up")


def stop_one(name: str, hard: bool = False, grace: float = 10.0) -> None:
    pid = pid_of(name)
    if pid is None:
        _pidfile(name).unlink(missing_ok=True)
        return
    _kill(pid, hard)
    deadline = time.time() + (0 if hard else grace)
    while time.time() < deadline and alive(pid):
        time.sleep(0.5)
    if alive(pid):
        _kill(pid, hard=True)
    _pidfile(name).unlink(missing_ok=True)
    print(f"  {name:15} stopped{' (killed)' if hard else ''}")


def cmd_stop(a: argparse.Namespace) -> None:
    for n in reversed(_selected(a.services)):
        stop_one(n, hard=a.hard)


def cmd_kill(a: argparse.Namespace) -> None:
    for n in _selected(a.services):
        stop_one(n, hard=True)


def cmd_restart(a: argparse.Namespace) -> None:
    ensure_dirs()  # rewrites the gateway config, so `restart model-gateway` picks up routing changes
    svcs = services()
    for n in _selected(a.services):
        stop_one(n, hard=a.hard)
        if not start_one(svcs[n]):
            raise SystemExit(f"{n} did not become healthy")


def _docker(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    r = subprocess.run(["docker", *args], capture_output=True, text=True)
    if check and r.returncode != 0:
        raise SystemExit(f"docker {' '.join(args[:3])}: {r.stderr.strip()[-500:]}")
    return r


def cmd_sandbox(a: argparse.Namespace) -> None:
    """Build the real agent sandbox (idempotent): hook shim (linux), agent image (Claude Code CLI + toolchains), egress
    proxy, internal sandbox network and a local registry (images must be pinned by sha256 repo digest)."""
    ensure_dirs()
    sb = ROOT / "tools" / "sandbox"
    hr = ROOT / "services/execution-plane/harness-runner"
    go = shutil.which("go") or str(Path.home() / "sdk/go/bin" / f"go{EXE}")
    env = {**os.environ, "GOOS": "linux", "GOARCH": "amd64", "CGO_ENABLED": "0"}
    run([go, "build", "-o", str(sb / "hook-shim"), "./cmd/hook-shim"], hr, env)
    out = subprocess.run([go, "run", "./cmd/hook-shim", "--print-settings", "--profile", "standard", "--pre-tool-timeout", "660"], cwd=hr, capture_output=True, text=True, check=True)
    (sb / "managed-settings.json").write_text(out.stdout, encoding="utf-8")
    print("building images ...", flush=True)
    _docker("build", "-q", "-f", str(sb / "Dockerfile.agent"), "-t", "msn/agent-sandbox:dev", str(sb))
    mode = getattr(a, "egress", "proxy") or "proxy"
    if mode == "tinyproxy":  # fallback: static allowlist (tools/sandbox/allowlist), no per-sandbox enforcement
        _docker("build", "-q", "-f", str(sb / "Dockerfile.egress"), "-t", "msn/egress-tinyproxy:dev", str(sb))
    else:  # build context = repo root (Go module + contracts)
        _docker("build", "-q", "-f", str(sb / "Dockerfile.egress-proxy"), "-t", "msn/egress-proxy:dev", str(ROOT))
    if _docker("network", "inspect", SANDBOX_NETWORK, check=False).returncode != 0:
        _docker("network", "create", "--internal", SANDBOX_NETWORK)
    if _docker("inspect", REGISTRY_CONTAINER, check=False).returncode != 0:
        _docker("run", "-d", "--name", REGISTRY_CONTAINER, "--restart", "unless-stopped", "-p", f"127.0.0.1:{REGISTRY_PORT}:5000", "registry:2")
    _docker("rm", "-f", EGRESS_CONTAINER, check=False)
    _docker("rm", "-f", EGRESS_PROXY_CONTAINER, check=False)
    if mode == "tinyproxy":
        _docker("run", "-d", "--name", EGRESS_CONTAINER, "--restart", "unless-stopped", "--network", "bridge", "msn/egress-tinyproxy:dev")
        _docker("network", "connect", SANDBOX_NETWORK, EGRESS_CONTAINER)
    else:
        EGRESS_CA_DIR.mkdir(parents=True, exist_ok=True)
        _docker(*egress_proxy_run_args())
        _docker("network", "connect", SANDBOX_NETWORK, EGRESS_PROXY_CONTAINER)
    EGRESS_MODE_FILE.write_text(mode, encoding="utf-8")
    print(f"egress: {mode} ({EGRESS_PROXY_CONTAINER if mode == 'proxy' else EGRESS_CONTAINER})")
    tag = f"localhost:{REGISTRY_PORT}/msn/agent-sandbox:dev"
    _docker("tag", "msn/agent-sandbox:dev", tag)
    _docker("push", tag)
    digests = json.loads(_docker("inspect", "--format", "{{json .RepoDigests}}", tag).stdout)
    ref = next((d for d in digests if d.startswith(f"localhost:{REGISTRY_PORT}/")), "")
    if not ref:
        raise SystemExit("agent image has no registry digest")
    AGENT_IMAGE_FILE.write_text(ref, encoding="utf-8")
    print(f"agent sandbox image: {ref}")
    print("restart harness-runner to use it (adapter claude-code, model relay via the gateway)")


def cmd_status(_: argparse.Namespace) -> None:
    svcs = services()
    print(f"harness gRPC port: {harness_port()}")
    for n in ORDER:
        pid = pid_of(n)
        h = healthy(svcs[n]) if pid else False
        print(f"{n:15} {'up' if pid else 'down':5} pid={pid or '-':<7} healthy={h}  {' '.join(svcs[n].health)}")


def cmd_logs(a: argparse.Namespace) -> None:
    print(tail(a.service, a.n))


def cmd_env(a: argparse.Namespace) -> None:
    s = services()[a.service]
    for k, v in sorted(s.env.items()):
        print(f"{k}={v}")
    print("# cmd:", " ".join(s.cmd))


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("build").set_defaults(fn=cmd_build)
    p = sub.add_parser("start")
    p.add_argument("services", nargs="*")
    p.add_argument("--no-migrate", action="store_true")
    p.set_defaults(fn=cmd_start)
    for name, fn in (("stop", cmd_stop), ("restart", cmd_restart)):
        p = sub.add_parser(name)
        p.add_argument("services", nargs="*")
        p.add_argument("--hard", action="store_true")
        p.set_defaults(fn=fn)
    p = sub.add_parser("kill")
    p.add_argument("services", nargs="+")
    p.set_defaults(fn=cmd_kill)
    sub.add_parser("status").set_defaults(fn=cmd_status)
    p = sub.add_parser("sandbox", help="build the real agent sandbox (image, egress proxy, network, registry)")
    p.add_argument("--egress", choices=EGRESS_MODES, default="proxy",
                   help="proxy = guard-decided per-sandbox egress proxy (default); tinyproxy = static allowlist fallback")
    p.set_defaults(fn=cmd_sandbox)
    p = sub.add_parser("logs")
    p.add_argument("service", choices=ORDER)
    p.add_argument("-n", type=int, default=80)
    p.set_defaults(fn=cmd_logs)
    p = sub.add_parser("env")
    p.add_argument("service", choices=ORDER)
    p.set_defaults(fn=cmd_env)
    a = ap.parse_args(argv)
    a.fn(a)


if __name__ == "__main__":
    main()
