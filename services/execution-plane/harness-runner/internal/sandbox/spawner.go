package sandbox

import (
	"bytes"
	"context"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// Workdir is the worktree mount point inside every sandbox.
const Workdir = "/workspace"

var envKeyRe = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)

// ProcessSpawner runs vendor CLIs (claude / codex) INSIDE the attested sandbox with streaming stdout.
// Harness-owned env (hook endpoint + session token, model relay) is passed with an `env` argv prefix because
// those variables are not in the profile env allowlist; values are validated.
type ProcessSpawner struct {
	M         *Manager
	SandboxID func() string
	ExtraEnv  func() map[string]string
	Timeout   time.Duration
}

type sbxProc struct {
	lines  chan string
	stderr bytes.Buffer
	mu     sync.Mutex
	done   chan adapters.ExitStatus
	exit   *adapters.ExitStatus
	cancel context.CancelFunc
	killed bool
}

func (s *ProcessSpawner) Spawn(ctx context.Context, cmd string, args []string, o adapters.SpawnOptions) (adapters.Process, error) {
	env := map[string]string{}
	if s.ExtraEnv != nil {
		for k, v := range s.ExtraEnv() {
			env[k] = v
		}
	}
	for k, v := range o.Env {
		env[k] = v
	}
	argv := []string{}
	if len(env) > 0 {
		argv = append(argv, "env")
		for k, v := range env {
			if !envKeyRe.MatchString(k) || strings.ContainsAny(v, "\x00\r\n") {
				return nil, herr.New(herr.BadInput, "invalid env entry %s", k)
			}
			argv = append(argv, k+"="+v)
		}
	}
	argv = append(append(argv, cmd), args...)
	id := s.SandboxID()
	if err := s.M.Verify(id); err != nil {
		return nil, err
	}
	cctx, cancel := context.WithCancel(ctx)
	p := &sbxProc{lines: make(chan string, 256), done: make(chan adapters.ExitStatus, 1), cancel: cancel}
	lw := adapters.NewLineWriter(cctx, p.lines)
	cwd := o.Cwd
	if cwd == "" {
		cwd = Workdir
	}
	timeout := s.Timeout
	if timeout == 0 {
		timeout = 4 * time.Hour
	}
	go func() {
		var stdin *strings.Reader
		eo := ExecOptions{Cwd: cwd, Stdout: lw, Stderr: &lockedBuf{b: &p.stderr, mu: &p.mu}, Timeout: timeout}
		if o.Stdin != "" {
			stdin = strings.NewReader(o.Stdin)
			eo.Stdin = stdin
		}
		r, err := s.M.ExecRaw(cctx, id, argv, eo)
		lw.Flush()
		close(p.lines)
		st := adapters.ExitStatus{ExitCode: r.ExitCode}
		if err != nil {
			p.mu.Lock()
			p.stderr.WriteString(err.Error())
			p.mu.Unlock()
			st.ExitCode = 126
		}
		p.mu.Lock()
		if p.killed || r.Killed {
			st = adapters.ExitStatus{ExitCode: 143, Signal: "SIGTERM"}
		}
		p.mu.Unlock()
		p.done <- st
	}()
	return p, nil
}

func (p *sbxProc) Lines() <-chan string { return p.lines }
func (p *sbxProc) Stderr() string       { p.mu.Lock(); defer p.mu.Unlock(); return p.stderr.String() }
func (p *sbxProc) Wait() adapters.ExitStatus {
	if p.exit == nil {
		st := <-p.done
		p.exit = &st
	}
	return *p.exit
}
func (p *sbxProc) Kill() {
	p.mu.Lock()
	p.killed = true
	p.mu.Unlock()
	p.cancel()
}

type lockedBuf struct {
	b  *bytes.Buffer
	mu *sync.Mutex
}

func (l *lockedBuf) Write(x []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(x)
}

// ---------------------------------------------------------------- git-backed workspace inside the sandbox

// Workspace implements fingerprint / diff / environment reset for the task worktree inside the sandbox.
type Workspace struct {
	M         *Manager
	SandboxID func() string
	// ResetCommands for ENV recovery: never touch code — only caches / build outputs.
	ResetCommands [][]string
	// DataResetCommands for DATA recovery (fixtures / seeds); empty ⇒ not supported.
	DataResetCommands [][]string
}

// gitTrust: the worktree is a bind mount owned by another uid (host / init container); git refuses such repositories
// ("dubious ownership") unless trusted. Scoped to this shell and to the sandbox workdir only.
const gitTrust = "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=" + Workdir + "; "

