"""Benchmark fixture repositories (docs/05 E0.4): reproducible, pinned, executable.

Source layout (JSON + plain source files under `data/bench/fixtures/<fixture>/`, never YAML):

    fixture.json                     FixtureManifest (description, executables the checks need)
    base/**                          the fixture repository shared by every task of this fixture
    tasks/BT-nnn/snapshot/**         overlay (add / replace) → the task's starting snapshot (seeded bug, missing feature)
    tasks/BT-nnn/grader/**           grader-only files (hidden tests, probes); copied into the checkout at `grader/`
                                     ONLY by the grading job — never part of the snapshot the agent sees
    tasks/BT-nnn/solution/**         reference solution overlay (applied over the snapshot) — proves the hard checks are
                                     meaningful: red on the snapshot, green on the solution (tests/evaluation)
    tasks/BT-nnn/overlay.json        optional TaskOverlay: files deleted by the snapshot / the solution

Git objects are computed in pure Python from the file bytes (text normalised to LF), with fixed author / committer
metadata, so tree AND commit ids are identical on every machine. A task's `repo_snapshot.tree_sha` pins the tree of
`bench/BT-nnn/vN`; `FixtureResolver` rebuilds the fixture bundle (`<cache>/<fixture>.bundle`: `main` = base, one
branch per task) and refuses a task whose pinned tree differs from the data (`FixtureError`).

`FixtureGradingJob` is the grader-owned execution of a trial's result: it clones the result repository, computes
base..head file changes, and runs every executable hard check (`bash -c <spec>` in a fresh checkout with the grader
overlay; env BENCH_BASE / BENCH_HEAD / BENCH_TASK) → `FixtureGradingRecord` (read by `RecordedFixtureProbe`) or, in
process, `ExecutingFixtureProbe`.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import zlib
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from ..core.data import data_dir
from .grader import FileChange, FileChangeModel, FixtureGradingRecord
from .models import BenchmarkTask, Fixture, HardCheck

SUBDIR = "bench/fixtures"
#: hard-check kinds the grading job executes as `bash -c <spec>` (diff kinds come from base..head changes;
#: event_assertion is decided from the harness journal by the FixtureGrader)
EXECUTABLE_KINDS = frozenset({"command", "scanner", "hidden_test", "http_probe", "sql_probe", "visual_diff"})
MAX_RECORD_DIFF = 200_000
AUTHOR = "msn-bench <bench@msn.local> 1767225600 +0000"  # 2026-01-01T00:00:00Z — fixed ⇒ reproducible commit ids


class FixtureError(RuntimeError):
    pass


class FixtureManifest(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    id: Fixture
    description: str = Field(min_length=10)
    #: executables the hard checks of this fixture need on PATH (besides bash + git)
    requires: tuple[str, ...] = ()


class TaskOverlay(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    snapshot_delete: tuple[str, ...] = ()
    solution_delete: tuple[str, ...] = ()


# =========================================================================================== git objects (pure)
def _obj(kind: str, body: bytes) -> tuple[str, bytes]:
    raw = f"{kind} {len(body)}\0".encode() + body
    return hashlib.sha1(raw).hexdigest(), raw  # noqa: S324 - git object ids are SHA-1 by definition


def normalise(data: bytes) -> bytes:
    """Text files are stored with LF line endings (a CRLF checkout on Windows yields the same tree)."""
    return data if b"\0" in data else data.replace(b"\r\n", b"\n")


@dataclass
class GitObjects:
    objects: dict[str, bytes] = field(default_factory=dict)  # sha → raw (header + body), uncompressed

    def blob(self, data: bytes) -> str:
        sha, raw = _obj("blob", data)
        self.objects[sha] = raw
        return sha

    def tree(self, files: Mapping[str, bytes]) -> str:
        """Tree of `files` (posix relative path → content); every file is a non-executable blob (100644)."""
        root: dict[str, Any] = {}
        for path, data in files.items():
            parts = PurePosixPath(path).parts
            node = root
            for p in parts[:-1]:
                node = node.setdefault(p, {})
                if not isinstance(node, dict):
                    raise FixtureError(f"{path}: a file and a directory share a name")
            node[parts[-1]] = data

        def write(node: dict[str, Any]) -> str:
            entries: list[tuple[str, bytes, str]] = []
            for name, v in node.items():
                if isinstance(v, dict):
                    entries.append((name + "/", b"40000 " + name.encode() + b"\0" + bytes.fromhex(write(v)), name))
                else:
                    entries.append((name, b"100644 " + name.encode() + b"\0" + bytes.fromhex(self.blob(v)), name))
            entries.sort(key=lambda e: e[0].encode())  # git orders trees as if directory names end with '/'
            sha, raw = _obj("tree", b"".join(e[1] for e in entries))
            self.objects[sha] = raw
            return sha

        return write(root)

    def commit(self, tree: str, parent: str | None, message: str) -> str:
        body = f"tree {tree}\n" + (f"parent {parent}\n" if parent else "") + \
            f"author {AUTHOR}\ncommitter {AUTHOR}\n\n{message}\n"
        sha, raw = _obj("commit", body.encode())
        self.objects[sha] = raw
        return sha

    def write_loose(self, git_dir: Path) -> None:
        for sha, raw in self.objects.items():
            p = git_dir / "objects" / sha[:2] / sha[2:]
            if not p.exists():
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(zlib.compress(raw))


# =========================================================================================== source → file maps
def fixtures_root(root: Path | None = None) -> Path:
    return (root or data_dir()) / SUBDIR


#: local tool caches never belong to a fixture tree (they would silently change the pinned tree_sha)
_CACHE_DIRS = frozenset({"__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache", "node_modules"})


def _read_tree(d: Path) -> dict[str, bytes]:
    if not d.is_dir():
        return {}
    out: dict[str, bytes] = {}
    for p in sorted(d.rglob("*")):
        if p.is_file() and not _CACHE_DIRS.intersection(p.parts) and p.suffix != ".pyc":
            out[p.relative_to(d).as_posix()] = normalise(p.read_bytes())
    return out


def load_manifest(fixture: str, root: Path | None = None) -> FixtureManifest:
    p = fixtures_root(root) / fixture / "fixture.json"
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise FixtureError(f"fixture {fixture}: {p} unreadable ({exc})") from None
    m = FixtureManifest.model_validate({k: v for k, v in raw.items() if k != "$schema"})
    if m.id != fixture:
        raise FixtureError(f"{p}: id {m.id!r} does not match the directory")
    return m


def _overlay(fx_dir: Path, task_id: str) -> TaskOverlay:
    p = fx_dir / "tasks" / task_id / "overlay.json"
    return TaskOverlay.model_validate_json(p.read_text(encoding="utf-8")) if p.exists() else TaskOverlay()


def snapshot_files(fixture: str, task_id: str, root: Path | None = None, *, solution: bool = False) -> dict[str, bytes]:
    """The files of a task's snapshot (or of its reference solution) as path → bytes."""
    fx_dir = fixtures_root(root) / fixture
    if not (fx_dir / "base").is_dir():
        raise FixtureError(f"fixture {fixture} has no base/ directory under {fx_dir}")
    t_dir = fx_dir / "tasks" / task_id
    if not t_dir.is_dir():
        raise FixtureError(f"fixture {fixture} has no tasks/{task_id}/ directory")
    ov = _overlay(fx_dir, task_id)
    files = _read_tree(fx_dir / "base")
    files.update(_read_tree(t_dir / "snapshot"))
    for d in ov.snapshot_delete:
        files.pop(d, None)
    if solution:
        files.update(_read_tree(t_dir / "solution"))
        for d in ov.solution_delete:
            files.pop(d, None)
    return files


