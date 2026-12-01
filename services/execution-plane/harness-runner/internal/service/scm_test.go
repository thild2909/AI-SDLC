package service

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

func needGit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
}

func write(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o640); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, dir, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return ""
	}
	return string(b)
}

// builder → verifier: the verifier's workspace starts from the builder's published result (the original gap).
func TestSCMChainsUpstreamResultsAndMergesFanIn(t *testing.T) {
	needGit(t)
	ctx := context.Background()
	m := &SCM{Root: t.TempDir()}
	ws := func(task string) string { return filepath.Join(m.Root, "acme", task) }

	base, err := m.Prepare(ctx, ws("T-dev-a"), "acme", "wi-1", "", "abc123") // external sha unknown locally: ignored
	if err != nil || base == "" {
		t.Fatalf("prepare: %v %q", err, base)
	}
	if _, err := m.Prepare(ctx, ws("T-dev-b"), "acme", "wi-1", "", ""); err != nil {
		t.Fatal(err)
	}
	write(t, ws("T-dev-a"), "src/a.ts", "export const a = 1\n")
	write(t, ws("T-dev-b"), "src/b.ts", "export const b = 2\n")
	headA, err := m.Seal(ctx, ws("T-dev-a"), "acme", "wi-1", "T-dev-a")
	if err != nil || headA == base {
		t.Fatalf("seal a: %v %s", err, headA)
	}
	headB, err := m.Seal(ctx, ws("T-dev-b"), "acme", "wi-1", "T-dev-b")
	if err != nil {
		t.Fatal(err)
	}
	// sealing again without changes is idempotent
	if again, err := m.Seal(ctx, ws("T-dev-a"), "acme", "wi-1", "T-dev-a"); err != nil || again != headA {
		t.Fatalf("reseal %v %s != %s", err, again, headA)
	}
	// single upstream: the verifier sees the builder's change
	if _, err := m.Prepare(ctx, ws("T-verify-a"), "acme", "wi-1", "", headA); err != nil {
		t.Fatal(err)
	}
	if read(t, ws("T-verify-a"), "src/a.ts") != "export const a = 1\n" {
		t.Fatal("verifier must see the builder's change")
	}
	// fan-in: both results merged before the agent starts
	merged, err := m.Prepare(ctx, ws("T-verify"), "acme", "wi-1", "", headA+","+headB)
	if err != nil {
		t.Fatal(err)
	}
	if read(t, ws("T-verify"), "src/a.ts") == "" || read(t, ws("T-verify"), "src/b.ts") == "" || merged == headA || merged == headB {
		t.Fatalf("fan-in merge missing files (head %s)", merged)
	}
	// resume: an existing workspace is reused unchanged
	write(t, ws("T-verify"), "notes.txt", "wip")
	if h, err := m.Prepare(ctx, ws("T-verify"), "acme", "wi-1", "", headA); err != nil || h != merged || read(t, ws("T-verify"), "notes.txt") != "wip" {
		t.Fatalf("resume must keep the workspace: %v %s", err, h)
	}
	// other work items / tenants are separate integration repos
	if _, err := m.Prepare(ctx, ws("T-other"), "acme", "wi-2", "", headA); err != nil {
		t.Fatal(err)
	}
	if read(t, ws("T-other"), "src/a.ts") != "" {
		t.Fatal("work items must not share results")
	}
}

func TestSCMConflictingUpstreamsRefuseTheTask(t *testing.T) {
	needGit(t)
	ctx := context.Background()
	m := &SCM{Root: t.TempDir()}
	ws := func(task string) string { return filepath.Join(m.Root, "acme", task) }
	for _, task := range []string{"T-1", "T-2"} {
		if _, err := m.Prepare(ctx, ws(task), "acme", "wi", "", ""); err != nil {
			t.Fatal(err)
		}
		write(t, ws(task), "src/same.ts", "owner "+task+"\n")
	}
	h1, _ := m.Seal(ctx, ws("T-1"), "acme", "wi", "T-1")
	h2, _ := m.Seal(ctx, ws("T-2"), "acme", "wi", "T-2")
	_, err := m.Prepare(ctx, ws("T-3"), "acme", "wi", "", h1+" "+h2)
	if herr.CodeOf(err) != herr.Conflict || !strings.Contains(err.Error(), "src/same.ts") {
		t.Fatalf("conflict must refuse the task, got %v", err)
	}
}

