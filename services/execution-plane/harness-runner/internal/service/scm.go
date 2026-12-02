package service

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// SCM provisions task workspaces from a per-work-item INTEGRATION repository on the runner host and publishes each
// task's result back to it, so dependent tasks (and the independent verifier) start from what their upstream tasks
// actually produced:
//
//	<root>/<tenant>/_wi/<work_item>.git    bare integration repo: a clone of repo_ref (Checkout) or an empty baseline
//	<root>/<tenant>/<task>                 task workspace = clone of the integration repo at base_commit
//	refs/heads/task/<task>                 the task's sealed result (pushed when it is ready for verification)
//
// base_commit may list several commits ("sha1,sha2"): the upstream heads of a fan-in task; they are MERGED before the
// agent starts, and a merge conflict refuses the task (CONFLICT) instead of letting an agent resolve it silently.
// All git runs on the host as the runner (agents are denied git.commit / git.push); commits are attributed to the
// harness. Idempotent: an existing workspace is reused as is (resume from checkpoint).
type SCM struct {
	Root     string
	Checkout bool          // clone repo_ref into the integration repo (else: empty baseline, dev stack / E2E)
	GitBin   string        // default "git"
	Timeout  time.Duration // per git command (default 5 min: clones)
	// Push (MSN_HARNESS_RESULT_PUSH): after a published merge, push the result commit of an integration repo that was
	// cloned from a remote to <remote>:refs/heads/<PushPrefix><work item> (push.go). Git's own credential helpers /
	// environment on the runner host authenticate; GIT_TERMINAL_PROMPT=0 never blocks on a prompt.
	Push       bool
	PushPrefix string // MSN_HARNESS_RESULT_BRANCH_PREFIX, default "msn/wi-" (must live under "msn/")
	// FixtureBundles (MSN_HARNESS_BENCH_FIXTURES_DIR): directory of bench fixture git bundles (fixturebundle.go).
	FixtureBundles string
}

var safeRefPart = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

func refPart(s string) string { return strings.Trim(safeRefPart.ReplaceAllString(s, "_"), "._") }

// ensureHostExcludes appends sandbox.WorkspaceExcludes to the workspace's info/exclude (best effort) so the seal
// never publishes generated output (node_modules, coverage, logs, caches) or harness metadata.
func ensureHostExcludes(ctx context.Context, m *SCM, ws string) {
	p, err := m.git(ctx, ws, nil, "rev-parse", "--git-path", "info/exclude")
	if err != nil || p == "" {
		return
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(ws, filepath.FromSlash(p))
	}
	have := map[string]bool{}
	if b, err := os.ReadFile(p); err == nil {
		for _, l := range strings.Split(string(b), "\n") {
			have[strings.TrimSpace(l)] = true
		}
	}
	var add []string
	for _, x := range sandbox.WorkspaceExcludes {
		if !have[x] {
			add = append(add, x)
		}
	}
	if len(add) == 0 {
		return
	}
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString("\n" + strings.Join(add, "\n") + "\n")
}

func (m *SCM) git(ctx context.Context, dir string, stdin []byte, args ...string) (string, error) {
	return m.gitEnv(ctx, dir, stdin, nil, args...)
}