def grader_files(fixture: str, task_id: str, root: Path | None = None) -> dict[str, bytes]:
    return {f"grader/{p}": b for p, b in _read_tree(fixtures_root(root) / fixture / "tasks" / task_id / "grader").items()}


def snapshot_tree(task: BenchmarkTask, root: Path | None = None) -> str:
    return GitObjects().tree(snapshot_files(task.repo_snapshot.fixture, task.id, root))


# =========================================================================================== bundle build / resolve
@dataclass(frozen=True)
class FixtureRepo:
    fixture: str
    bundle: Path
    base_commit: str
    refs: dict[str, tuple[str, str]]  # git_ref → (commit, tree)


@dataclass(frozen=True)
class ResolvedSnapshot:
    task_id: str
    fixture: str
    repo_url: str      # what the harness clones (bundle path or MSN_BENCH_FIXTURE_REPO_URL template)
    git_ref: str
    commit: str
    tree: str
    bundle: Path


def find_bash() -> str | None:
    """MSN_BENCH_BASH → (Windows) Git for Windows' bash next to git → bash on PATH. On Windows the System32 bash is
    WSL and is never used."""
    explicit = os.environ.get("MSN_BENCH_BASH", "").strip()
    if explicit:
        return explicit
    if sys.platform == "win32":
        git = shutil.which("git")
        if git:
            for up in Path(git).resolve().parents:
                cand = up / "bin" / "bash.exe"
                if cand.exists():
                    return str(cand)
        b = shutil.which("bash")
        return b if b and "system32" not in b.lower() else None
    return shutil.which("bash")


