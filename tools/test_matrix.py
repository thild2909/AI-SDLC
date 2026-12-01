"""Run every service's test suite and write docs/test-report.md (+ docs/test-report.json).

    .venv/Scripts/python.exe tools/test_matrix.py              # all suites (integration suites need docker compose)
    .venv/Scripts/python.exe tools/test_matrix.py --only go    # filter by language/name substring
    .venv/Scripts/python.exe tools/test_matrix.py --e2e        # also run tests/e2e (needs tools/devstack.py start)

Counts come from each runner's own summary (go test -json events, cargo "test result:" lines, pytest and vitest
summary lines). A suite "passes" when its runner exits 0 and reports no failures.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PY = str(ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python"))
GO = shutil.which("go") or r"C:\Program Files\Go\bin\go.exe"
CARGO = shutil.which("cargo") or str(Path.home() / ".cargo/bin/cargo")
PNPM = shutil.which("pnpm") or "pnpm"


@dataclass
class Suite:
    lang: str
    name: str
    cmd: list[str]
    cwd: Path
    kind: str  # go | cargo | pytest | vitest
    env: dict[str, str] = field(default_factory=dict)
    timeout: int = 3600


@dataclass
class Result:
    lang: str
    name: str
    command: str
    exit_code: int
    passed: int = 0
    failed: int = 0
    skipped: int = 0
    duration_s: float = 0.0
    failures: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return self.exit_code == 0 and self.failed == 0


def suites(e2e: bool) -> list[Suite]:
    s = [
        Suite("Go", "orchestrator unit", [GO, "test", "-json", "-count=1", "./..."], ROOT / "services/control-plane/orchestrator", "go"),
        Suite("Go", "orchestrator integration (Temporal)", [GO, "test", "-json", "-count=1", "-tags", "integration", "./..."],
              ROOT / "services/control-plane/orchestrator", "go"),
        Suite("Go", "harness-runner unit", [GO, "test", "-json", "-count=1", "./..."], ROOT / "services/execution-plane/harness-runner", "go"),
        Suite("Go", "harness-runner integration (Postgres+Docker)",
              [GO, "test", "-json", "-count=1", "-tags", "integration", "./..."], ROOT / "services/execution-plane/harness-runner", "go"),
        Suite("Rust", "guard (cargo test)", [CARGO, "test"], ROOT / "services/execution-plane/guard", "cargo"),
        Suite("TypeScript", "platform (vitest, unit + *.int)", [PNPM, "--filter", "@msn/platform", "test"], ROOT, "vitest"),
        Suite("TypeScript", "tool-gateway (vitest, unit + *.int)", [PNPM, "--filter", "@msn/tool-gateway", "test"], ROOT, "vitest"),
        Suite("TypeScript", "console (vitest)", [PNPM, "--filter", "@msn/console", "test"], ROOT, "vitest"),
        Suite("Python", "ai (offline)", [PY, "-m", "pytest", "services/intelligence/ai/tests", "-q", "-m", "not integration", "-p", "no:cacheprovider"],
              ROOT, "pytest"),
        Suite("Python", "ai integration", [PY, "-m", "pytest", "services/intelligence/ai/tests", "-q", "-m", "integration", "-p", "no:cacheprovider"],
              ROOT, "pytest"),
        Suite("Python", "model-gateway (offline)", [PY, "-m", "pytest", "services/intelligence/model-gateway", "-q", "-m", "not integration",
                                                    "-p", "no:cacheprovider"], ROOT, "pytest"),
        Suite("Python", "model-gateway integration", [PY, "-m", "pytest", "services/intelligence/model-gateway", "-q", "-m", "integration",
                                                      "-p", "no:cacheprovider"], ROOT, "pytest"),
    ]
    if e2e:
        s.append(Suite("Python", "E2E (tests/e2e, live dev stack)", [PY, "-m", "pytest", "tests/e2e", "-m", "e2e", "-v", "-p", "no:cacheprovider"],
                       ROOT, "pytest", timeout=7200))
    return s


def parse(kind: str, out: str, r: Result) -> None:
    if kind == "go":
        seen: dict[tuple[str, str], str] = {}
        for line in out.splitlines():
            if not line.startswith("{"):
                continue
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("Test") and ev.get("Action") in ("pass", "fail", "skip"):
                seen[(ev.get("Package", ""), ev["Test"])] = ev["Action"]
            elif not ev.get("Test") and ev.get("Action") == "fail":
                r.failures.append(f"package {ev.get('Package')} failed")
        top = {k: v for k, v in seen.items() if "/" not in k[1]}  # count top-level tests, not subtests
        r.passed = sum(v == "pass" for v in top.values())
        r.failed = sum(v == "fail" for v in top.values())
        r.skipped = sum(v == "skip" for v in top.values())
        r.failures += [f"{p} {t}" for (p, t), v in top.items() if v == "fail"]
    elif kind == "cargo":
        for m in re.finditer(r"test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored", out):
            r.passed += int(m.group(1))
            r.failed += int(m.group(2))
            r.skipped += int(m.group(3))
        r.failures += re.findall(r"^---- (\S+) stdout ----", out, re.M)
    elif kind == "pytest":
        tail = out.strip().splitlines()[-1:] or [""]
        line = next((x for x in reversed(out.splitlines()) if re.search(r"\d+ (passed|failed|skipped|deselected|error)", x)), tail[0])
        for n, what in re.findall(r"(\d+) (passed|failed|skipped|errors?|xfailed|xpassed)", line):
            if what == "passed" or what == "xpassed":
                r.passed += int(n)
            elif what in ("failed", "error", "errors"):
                r.failed += int(n)
            else:
                r.skipped += int(n)
        r.failures += re.findall(r"^(?:FAILED|ERROR) (\S+)", out, re.M)
    elif kind == "vitest":
        m = re.search(r"Tests\s+(.*?)\(\d+\)", re.sub(r"\x1b\[[0-9;]*m", "", out))
        if m:
            for n, what in re.findall(r"(\d+) (passed|failed|skipped|todo)", m.group(1)):
                if what == "passed":
                    r.passed += int(n)
                elif what == "failed":
                    r.failed += int(n)
                else:
                    r.skipped += int(n)
        r.failures += re.findall(r"FAIL\s+(\S+.*?)$", re.sub(r"\x1b\[[0-9;]*m", "", out), re.M)[:20]


def run(s: Suite, logdir: Path) -> Result:
    print(f"== {s.lang}: {s.name}", flush=True)
    env = {**os.environ, "NO_COLOR": "1", "FORCE_COLOR": "0", **s.env}
    if s.lang == "Go":
        env["PATH"] = env.get("PATH", "") + os.pathsep + str(Path(GO).parent)
    t0 = time.time()
    try:
        p = subprocess.run(s.cmd, cwd=s.cwd, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=s.timeout)
        out, code = p.stdout + "\n" + p.stderr, p.returncode
    except subprocess.TimeoutExpired as e:
        out, code = f"{e.stdout or ''}\n{e.stderr or ''}\nTIMEOUT after {s.timeout}s", 124
    r = Result(s.lang, s.name, " ".join(re.sub(r"\.(exe|cmd)$", "", Path(c).name, flags=re.I) if i == 0 else c for i, c in enumerate(s.cmd)) +
               (f"   (in {s.cwd.relative_to(ROOT)})" if s.cwd != ROOT else ""), code, duration_s=round(time.time() - t0, 1))
    parse(s.kind, out, r)
    (logdir / f"{re.sub(r'[^a-z0-9]+', '-', (s.lang + '-' + s.name).lower()).strip('-')}.log").write_text(out, encoding="utf-8")
    print(f"   exit={code} passed={r.passed} failed={r.failed} skipped={r.skipped} ({r.duration_s}s)", flush=True)
    return r


def write_report(results: list[Result], path: Path) -> None:
    tot = {k: sum(getattr(r, k) for r in results) for k in ("passed", "failed", "skipped")}
    lines = [
        "# Test report", "",
        f"Generated {time.strftime('%Y-%m-%d %H:%M:%S %Z')} by `tools/test_matrix.py` on the local docker compose stack.",
        "Machine-readable copy: `docs/test-report.json`; raw runner output: `.devstack/test-logs/`.", "",
        f"**Total: {tot['passed']} passed, {tot['failed']} failed, {tot['skipped']} skipped across {len(results)} suites "
        f"— {'ALL GREEN' if all(r.ok for r in results) else 'FAILURES PRESENT'}.**", "",
        "| Language | Suite | Result | Passed | Failed | Skipped | Duration (s) | Command |",
        "|---|---|---|---:|---:|---:|---:|---|",
    ]
    for r in results:
        lines.append(f"| {r.lang} | {r.name} | {'pass' if r.ok else 'FAIL'} | {r.passed} | {r.failed} | {r.skipped} | "
                     f"{r.duration_s} | `{r.command}` |")
    fails = [r for r in results if not r.ok]
    if fails:
        lines += ["", "## Failures", ""]
        for r in fails:
            lines.append(f"- **{r.lang} / {r.name}** (exit {r.exit_code}): " + (", ".join(r.failures[:15]) or "see log"))
    lines += ["", "Counting rules: Go = top-level tests from `go test -json` (subtests not counted separately); Rust = sum of "
              "`test result:` lines (unit + integration + doc tests); pytest/vitest = the runner's summary line. "
              "Skipped includes tests that skip themselves when their infrastructure is unavailable.", ""]
    path.write_text("\n".join(lines), encoding="utf-8")
    path.with_suffix(".json").write_text(json.dumps({"generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "totals": tot,
                                                     "suites": [{**asdict(r), "ok": r.ok} for r in results]}, indent=2),
                                         encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--e2e", action="store_true")
    ap.add_argument("--out", default=str(ROOT / "docs/test-report.md"))
    ap.add_argument("--append", action="store_true", help="merge into the existing report (same suite name replaced)")
    a = ap.parse_args()
    logdir = ROOT / ".devstack" / "test-logs"
    logdir.mkdir(parents=True, exist_ok=True)
    sel = [s for s in suites(a.e2e) if a.only.lower() in f"{s.lang} {s.name}".lower()]
    results = [run(s, logdir) for s in sel]
    out = Path(a.out)
    if a.append and out.with_suffix(".json").exists():
        old = json.loads(out.with_suffix(".json").read_text(encoding="utf-8"))["suites"]
        names = {(r.lang, r.name) for r in results}
        keep = [Result(**{k: v for k, v in o.items() if k != "ok"}) for o in old if (o["lang"], o["name"]) not in names]
        results = keep + results
    write_report(results, out)
    print(f"wrote {a.out}")
    return 0 if all(r.ok for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