// gitEnv is git with extra environment (e.g. fixed author/committer dates for reproducible commits).
func (m *SCM) gitEnv(ctx context.Context, dir string, stdin []byte, env []string, args ...string) (string, error) {
	bin := m.GitBin
	if bin == "" {
		bin = "git"
	}
	to := m.Timeout
	if to <= 0 {
		to = 5 * time.Minute
	}
	cctx, cancel := context.WithTimeout(ctx, to)
	defer cancel()
	full := []string{"-c", "safe.directory=*", "-c", "user.email=harness@msn.local", "-c", "user.name=msn-harness",
		"-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}
	if dir != "" {
		full = append(full, "-C", dir)
	}
	cmd := exec.CommandContext(cctx, bin, append(full, args...)...)
	cmd.Env = append(append(os.Environ(), "GIT_TERMINAL_PROMPT=0"), env...)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return strings.TrimSpace(out.String()), fmt.Errorf("git %s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(errb.String()))
	}
	return strings.TrimSpace(out.String()), nil
}

// IntegrationRepo returns the bare integration repository of a work item (created on first use).
func (m *SCM) IntegrationRepo(ctx context.Context, tenant, workItem, repoRef string) (string, error) {
	if workItem == "" {
		workItem = "_adhoc"
	}
	p := filepath.Join(m.Root, tenant, "_wi", refPart(workItem)+".git")
	if _, err := os.Stat(filepath.Join(p, "HEAD")); err == nil {
		return p, nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
		return "", herr.Wrap(herr.Internal, err, "integration repo dir")
	}
	tmp := p + ".tmp-" + randHex(4)
	bundle := m.fixtureBundle(repoRef)
	if isLocalBundleRef(repoRef) && bundle == "" {
		return "", herr.New(herr.BadInput, "repo_ref %s is a local bundle outside MSN_HARNESS_BENCH_FIXTURES_DIR", repoRef)
	}
	if (m.Checkout && repoRef != "") || bundle != "" {
		src := repoRef
		if isLocalBundleRef(repoRef) || !m.Checkout {
			src = bundle
		}
		_, err := m.git(ctx, "", nil, "clone", "--bare", "--no-tags", src, tmp)
		if err != nil && src != bundle && bundle != "" { // remote fixture repo unreachable: the local bundle
			_ = os.RemoveAll(tmp)
			_, err = m.git(ctx, "", nil, "clone", "--bare", "--no-tags", bundle, tmp)
		}
		if err != nil {
			_ = os.RemoveAll(tmp)
			return "", herr.Wrap(herr.UpstreamBroken, err, "scm checkout of %s", repoRef)
		}
	} else {
		if _, err := m.git(ctx, "", nil, "init", "-q", "--bare", tmp); err != nil {
			_ = os.RemoveAll(tmp)
			return "", herr.Wrap(herr.UpstreamBroken, err, "integration repo init")
		}
		tree, err := m.git(ctx, tmp, []byte{}, "mktree")
		if err == nil {
			var c string
			if c, err = m.git(ctx, tmp, nil, "commit-tree", tree, "-m", "msn: baseline workspace"); err == nil {
				if _, err = m.git(ctx, tmp, nil, "update-ref", "refs/heads/main", c); err == nil {
					_, err = m.git(ctx, tmp, nil, "symbolic-ref", "HEAD", "refs/heads/main")
				}
			}
		}
		if err != nil {
			_ = os.RemoveAll(tmp)
			return "", herr.Wrap(herr.UpstreamBroken, err, "integration repo baseline")
		}
	}
	if err := os.Rename(tmp, p); err != nil { // another session of the same work item won the race: use its repo
		_ = os.RemoveAll(tmp)
		if _, statErr := os.Stat(filepath.Join(p, "HEAD")); statErr != nil {
			return "", herr.Wrap(herr.Internal, err, "integration repo publish")
		}
	}
	return p, nil
}

// SplitBases parses base_commit: one commit, or several upstream heads separated by commas / whitespace.
func SplitBases(base string) []string {
	var out []string
	seen := map[string]bool{}
	for _, f := range strings.FieldsFunc(base, func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\t' }) {
		if f != "" && !seen[f] {
			seen[f] = true
			out = append(out, f)
		}
	}
	return out
}

// Prepare creates the task workspace at ws (clone of the integration repo, checked out at base_commit, upstream heads
// merged) and returns the resulting HEAD. An existing git workspace is reused unchanged (resume).
func (m *SCM) Prepare(ctx context.Context, ws, tenant, workItem, repoRef, base string) (string, error) {
	if _, err := os.Stat(filepath.Join(ws, ".git")); err == nil {
		return m.git(ctx, ws, nil, "rev-parse", "HEAD")
	}
	integ, err := m.IntegrationRepo(ctx, tenant, workItem, repoRef)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(ws, 0o750); err != nil {
		return "", herr.Wrap(herr.Internal, err, "workspace dir")
	}
	if _, err := m.git(ctx, "", nil, "clone", "-q", "--no-tags", integ, ws); err != nil {
		return "", herr.Wrap(herr.UpstreamBroken, err, "workspace clone")
	}
	// task result branches are not cloned by default: fetch them so upstream heads resolve
	_, _ = m.git(ctx, ws, nil, "fetch", "-q", "origin", "+refs/heads/task/*:refs/remotes/origin/task/*")
	var bases []string
	for _, b := range SplitBases(base) {
		if _, err := m.git(ctx, ws, nil, "rev-parse", "--verify", "--quiet", b+"^{commit}"); err != nil {
			if m.Checkout {
				return "", herr.New(herr.NotFound, "base commit %s is not in the repository", b)
			}
			continue // no source repository (dev stack): an external base sha cannot exist here
		}
		bases = append(bases, b)
	}
	if len(bases) > 0 {
		if _, err := m.git(ctx, ws, nil, "checkout", "-q", "--detach", bases[0]); err != nil {
			return "", herr.Wrap(herr.UpstreamBroken, err, "checkout base")
		}
		if len(bases) > 1 {
			args := append([]string{"merge", "-q", "--no-edit", "--no-ff", "-m", "msn: merge upstream task results"}, bases[1:]...)
			if _, err := m.git(ctx, ws, nil, args...); err != nil {
				files, _ := m.git(ctx, ws, nil, "diff", "--name-only", "--diff-filter=U")
				_, _ = m.git(ctx, ws, nil, "merge", "--abort")
				return "", herr.New(herr.Conflict, "upstream task results conflict (files: %s); re-plan or resolve ownership before running this task",
					strings.ReplaceAll(strings.TrimSpace(files), "\n", ", "))
			}
		}
	}
	return m.git(ctx, ws, nil, "rev-parse", "HEAD")
}

// Seal commits everything the task changed in its workspace (as the harness) and publishes it as
// refs/heads/task/<task> in the integration repo. Returns the task's head commit (unchanged HEAD when nothing changed).
func (m *SCM) Seal(ctx context.Context, ws, tenant, workItem, task string) (string, error) {
	if _, err := os.Stat(filepath.Join(ws, ".git")); err != nil {
		return "", herr.New(herr.NotFound, "task workspace %s is not a git repository", ws)
	}
	// The result commit is built from the index WITHOUT moving HEAD (write-tree + commit-tree): the workspace keeps
	// its base, so a rerun of the same task (needs_fix) still diffs/audits the WHOLE task change, not just the delta.
	ensureHostExcludes(ctx, m, ws)
	if _, err := m.git(ctx, ws, nil, "add", "-A"); err != nil {
		return "", herr.Wrap(herr.UpstreamBroken, err, "seal: stage")
	}
	// the declared-checks manifests are excluded from the task diff but published with the result: dependants and
	// the verifier run them (one file per task under .msn/checks/ never conflicts between parallel slices)
	for _, p := range []string{".msn/checks.json", ".msn/checks"} {
		if _, err := os.Stat(filepath.Join(ws, filepath.FromSlash(p))); err == nil {
			if _, err := m.git(ctx, ws, nil, "add", "-f", "--", p); err != nil {
				return "", herr.Wrap(herr.UpstreamBroken, err, "seal: stage %s", p)
			}
		}
	}
	defer func() { _, _ = m.git(context.WithoutCancel(ctx), ws, nil, "reset", "-q") }() // unstage, keep the files
	tree, err := m.git(ctx, ws, nil, "write-tree")
	if err != nil {
		return "", herr.Wrap(herr.UpstreamBroken, err, "seal: tree")
	}
	base, err := m.git(ctx, ws, nil, "rev-parse", "HEAD")
	if err != nil {
		return "", herr.Wrap(herr.UpstreamBroken, err, "seal: head")
	}
	integ, err := m.IntegrationRepo(ctx, tenant, workItem, "")
	if err != nil {
		return "", err
	}
	branch := "refs/heads/task/" + refPart(task)
	head := base
	if baseTree, _ := m.git(ctx, ws, nil, "rev-parse", "HEAD^{tree}"); baseTree != tree {
		// idempotent: the already published result with the same tree on the same base is reused (stable sha)
		prevTree, _ := m.git(ctx, integ, nil, "rev-parse", "--verify", "--quiet", branch+"^{tree}")
		prevParent, _ := m.git(ctx, integ, nil, "rev-parse", "--verify", "--quiet", branch+"^")
		if prevTree == tree && prevParent == base {
			head, _ = m.git(ctx, integ, nil, "rev-parse", branch)
		} else if head, err = m.git(ctx, ws, nil, "commit-tree", tree, "-p", base, "-m", "msn: task "+task+" result"); err != nil {
			return "", herr.Wrap(herr.UpstreamBroken, err, "seal: commit")
		}
	}
	if _, err := m.git(ctx, ws, nil, "push", "-q", "--force", integ, head+":"+branch); err != nil {
		return "", herr.Wrap(herr.UpstreamBroken, err, "seal: publish")
	}
	return head, nil
}