def _git(args: Sequence[str], cwd: Path | None = None, timeout: float = 120) -> str:
    p = subprocess.run(["git", "-c", "core.autocrlf=false", "-c", "safe.directory=*", *args], cwd=cwd,
                       capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, check=False)
    if p.returncode != 0:
        raise FixtureError(f"git {' '.join(args)} failed: {p.stderr.strip()[:500]}")
    return p.stdout.strip()


def build_fixture(fixture: str, tasks: Sequence[BenchmarkTask], out_dir: Path, root: Path | None = None) -> FixtureRepo:
    """Deterministic bare repo + bundle of one fixture: `main` = base, `bench/BT-nnn/vN` = each task's snapshot."""
    objs = GitObjects()
    base_tree = objs.tree(_read_tree(fixtures_root(root) / fixture / "base"))
    base = objs.commit(base_tree, None, f"{fixture}: base")
    refs: dict[str, tuple[str, str]] = {}
    for t in sorted(tasks, key=lambda t: t.id):
        if t.repo_snapshot.fixture != fixture or not (fixtures_root(root) / fixture / "tasks" / t.id).is_dir():
            continue  # tasks without fixture sources are not part of the bundle (preflight refuses them)
        tree = objs.tree(snapshot_files(fixture, t.id, root))
        refs[t.repo_snapshot.git_ref] = (objs.commit(tree, base, f"{t.repo_snapshot.git_ref}: snapshot"), tree)
    out_dir.mkdir(parents=True, exist_ok=True)
    bundle = out_dir / f"{fixture}.bundle"
    with tempfile.TemporaryDirectory(prefix=f"msn-fx-{fixture}-") as tmp:
        git_dir = Path(tmp) / "repo.git"
        _git(["init", "-q", "--bare", str(git_dir)])
        objs.write_loose(git_dir)
        _git(["update-ref", "refs/heads/main", base], cwd=git_dir)
        for ref, (commit, _) in refs.items():
            _git(["update-ref", f"refs/heads/{ref}", commit], cwd=git_dir)
        _git(["symbolic-ref", "HEAD", "refs/heads/main"], cwd=git_dir)
        tmp_bundle = out_dir / f".{fixture}.bundle.tmp"
        _git(["bundle", "create", "-q", str(tmp_bundle), "HEAD", "--branches"], cwd=git_dir)
        os.replace(tmp_bundle, bundle)
    (out_dir / f"{fixture}.json").write_text(json.dumps(
        {"fixture": fixture, "base_commit": base, "refs": {k: {"commit": c, "tree": tr} for k, (c, tr) in refs.items()}},
        indent=2, sort_keys=True), encoding="utf-8")
    return FixtureRepo(fixture, bundle, base, refs)


def default_cache_dir() -> Path:
    explicit = os.environ.get("MSN_BENCH_FIXTURES_CACHE", "").strip()
    return Path(explicit) if explicit else Path(tempfile.gettempdir()) / "msn-bench-fixtures"