func TestSCMCheckoutClonesRepoRefAndRequiresKnownBase(t *testing.T) {
	needGit(t)
	ctx := context.Background()
	origin := t.TempDir()
	run := func(args ...string) string {
		out, err := exec.Command("git", append([]string{"-C", origin, "-c", "user.email=t@t", "-c", "user.name=t"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	run("init", "-q")
	write(t, origin, "README.md", "hello\n")
	run("add", "-A")
	run("commit", "-q", "-m", "init")
	sha := run("rev-parse", "HEAD")
	m := &SCM{Root: t.TempDir(), Checkout: true}
	ws := filepath.Join(m.Root, "acme", "T-1")
	h, err := m.Prepare(ctx, ws, "acme", "wi", origin, sha)
	if err != nil || h != sha || read(t, ws, "README.md") != "hello\n" {
		t.Fatalf("checkout: %v %s", err, h)
	}
	_, err = m.Prepare(ctx, filepath.Join(m.Root, "acme", "T-2"), "acme", "wi", origin, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef")
	if herr.CodeOf(err) != herr.NotFound {
		t.Fatalf("unknown base with a real checkout must fail, got %v", err)
	}
}

func TestSplitBases(t *testing.T) {
	got := SplitBases(" a, b  a\tc ,")
	if strings.Join(got, "|") != "a|b|c" {
		t.Fatalf("%v", got)
	}
}

// A session that reaches ready-for-verification publishes its workspace result: the outcome's head_commit is the
// task branch in the work item's integration repository (what dependants and the verifier start from).
func TestReadySessionPublishesHeadCommit(t *testing.T) {
	needGit(t)
	root := t.TempDir()
	e := newEnv(t, happy, func(o *Options) { o.WorkspaceRoot = root; o.SCM = &SCM{Root: root} })
	c := contractPB(true)
	ts, err := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "scm1", FencingToken: 1, Contract: c})
	if err != nil {
		t.Fatal(err)
	}
	out := await(t, e.svc, ref(ts))
	if out.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION || out.HeadCommit == "" {
		t.Fatalf("outcome %v head %q (%s)", out.Outcome, out.HeadCommit, out.Reason)
	}
	integ := filepath.Join(root, c.Scope.TenantId, "_wi", c.WorkItemId+".git")
	b, err := exec.Command("git", "-C", integ, "rev-parse", "refs/heads/task/"+c.TaskId).CombinedOutput()
	if err != nil || strings.TrimSpace(string(b)) != out.HeadCommit {
		t.Fatalf("published task branch %q != head %q (%v)", strings.TrimSpace(string(b)), out.HeadCommit, err)
	}
}

// Sealing never moves the workspace HEAD: a rerun of the same task (needs_fix) still sees the WHOLE task change as its
// diff (completion guard, entropy audit, review evidence), not only the latest delta.
func TestSealKeepsWorkspaceAtBase(t *testing.T) {
	needGit(t)
	ctx := context.Background()
	m := &SCM{Root: t.TempDir()}
	ws := filepath.Join(m.Root, "acme", "T-1")
	base, err := m.Prepare(ctx, ws, "acme", "wi", "", "")
	if err != nil {
		t.Fatal(err)
	}
	write(t, ws, "src/x.ts", "x\n")
	head, err := m.Seal(ctx, ws, "acme", "wi", "T-1")
	if err != nil || head == base {
		t.Fatalf("seal %v %s", err, head)
	}
	if h, _ := m.git(ctx, ws, nil, "rev-parse", "HEAD"); h != base {
		t.Fatalf("workspace HEAD moved to %s", h)
	}
	if st, _ := m.git(ctx, ws, nil, "status", "--porcelain", "--untracked-files=all"); !strings.Contains(st, "src/x.ts") {
		t.Fatalf("task change must stay visible as a diff, status=%q", st)
	}
}