// Fingerprint hashes HEAD + porcelain status + full diff.
func (w *Workspace) Fingerprint(ctx context.Context) (string, error) {
	r, err := w.M.Exec(ctx, w.SandboxID(), []string{"sh", "-c", gitTrust + "git rev-parse HEAD 2>/dev/null; git status --porcelain=v1 -uall 2>/dev/null; git diff HEAD --no-color --binary 2>/dev/null"},
		ExecOptions{Cwd: Workdir, Timeout: time.Minute})
	if err != nil {
		return "", err
	}
	return canon.MustHash(map[string]any{"out": r.Stdout, "code": r.ExitCode}), nil
}

// ReadFile reads a worktree file (relative path; no traversal outside /workspace).
func (w *Workspace) ReadFile(ctx context.Context, path string) ([]byte, error) {
	if path == "" || strings.HasPrefix(path, "/") || strings.Contains(path, "..") || strings.ContainsAny(path, "\x00'") {
		return nil, herr.New(herr.BadInput, "invalid workspace path %q", path)
	}
	r, err := w.M.Exec(ctx, w.SandboxID(), []string{"cat", "--", path}, ExecOptions{Cwd: Workdir, Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	if r.ExitCode != 0 {
		return nil, herr.New(herr.NotFound, "%s: %s", path, strings.TrimSpace(r.Stderr))
	}
	return []byte(r.Stdout), nil
}

// WorkspaceExcludes are never part of a task's change set: harness metadata (.msn/: the declared-checks manifests,
// published separately by the seal) and generated build / test / dependency output. They are appended to the
// repository's .git/info/exclude (local, uncommitted) and excluded from the task diff by pathspec.
var WorkspaceExcludes = []string{".msn/", "node_modules/", "coverage/", "*.log", "test-results/", ".eslintcache", "*.tsbuildinfo", "__pycache__/", ".pytest_cache/"}

// ExcludePathspecs turns WorkspaceExcludes into git pathspecs (matching at any depth).
func ExcludePathspecs() []string {
	out := make([]string, 0, len(WorkspaceExcludes))
	for _, p := range WorkspaceExcludes {
		if d, ok := strings.CutSuffix(p, "/"); ok {
			out = append(out, ":(exclude,glob)**/"+d+"/**")
		} else {
			out = append(out, ":(exclude,glob)**/"+p)
		}
	}
	return out
}

// ExcludeScript appends the missing WorkspaceExcludes to the repository's info/exclude (idempotent; best effort).
func ExcludeScript() string {
	var q []string
	for _, p := range WorkspaceExcludes {
		q = append(q, "'"+p+"'")
	}
	return `f=$(git rev-parse --git-path info/exclude 2>/dev/null) || exit 0; mkdir -p "$(dirname "$f")" 2>/dev/null; touch "$f" 2>/dev/null || exit 0; ` +
		`for p in ` + strings.Join(q, " ") + `; do grep -qxF -- "$p" "$f" 2>/dev/null || printf '%s\n' "$p" >> "$f"; done; exit 0`
}

func pathspecArgs() string {
	var q []string
	for _, p := range ExcludePathspecs() {
		q = append(q, "'"+p+"'")
	}
	return "-- . " + strings.Join(q, " ")
}

// EnsureExcludes writes WorkspaceExcludes into .git/info/exclude (best effort: a read-only worktree is left as is).
func (w *Workspace) EnsureExcludes(ctx context.Context) {
	_, _ = w.M.Exec(ctx, w.SandboxID(), []string{"sh", "-c", gitTrust + ExcludeScript()}, ExecOptions{Cwd: Workdir, Timeout: 30 * time.Second})
}

var safeRelDir = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)

// ListFiles lists the regular files directly in a workspace-relative directory whose names end with suffix
// (sorted, workspace-relative). A missing directory is an empty list.
func (w *Workspace) ListFiles(ctx context.Context, dir, suffix string) ([]string, error) {
	if dir == "" || strings.HasPrefix(dir, "/") || strings.Contains(dir, "..") || !safeRelDir.MatchString(dir) || !safeRelDir.MatchString("x"+suffix) {
		return nil, herr.New(herr.BadInput, "invalid workspace directory %q", dir)
	}
	r, err := w.M.Exec(ctx, w.SandboxID(), []string{"sh", "-c", `[ -d "$1" ] || exit 0; find "$1" -mindepth 1 -maxdepth 1 -type f -name "*$2" | LC_ALL=C sort`, "list", dir, suffix},
		ExecOptions{Cwd: Workdir, Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	if r.ExitCode != 0 {
		return nil, herr.New(herr.UpstreamBroken, "list %s: %s", dir, trunc(r.Stderr, 300))
	}
	var out []string
	for _, l := range strings.Split(r.Stdout, "\n") {
		if l = strings.TrimPrefix(strings.TrimSpace(l), "./"); l != "" {
			out = append(out, l)
		}
	}
	return out, nil
}

var safeRev = regexp.MustCompile(`^[A-Za-z0-9._/^~-]+$`)

// TrackedFiles lists the files tracked at rev (e.g. the task's base commit; "" ⇒ HEAD), workspace-relative.
func (w *Workspace) TrackedFiles(ctx context.Context, rev string) ([]string, error) {
	if rev == "" {
		rev = "HEAD"
	}
	if !safeRev.MatchString(rev) || strings.HasPrefix(rev, "-") {
		return nil, herr.New(herr.BadInput, "invalid revision %q", rev)
	}
	r, err := w.M.Exec(ctx, w.SandboxID(), []string{"sh", "-c", gitTrust + `git ls-tree -r -z --name-only "$1" --`, "ls", rev},
		ExecOptions{Cwd: Workdir, Timeout: time.Minute})
	if err != nil {
		return nil, err
	}
	if r.ExitCode != 0 {
		return nil, herr.New(herr.UpstreamBroken, "git ls-tree %s failed (%d): %s", rev, r.ExitCode, trunc(r.Stderr, 300))
	}
	var out []string
	for _, p := range strings.Split(r.Stdout, "\x00") {
		if p != "" {
			out = append(out, p)
		}
	}
	return out, nil
}

// Diff returns the task diff against HEAD (untracked files included via intent-to-add). WorkspaceExcludes never
// appear in it.
func (w *Workspace) Diff(ctx context.Context) (diff.Diff, error) {
	w.EnsureExcludes(ctx)
	ps := pathspecArgs()
	r, err := w.M.Exec(ctx, w.SandboxID(), []string{"sh", "-c", gitTrust + `git add -A -N ` + ps + ` >/dev/null 2>&1; echo "BASE $(git rev-parse HEAD 2>/dev/null)"; git diff HEAD --no-color -U0 --no-renames ` + ps + ` 2>/dev/null`},
		ExecOptions{Cwd: Workdir, Timeout: 2 * time.Minute})
	if err != nil {
		return diff.Diff{}, err
	}
	if r.ExitCode != 0 {
		return diff.Diff{}, herr.New(herr.UpstreamBroken, "git diff failed (%d): %s", r.ExitCode, trunc(r.Stderr, 300))
	}
	out := r.Stdout
	d := diff.Diff{}
	if strings.HasPrefix(out, "BASE ") {
		line, rest, _ := strings.Cut(out, "\n")
		d.BaseCommit = strings.TrimSpace(strings.TrimPrefix(line, "BASE "))
		out = rest
	}
	d.Unified = out
	d.Files = diff.ParseUnified(out)
	return d, nil
}

// ResetEnvironment runs the configured cache/build reset commands.
func (w *Workspace) ResetEnvironment(ctx context.Context, reason string) error {
	cmds := w.ResetCommands
	if len(cmds) == 0 {
		cmds = [][]string{{"sh", "-c", "rm -rf node_modules/.cache .pytest_cache .cache/go-build 2>/dev/null; true"}}
	}
	for _, argv := range cmds {
		r, err := w.M.Exec(ctx, w.SandboxID(), argv, ExecOptions{Cwd: Workdir, Timeout: 10 * time.Minute})
		if err != nil {
			return err
		}
		if r.ExitCode != 0 {
			return herr.New(herr.UpstreamBroken, "environment reset failed (%s): %s", reason, trunc(r.Stderr, 300))
		}
	}
	return nil
}

// ErrNotSupported is returned by ResetData when no data reset is configured.
var ErrNotSupported = fmt.Errorf("not supported")

// ResetData runs the configured data reset commands.
func (w *Workspace) ResetData(ctx context.Context, reason string) error {
	if len(w.DataResetCommands) == 0 {
		return ErrNotSupported
	}
	for _, argv := range w.DataResetCommands {
		r, err := w.M.Exec(ctx, w.SandboxID(), argv, ExecOptions{Cwd: Workdir, Timeout: 10 * time.Minute})
		if err != nil {
			return err
		}
		if r.ExitCode != 0 {
			return herr.New(herr.UpstreamBroken, "data reset failed (%s): %s", reason, trunc(r.Stderr, 300))
		}
	}
	return nil
}

func trunc(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