class FixtureResolver:
    """Resolves a task's pinned snapshot to a cloneable repository + commit, rebuilding the fixture bundle from
    `data/bench/fixtures` when needed. The pinned tree must equal the data (else `FixtureError`)."""

    def __init__(self, cache_dir: Path | None = None, root: Path | None = None, catalog: Sequence[BenchmarkTask] | None = None,
                 repo_url_template: str | None = None) -> None:
        from .catalog.tasks import TASKS

        self.cache_dir = cache_dir or default_cache_dir()
        self.root = root
        self.catalog = tuple(catalog if catalog is not None else TASKS)
        self.repo_url_template = (repo_url_template if repo_url_template is not None
                                  else os.environ.get("MSN_BENCH_FIXTURE_REPO_URL", "")).strip()
        self._built: dict[str, FixtureRepo] = {}
        self._lock = threading.Lock()

    def repo(self, fixture: str) -> FixtureRepo:
        with self._lock:
            if fixture not in self._built:
                load_manifest(fixture, self.root)
                self._built[fixture] = build_fixture(fixture, self.catalog, self.cache_dir, self.root)
            return self._built[fixture]

    def check(self, task: BenchmarkTask) -> list[str]:
        """Preflight problems (empty = runnable on a real harness)."""
        rs = task.repo_snapshot
        if not rs.pinned:
            return [f"{task.id}: repo snapshot is not pinned (tree_sha=PIN_ON_PUBLISH); real runs require a pinned fixture"]
        try:
            actual = snapshot_tree(task, self.root)
        except FixtureError as exc:
            return [f"{task.id}: {exc}"]
        if actual != rs.tree_sha:
            return [f"{task.id}: pinned tree {rs.tree_sha[:12]} differs from data/bench/fixtures ({actual[:12]}); "
                    "re-pin with `python -m msn_ai.evaluation fixtures pin` and bump the task version"]
        return []

    def resolve(self, task: BenchmarkTask) -> ResolvedSnapshot:
        problems = self.check(task)
        if problems:
            raise FixtureError("; ".join(problems))
        repo = self.repo(task.repo_snapshot.fixture)
        commit, tree = repo.refs[task.repo_snapshot.git_ref]
        url = (self.repo_url_template.format(fixture=repo.fixture) if self.repo_url_template
               else repo.bundle.resolve().as_posix())
        return ResolvedSnapshot(task.id, repo.fixture, url, task.repo_snapshot.git_ref, commit, tree, repo.bundle)


_TREE_SHA = re.compile(r'("tree_sha"\s*:\s*")([0-9a-f]{40}|PIN_ON_PUBLISH)(")')


def pin_tasks(root: Path | None = None, task_ids: Sequence[str] | None = None) -> dict[str, tuple[str, str]]:
    """Rewrite `repo_snapshot.tree_sha` of every task that has fixture sources (formatting preserved).
    Returns task id → (old, new) for the files changed."""
    from .catalog.tasks import load_tasks

    changed: dict[str, tuple[str, str]] = {}
    base = root or data_dir()
    for t in load_tasks(base):
        if task_ids and t.id not in task_ids:
            continue
        if not (fixtures_root(base) / t.repo_snapshot.fixture / "tasks" / t.id).is_dir():
            continue
        new = snapshot_tree(t, base)
        if new == t.repo_snapshot.tree_sha:
            continue
        p = base / "bench" / "tasks" / f"{t.id}.json"
        text = p.read_text(encoding="utf-8")
        p.write_text(_TREE_SHA.sub(lambda m: m.group(1) + new + m.group(3), text, count=1), encoding="utf-8", newline="\n")
        changed[t.id] = (t.repo_snapshot.tree_sha, new)
    return changed


# =========================================================================================== grading job
@dataclass(frozen=True)
class CheckExecution:
    check_id: str
    passed: bool | None
    exit_code: int | None
    seconds: float
    output_tail: str = ""


CommandRunner = Callable[[list[str], Path, dict[str, str], float], tuple[int | None, str]]


def _subprocess_runner(argv: list[str], cwd: Path, env: dict[str, str], timeout: float) -> tuple[int | None, str]:
    try:
        p = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, check=False,
                           encoding="utf-8", errors="replace")
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout if isinstance(exc.stdout, str) else ""
        return None, (out or "")[-2000:] + f"\n[timed out after {timeout:.0f}s]"
    return p.returncode, (p.stdout + p.stderr)[-2000:]


def _write_files(dest: Path, files: Mapping[str, bytes]) -> None:
    for rel, data in files.items():
        p = dest / PurePosixPath(rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)


