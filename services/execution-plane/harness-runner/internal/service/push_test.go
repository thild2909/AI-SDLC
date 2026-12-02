package service

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
)

// originRepo creates a plain repository with one commit; returns its path and HEAD.
func originRepo(t *testing.T) (string, string, func(args ...string) string) {
	t.Helper()
	origin := t.TempDir()
	run := func(args ...string) string {
		out, err := exec.Command("git", append([]string{"-C", origin, "-c", "user.email=t@t", "-c", "user.name=t"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	run("init", "-q")
	write(t, origin, "README.md", "hello\n")
	run("add", "-A")
	run("commit", "-q", "-m", "init")
	return origin, run("rev-parse", "HEAD"), run
}

func publishFromOrigin(t *testing.T, m *SCM, origin, base, wi string) (*Service, *harnessv1.PublishResultRequest) {
	t.Helper()
	ctx := context.Background()
	ws := filepath.Join(m.Root, "acme", "T-1")
	if _, err := m.Prepare(ctx, ws, "acme", wi, origin, base); err != nil {
		t.Fatal(err)
	}
	write(t, ws, "src/a.ts", "export const a = 1\n")
	h, err := m.Seal(ctx, ws, "acme", wi, "T-1")
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{O: Options{SCM: m}, Svc: &clients.Set{Evidence: &clients.FakeEvidence{}}}
	s.Now = time.Now
	return s, &harnessv1.PublishResultRequest{Scope: &commonv1.TenantScope{TenantId: "acme", ProjectId: "p"}, WorkItemId: wi, Title: "Login",
		RepoRef: origin, BaseCommit: base, Heads: []*harnessv1.ResultHead{{TaskId: "T-1", HeadCommit: h}}}
}

func TestPublishResultPushesClonedResultToRemoteIdempotently(t *testing.T) {
	needGit(t)
	origin, base, run := originRepo(t)
	m := &SCM{Root: t.TempDir(), Checkout: true, Push: true}
	s, req := publishFromOrigin(t, m, origin, base, "wi-7")
	r1, err := s.PublishResult(context.Background(), req)
	if err != nil || !r1.Published || r1.PushedBranch != "msn/wi-wi-7" || r1.PushError != "" || r1.PushRemote != origin {
		t.Fatalf("%v %+v", err, r1)
	}
	if want := run("symbolic-ref", "--short", "HEAD"); r1.DefaultBranch != want {
		t.Fatalf("default branch %q, want %q", r1.DefaultBranch, want)
	}
	if got := run("rev-parse", "refs/heads/msn/wi-wi-7"); got != r1.HeadCommit {
		t.Fatalf("remote branch at %s, want the result %s", got, r1.HeadCommit)
	}
	r2, err := s.PublishResult(context.Background(), req)
	if err != nil || r2.PushedBranch != r1.PushedBranch || r2.HeadCommit != r1.HeadCommit || r2.PushError != "" {
		t.Fatalf("re-publish must push the same branch again harmlessly: %v %+v", err, r2)
	}
}

func TestPublishResultPushFailureDoesNotFailPublishing(t *testing.T) {
	needGit(t)
	origin, base, _ := originRepo(t)
	m := &SCM{Root: t.TempDir(), Checkout: true, Push: true, PushPrefix: "msn/result-"}
	s, req := publishFromOrigin(t, m, origin, base, "wi-8")
	integ := filepath.Join(m.Root, "acme", "_wi", "wi-8.git")
	if out, err := exec.Command("git", "-C", integ, "config", "remote.origin.url", "https://user:s3cret@127.0.0.1:1/none.git").CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	r, err := s.PublishResult(context.Background(), req)
	if err != nil || !r.Published || r.EvidenceId == "" || r.PushedBranch != "" || r.PushError == "" {
		t.Fatalf("push failure must leave the result published with push_error: %v %+v", err, r)
	}
	if strings.Contains(r.PushError, "s3cret") || strings.Contains(r.PushRemote, "s3cret") || r.PushRemote != "https://127.0.0.1:1/none.git" {
		t.Fatalf("credentials leaked: %q %q", r.PushError, r.PushRemote)
	}
}

func TestPublishResultPushSkippedWhenDisabledOrNotCloned(t *testing.T) {
	needGit(t)
	origin, base, _ := originRepo(t)
	m := &SCM{Root: t.TempDir(), Checkout: true} // Push off
	s, req := publishFromOrigin(t, m, origin, base, "wi-9")
	r, err := s.PublishResult(context.Background(), req)
	if err != nil || !r.Published || r.PushedBranch != "" || r.PushError != "" || !strings.Contains(r.PushSkippedReason, "MSN_HARNESS_RESULT_PUSH") {
		t.Fatalf("%v %+v", err, r)
	}
	if out, err := exec.Command("git", "-C", origin, "rev-parse", "--verify", "--quiet", "refs/heads/msn/wi-wi-9").CombinedOutput(); err == nil {
		t.Fatalf("nothing may be pushed when disabled: %s", out)
	}
	// a local baseline (dev stack: no repo_ref) is never pushed
	m2 := &SCM{Root: t.TempDir(), Push: true}
	heads := sealTasks(t, m2, "wi-10", map[string]map[string]string{"T-a": {"src/a.ts": "x\n"}})
	s2 := &Service{O: Options{SCM: m2}, Svc: &clients.Set{Evidence: &clients.FakeEvidence{}}}
	s2.Now = time.Now
	r2, err := s2.PublishResult(context.Background(), &harnessv1.PublishResultRequest{Scope: &commonv1.TenantScope{TenantId: "acme"}, WorkItemId: "wi-10",
		Heads: []*harnessv1.ResultHead{{TaskId: "T-a", HeadCommit: heads["T-a"]}}})
	if err != nil || !r2.Published || r2.PushedBranch != "" || r2.PushSkippedReason == "" {
		t.Fatalf("%v %+v", err, r2)
	}
}

func TestRedactRemote(t *testing.T) {
	for in, want := range map[string]string{
		"https://x-access-token:tok@github.com/acme/app.git": "https://github.com/acme/app.git",
		"https://github.com/acme/app":                        "https://github.com/acme/app",
		"git@github.com:acme/app.git":                        "git@github.com:acme/app.git",
		"/srv/repos/app":                                     "/srv/repos/app",
	} {
		if got := redactRemote(in); got != want {
			t.Errorf("redactRemote(%q) = %q, want %q", in, got, want)
		}
	}
}
