//go:build integration

package service

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/docker/docker/client"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

func pinnedImage(t *testing.T, ref string) sandbox.ImageRef {
	t.Helper()
	cli, err := client.NewClientWithOpts(client.FromEnv, client.WithAPIVersionNegotiation())
	if err != nil {
		t.Skip(err)
	}
	defer cli.Close()
	ins, err := cli.ImageInspect(context.Background(), ref)
	if err != nil {
		t.Skipf("image %s not available locally (docker pull %s): %v", ref, ref, err)
	}
	for _, rd := range ins.RepoDigests {
		if name, dg, ok := strings.Cut(rd, "@"); ok && sandbox.ImageDigestRe.MatchString(dg) {
			return sandbox.ImageRef{Ref: name, Digest: dg}
		}
	}
	t.Skip("no repo digest")
	return sandbox.ImageRef{}
}

// End-to-end: real PostgreSQL state store (RLS) + real hardened Docker sandbox + git inside the sandbox,
// MockExecutor driving harness-mediated tools, fake sibling services. Asserts READY_FOR_VERIFICATION with
// evidence, a verifiable hash chain in Postgres, and sandbox teardown.
func TestE2EPostgresDockerSandbox(t *testing.T) {
	img := pinnedImage(t, "alpine/git:latest")
	ctx := context.Background()
	url := os.Getenv("MSN_DATABASE_URL")
	if url == "" {
		url = "postgresql://msn:msn_dev_password@localhost:15432/msn"
	}
	pg, err := state.NewPgStore(ctx, url)
	if err != nil || pg.Ping(ctx) != nil {
		t.Skipf("postgres not reachable: %v", err)
	}
	defer pg.Close()
	_, file, _, _ := runtime.Caller(0)
	sql, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "..", "db", "postgres", "migrations", "0015_harness.sql"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Pool.Exec(ctx, string(sql)); err != nil {
		t.Fatal(err)
	}
	drv, err := sandbox.NewDockerDriver(sandbox.DockerOptions{KillableExec: true})
	if err != nil {
		t.Skip(err)
	}
	defer drv.Close()
	mgr := sandbox.NewManager(sandbox.ManagerOptions{Driver: drv, AllowWeakerIsolation: true, Signer: sandbox.HMACSigner("it", []byte("k"))})
	ev := &clients.FakeEvidence{}
	svcs := &clients.Set{Policy: &clients.FakePolicy{}, Evidence: ev, Inbox: &clients.FakeInbox{}, Events: &clients.FakeEvents{}, Guard: &clients.FakeGuard{},
		Context: &clients.FakeContext{}, Memory: &clients.FakeMemory{}, Attribution: &clients.FakeAttribution{}}
	reg := hooks.NewRegistry()
	loop.RegisterDefaultHooks(reg)
	sm := &state.Manager{Store: pg, Now: time.Now, IDs: func(p string) string { return p + "_" + randHex(8) }}
	factory := func(string, adapters.Spawner) (adapters.Executor, error) {
		return adapters.NewMock(adapters.MockOptions{Turns: []adapters.MockTurn{
			adapters.Turn(adapters.Ev.Tool("shell.exec", map[string]any{"command": "git init -q . && git -c user.email=h@msn -c user.name=harness commit -q --allow-empty -m base && echo ok"}, "git1")),
			adapters.Turn(adapters.Ev.Tool("fs.write", map[string]any{"path": "src/login.ts", "content": "export const login = (u: string) => u.length > 0;\n"}, "w1"),
				adapters.Ev.Tool("check.run", map[string]any{"check_id": "lint", "command": "test -f src/login.ts"}, "c1")),
			adapters.Turn(adapters.Ev.Claim("login implemented")),
		}}), nil
	}
	svc := New(Options{RunnerID: "it", HarnessVersion: "0.1.0-it", MaxSessions: 1, AllowMock: true, DefaultAdapter: "mock", PolicyBundleHash: "pb_it",
		Images: map[sandbox.ProfileID]sandbox.ImageRef{sandbox.DevBuild: img}, EgressDefaults: map[string]string{"org": "acme"}, HookPublicURL: "http://harness:8461"},
		pg, sm, mgr, svcs, router.New(router.Config{}), hooks.NewEngine(reg, hooks.Standard), factory, nil)

	c := contractPB(true)
	c.Scope.TenantId = "t_e2e_" + randHex(4)
	ts, err := svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "e2e", FencingToken: 1, Contract: c})
	if err != nil {
		t.Fatal(err)
	}
	actx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	o, err := svc.AwaitOutcome(actx, &harnessv1.SessionRef{TenantId: c.Scope.TenantId, SessionId: ts.SessionId})
	if err != nil {
		t.Fatal(err)
	}
	if o.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION {
		t.Fatalf("outcome %s: %s", o.Outcome, o.Reason)
	}
	if o.HeadCommit == "" || len(o.EvidenceIds) < 3 {
		t.Fatalf("outcome %+v", o)
	}
	// the completion evidence lists the file changed inside the sandbox (git diff in the container)
	found := false
	for _, r := range ev.Records {
		m := r.AsMap()
		if m["kind"] == "harness_completion" {
			files, _ := m["data"].(map[string]any)["changed_files"].([]any)
			for _, f := range files {
				if f == "src/login.ts" {
					found = true
				}
			}
		}
	}
	if !found {
		t.Fatal("completion evidence must list src/login.ts from the in-sandbox git diff")
	}
	j, err := pg.ReadJournal(ctx, c.Scope.TenantId, c.TaskId, 0)
	if err != nil || len(j) == 0 {
		t.Fatalf("journal %v", err)
	}
	if ok, at := state.VerifyChain(j); !ok {
		t.Fatalf("postgres journal chain broken at %d", at)
	}
	sr, _ := pg.GetSession(ctx, c.Scope.TenantId, ts.SessionId)
	if sr == nil || sr.State != StReady {
		t.Fatalf("session row %+v", sr)
	}
	// the sandbox container is removed after the terminal outcome
	box := e2eSandboxID(svc, ts.SessionId)
	if b, ok := mgr.Get(box); !ok || b.Status != sandbox.StatusDestroyed {
		t.Fatalf("sandbox %s not destroyed", box)
	}
	if _, err := drv.Inspect(ctx, drv.ContainerName(box)); err == nil {
		t.Fatal("container still exists")
	}
}

func e2eSandboxID(s *Service, id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.sessions[id]
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.sandboxID
}