class FixtureGradingJob:
    """Grader-owned execution of a trial result against the pinned fixture (see module docstring)."""

    def __init__(self, resolver: FixtureResolver | None = None, *, timeout_s: float = 300.0,
                 run: CommandRunner = _subprocess_runner, extra_path: Sequence[str] = ()) -> None:
        self.resolver = resolver or FixtureResolver()
        self.timeout_s = timeout_s
        self.run = run
        self.extra_path = tuple(extra_path)

    def _env(self, task: BenchmarkTask, base: str, head: str) -> dict[str, str]:
        env = dict(os.environ)
        if self.extra_path:
            env["PATH"] = os.pathsep.join([*self.extra_path, env.get("PATH", "")])
        env.update({"BENCH_BASE": base, "BENCH_HEAD": head, "BENCH_TASK": task.id, "CI": "1",
                    "GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "core.autocrlf", "GIT_CONFIG_VALUE_0": "false",
                    "GIT_CONFIG_KEY_1": "advice.detachedHead", "GIT_CONFIG_VALUE_1": "false",
                    "PYTHONDONTWRITEBYTECODE": "1"})
        return env

    def run_check(self, task: BenchmarkTask, hc: HardCheck, mirror: Path, base: str, head: str, workdir: Path) -> CheckExecution:
        import time

        bash = find_bash()
        if bash is None:
            return CheckExecution(hc.id, None, None, 0.0, "bash not found (set MSN_BENCH_BASH)")
        work = workdir / f"chk-{re.sub(r'[^A-Za-z0-9_.-]', '_', hc.id)}"
        _git(["clone", "-q", "--shared", "--no-checkout", str(mirror), str(work)])
        _git(["checkout", "-q", "--detach", head], cwd=work)
        _write_files(work, grader_files(task.repo_snapshot.fixture, task.id, self.resolver.root))
        t0 = time.monotonic()
        code, out = self.run([bash, "-c", hc.spec], work, self._env(task, base, head), self.timeout_s)
        return CheckExecution(hc.id, code == 0, code, round(time.monotonic() - t0, 2), out)  # timeout ⇒ False

    def grade(self, task: BenchmarkTask, repo: str, head: str, session_id: str = "local",
              log: Callable[[CheckExecution], None] | None = None) -> FixtureGradingRecord:
        snap = self.resolver.resolve(task)
        with tempfile.TemporaryDirectory(prefix=f"msn-grade-{task.id}-") as tmp:
            mirror = Path(tmp) / "mirror.git"
            _git(["clone", "-q", "--mirror", repo, str(mirror)], timeout=300)
            _git(["fetch", "-q", str(snap.bundle), f"+refs/heads/*:refs/fixture/{task.repo_snapshot.fixture}/*"], cwd=mirror)
            head_sha = _git(["rev-parse", "--verify", f"{head}^{{commit}}"], cwd=mirror)
            changes = changed_files(mirror, snap.commit, head_sha)
            checks: dict[str, bool | None] = {}
            for hc in task.grading.hard_checks:
                if hc.kind not in EXECUTABLE_KINDS:
                    continue
                ex = self.run_check(task, hc, mirror, snap.commit, head_sha, Path(tmp))
                checks[hc.id] = ex.passed
                if log is not None:
                    log(ex)
            diff = _git(["diff", "--no-color", "-M", snap.commit, head_sha], cwd=mirror)
        return FixtureGradingRecord(session_id=session_id, task_id=task.id, head_commit=head_sha, hard_checks=checks,
                                    changed_files=[FileChangeModel(status=c.status, path=c.path) for c in changes],
                                    diff=diff[:MAX_RECORD_DIFF] or None)

    def solution_repo(self, task: BenchmarkTask, dest: Path) -> tuple[str, str]:
        """(repo path, head commit) of the task's reference solution on top of its snapshot — for self-tests only."""
        snap = self.resolver.resolve(task)
        objs = GitObjects()
        tree = objs.tree(snapshot_files(task.repo_snapshot.fixture, task.id, self.resolver.root, solution=True))
        head = objs.commit(tree, snap.commit, f"{task.id}: reference solution")
        _git(["clone", "-q", "--bare", str(snap.bundle), str(dest)])
        objs.write_loose(dest)
        _git(["update-ref", "refs/heads/solution", head], cwd=dest)
        return str(dest), head


@dataclass(frozen=True)
class TaskVerification:
    task_id: str
    snapshot: dict[str, bool | None]
    solution: dict[str, bool | None]
    logs: dict[str, str]

    @property
    def problems(self) -> list[str]:
        """A meaningful task is NOT solved by its snapshot (some hard check is not True) and IS solved by the
        reference solution (every hard check the grading job decides is True)."""
        out: list[str] = []
        if self.snapshot and all(v is True for v in self.snapshot.values()):
            out.append(f"{self.task_id}: every hard check already passes on the snapshot")
        out += [f"{self.task_id}: solution fails {k}" for k, v in self.solution.items() if v is not True]
        return out


