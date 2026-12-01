//go:build integration

package service

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func openAdminPg(t *testing.T) *state.PgStore {
	t.Helper()
	ctx := context.Background()
	url := os.Getenv("MSN_DATABASE_URL")
	if url == "" {
		url = "postgresql://msn:msn_dev_password@localhost:15432/msn"
	}
	pg, err := state.NewPgStore(ctx, url)
	if err != nil || pg.Ping(ctx) != nil {
		t.Skipf("postgres not reachable: %v", err)
	}
	_, file, _, _ := runtime.Caller(0)
	for _, m := range []string{"0015_harness.sql", "0020_harness_ops.sql"} {
		sql, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "..", "db", "postgres", "migrations", m))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pg.Pool.Exec(ctx, string(sql)); err != nil {
			t.Fatalf("apply %s: %v", m, err)
		}
	}
	t.Cleanup(pg.Close)
	return pg
}

// Operator flow on the real PostgreSQL store (RLS): a session pauses on a policy ask, the operator lists it, reads
// its timeline, records a resume request; the lease holder's Resume honours it; another tenant sees nothing.
func TestAdminOnPostgresResumeRequestHonoured(t *testing.T) {
	pg := openAdminPg(t)
	ctx := context.Background()
	tenant, other := "t_adm_"+randHex(4), "t_oth_"+randHex(4)
	approved := atomic.Bool{}
	policy := &clients.FakePolicy{Rule: func(r *platformv1.PolicyRequest) (string, string, error) {
		if r.Action == "shell.exec" && strings.Contains(fmt.Sprint(r.Args.AsMap()["args"]), "publish") && !(approved.Load() && r.Args.AsMap()["__msn_approval"] != nil) {
			return "ask", "publishing needs approval", nil
		}
		return "allow", "", nil
	}}
	svcs := &clients.Set{Policy: policy, Evidence: &clients.FakeEvidence{}, Inbox: &clients.FakeInbox{}, Events: &clients.FakeEvents{}, Guard: &clients.FakeGuard{},
		Context: &clients.FakeContext{}, Memory: &clients.FakeMemory{}, Attribution: &clients.FakeAttribution{}, Tools: &clients.FakeTools{}}
	reg := hooks.NewRegistry()
	loop.RegisterDefaultHooks(reg)
	sm := &state.Manager{Store: pg, Now: time.Now, IDs: func(p string) string { return p + "_" + randHex(8) }}
	factory := func(string, adapters.Spawner) (adapters.Executor, error) {
		return adapters.NewMock(adapters.MockOptions{Turns: []adapters.MockTurn{
			adapters.Turn(adapters.Ev.Tool("shell.exec", map[string]any{"command": "npm publish"}, "pub1")),
			adapters.Turn(adapters.Ev.Claim("done")),
		}}), nil
	}
	o := Options{RunnerID: "r-it", HarnessVersion: "it", MaxSessions: 2, AllowMock: true, DefaultAdapter: "mock", PolicyBundleHash: "pb",
		Images: map[sandbox.ProfileID]sandbox.ImageRef{sandbox.DevBuild: img}, HookPublicURL: "http://h", InterruptGrace: 100 * time.Millisecond}
	svc := New(o, pg, sm, sandbox.NewManager(sandbox.ManagerOptions{Driver: fakeSandboxDriver()}), svcs, router.New(router.Config{}), hooks.NewEngine(reg, hooks.Standard), factory, nil)
	a := NewAdmin(svc)

	c := contractPB(true)
	c.Scope.TenantId = tenant
	ts, err := svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k_" + randHex(4), FencingToken: 1, Contract: c})
	if err != nil {
		t.Fatal(err)
	}
	r := &harnessv1.SessionRef{TenantId: tenant, SessionId: ts.SessionId}
	out := await(t, svc, r)
	if out.Outcome != harnessv1.Outcome_OUTCOME_PAUSED {
		t.Fatalf("%+v", out)
	}
	ls, err := a.ListSessions(ctx, &harnessv1.ListSessionsRequest{TenantId: tenant, States: []string{StPaused}})
	if err != nil || len(ls.Sessions) != 1 || ls.Sessions[0].SessionId != ts.SessionId {
		t.Fatalf("%v %+v", err, ls)
	}
	if x, _ := a.ListSessions(ctx, &harnessv1.ListSessionsRequest{TenantId: other}); len(x.Sessions) != 0 {
		t.Fatal("RLS: other tenant lists the session")
	}
	d, err := a.GetSession(ctx, r)
	if err != nil || !d.Journal.ChainValid || len(d.Steps) == 0 || d.Steps[0].ToolCalls[0].Verdict != "ask" {
		t.Fatalf("%v %+v", err, d.GetSteps())
	}
	if _, err := a.GetSession(ctx, &harnessv1.SessionRef{TenantId: other, SessionId: ts.SessionId}); status.Code(err) != codes.NotFound {
		t.Fatalf("cross-tenant get: %v", err)
	}
	rr, err := a.ResumeFromCheckpoint(ctx, &harnessv1.ResumeFromCheckpointRequest{Session: r, CheckpointId: out.CheckpointId, Actor: "user:lead", Reason: "approved"})
	if err != nil || rr.Status != state.RRPending {
		t.Fatalf("%v %+v", err, rr)
	}
	approved.Store(true)
	if _, err := svc.Resume(ctx, &harnessv1.ResumeRequest{Session: r, FencingToken: 2}); err != nil {
		t.Fatal(err)
	}
	if o2 := await(t, svc, r); o2.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION {
		t.Fatalf("%+v", o2)
	}
	reqs, _ := pg.ListResumeRequests(ctx, tenant, ts.SessionId)
	if len(reqs) != 1 || reqs[0].Status != state.RRHonoured || reqs[0].HonouredFencingToken != 2 {
		t.Fatalf("%+v", reqs)
	}
	if x, _ := pg.ListResumeRequests(ctx, other, ts.SessionId); len(x) != 0 {
		t.Fatal("RLS: other tenant sees resume requests")
	}
}