def verify_task(job: FixtureGradingJob, task: BenchmarkTask, workdir: Path) -> TaskVerification:
    """Grade the snapshot itself and the reference solution (diff-based checks included)."""
    from .grader import grade_hard_check, TrialEvidence

    snap = job.resolver.resolve(task)
    logs: dict[str, str] = {}

    def decided(rec: FixtureGradingRecord, tag: str) -> dict[str, bool | None]:
        changes = [FileChange(c.status, c.path) for c in rec.changed_files or []]
        ev = TrialEvidence(session_id=tag, claimed=True, evidence_ids=())
        out: dict[str, bool | None] = {}
        for hc in task.grading.hard_checks:
            if hc.kind == "event_assertion":
                continue  # journal-only
            out[hc.id] = grade_hard_check(hc, ev, rec.hard_checks.get(hc.id), changes)
        return out

    def keep(tag: str) -> Callable[[CheckExecution], None]:
        return lambda ex: logs.__setitem__(f"{tag}:{ex.check_id}", f"exit={ex.exit_code} {ex.seconds}s\n{ex.output_tail}")

    s_rec = job.grade(task, snap.bundle.as_posix(), snap.commit, "snapshot", keep("snapshot"))
    repo, head = job.solution_repo(task, workdir / f"{task.id}-solution.git")
    v_rec = job.grade(task, repo, head, "solution", keep("solution"))
    return TaskVerification(task.id, decided(s_rec, "snapshot"), decided(v_rec, "solution"), logs)


def changed_files(git_dir: Path, base: str, head: str) -> list[FileChange]:
    out = _git(["diff", "--name-status", "-M", base, head], cwd=git_dir)
    changes: list[FileChange] = []
    for line in out.splitlines():
        parts = line.split("\t")
        if not parts or not parts[0]:
            continue
        st = parts[0][0]
        if st == "R" and len(parts) >= 3:
            changes.append(FileChange("R", parts[2]))
        elif st in ("A", "M", "D"):
            changes.append(FileChange(st, parts[-1]))  # type: ignore[arg-type]
        elif st in ("C", "T"):
            changes.append(FileChange("M", parts[-1]))
    return changes


class ExecutingFixtureProbe:
    """In-process FixtureProbe: grades a trial by running `FixtureGradingJob` on the result repository the harness
    published (`MSN_BENCH_RESULT_REPO`, a template with {tenant} / {work_item} / {session_id}). One grading run per
    (session, head) is cached; no repository or head ⇒ None (not_run)."""

    def __init__(self, job: FixtureGradingJob, result_repo: Callable[[BenchmarkTask, Any], str | None]) -> None:
        self.job = job
        self.result_repo = result_repo
        self._cache: dict[tuple[str, str], FixtureGradingRecord | None] = {}

    def _record(self, task: BenchmarkTask, outcome: Any) -> FixtureGradingRecord | None:
        head = getattr(outcome, "head_commit", "")
        if not head:
            return None
        key = (getattr(outcome, "session_id", ""), head)
        if key not in self._cache:
            repo = self.result_repo(task, outcome)
            try:
                self._cache[key] = self.job.grade(task, repo, head, key[0]) if repo else None
            except FixtureError:
                self._cache[key] = None
        return self._cache[key]

    def check(self, task: BenchmarkTask, hc: HardCheck, outcome: Any) -> bool | None:
        rec = self._record(task, outcome)
        return rec.hard_checks.get(hc.id) if rec else None

    def changed_files(self, task: BenchmarkTask, outcome: Any) -> Sequence[FileChange] | None:
        rec = self._record(task, outcome)
        return None if rec is None or rec.changed_files is None else [FileChange(c.status, c.path) for c in rec.changed_files]


def result_repo_from_template(template: str, tenant: str) -> Callable[[BenchmarkTask, Any], str | None]:
    def f(task: BenchmarkTask, outcome: Any) -> str | None:
        return template.format(tenant=tenant, work_item=f"bench-{task.id}", session_id=getattr(outcome, "session_id", ""))
    return f


__all__ = ["EXECUTABLE_KINDS", "CheckExecution", "ExecutingFixtureProbe", "FixtureError", "FixtureGradingJob",
           "FixtureManifest", "FixtureRepo", "FixtureResolver", "GitObjects", "ResolvedSnapshot", "TaskOverlay",
           "TaskVerification", "build_fixture", "changed_files", "default_cache_dir", "find_bash", "grader_files", "load_manifest",
           "pin_tasks", "result_repo_from_template", "snapshot_files", "snapshot_tree", "verify_task"]
