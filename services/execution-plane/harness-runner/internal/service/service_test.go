package service

import (
	"context"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

var img = sandbox.ImageRef{Ref: "registry.msn.internal/dev-build", Digest: "sha256:" + strings.Repeat("d", 64)}

type env struct {
	svc    *Service
	store  *state.MemStore
	driver *sandbox.FakeDriver
	policy *clients.FakePolicy
	inbox  *clients.FakeInbox
	turns  func() []adapters.MockTurn
	execs  []*adapters.MockExecutor
	mu     sync.Mutex
}

func fakeSandboxDriver() *sandbox.FakeDriver {
	d := sandbox.NewFakeDriver()
	var fp atomic.Int64
	d.Respond = func(argv []string, o sandbox.ExecOptions) sandbox.ExecResult {
		cmd := strings.Join(argv, " ")
		switch {
		case strings.Contains(cmd, "git diff HEAD --no-color -U0"):
			_, _ = o.Stdout.Write([]byte("BASE abc123\ndiff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n"))
		case strings.Contains(cmd, "git rev-parse HEAD 2>/dev/null; git status"):
			_, _ = o.Stdout.Write([]byte(fmt.Sprintf("fp-%d", fp.Add(1))))
		default:
			_, _ = o.Stdout.Write([]byte("ok"))
		}
		return sandbox.ExecResult{}
	}
	return d
}

func newEnv(t *testing.T, turns func() []adapters.MockTurn, mut ...func(*Options)) *env {
	t.Helper()
	e := &env{store: state.NewMemStore(), driver: fakeSandboxDriver(), policy: &clients.FakePolicy{}, inbox: &clients.FakeInbox{}, turns: turns}
	sm := &state.Manager{Store: e.store, Now: time.Now, IDs: func(p string) string { return p + "_" + randHex(6) }}
	mgr := sandbox.NewManager(sandbox.ManagerOptions{Driver: e.driver})
	svc := &clients.Set{Policy: e.policy, Evidence: &clients.FakeEvidence{}, Inbox: e.inbox, Events: &clients.FakeEvents{}, Guard: &clients.FakeGuard{},
		Context: &clients.FakeContext{}, Memory: &clients.FakeMemory{}, Attribution: &clients.FakeAttribution{}, Tools: &clients.FakeTools{}}
	reg := hooks.NewRegistry()
	loop.RegisterDefaultHooks(reg)
	o := Options{RunnerID: "r1", HarnessVersion: "0.1.0", MaxSessions: 2, AllowMock: true, DefaultAdapter: "mock", PolicyBundleHash: "pb",
		Images: map[sandbox.ProfileID]sandbox.ImageRef{sandbox.DevBuild: img}, EgressDefaults: map[string]string{"org": "acme"}, HookPublicURL: "http://harness:8461", InterruptGrace: 100 * time.Millisecond}
	for _, m := range mut {
		m(&o)
	}
	factory := func(adapter string, sp adapters.Spawner) (adapters.Executor, error) {
		m := adapters.NewMock(adapters.MockOptions{Turns: e.turns()})
		e.mu.Lock()
		e.execs = append(e.execs, m)
		e.mu.Unlock()
		return m, nil
	}
	e.svc = New(o, e.store, sm, mgr, svc, router.New(router.Config{}), hooks.NewEngine(reg, hooks.Standard), factory, nil)
	return e
}

func contractPB(ac bool) *commonv1.TaskContract {
	c := &commonv1.TaskContract{TaskId: "t_" + randHex(4), WorkItemId: "wi_1", Scope: &commonv1.TenantScope{TenantId: "t_acme", ProjectId: "p_shop"},
		Role: commonv1.AgentRole_AGENT_ROLE_DEVELOPER, Goal: "Implement login", RiskTier: commonv1.RiskTier_RISK_TIER_T1, RepoRef: "github.com/acme/shop",
		Budget: &commonv1.Budget{Tokens: 100000, Usd: 5, WallClockSec: 3600, ToolCalls: 50}}
	if ac {
		c.Acceptance = []*commonv1.AcceptanceCriterion{{AcId: "AC-1", Statement: "valid credentials return a token", VerificationMethods: []string{"unit_test"}}}
	}
	return c
}

func happy() []adapters.MockTurn {
	return []adapters.MockTurn{
		adapters.Turn(adapters.Ev.Tool("fs.write", map[string]any{"path": "src/a.ts", "content": "export const a = 2;"}, "w1")),
		adapters.Turn(adapters.Ev.Claim("done")),
	}
}

func ref(r *harnessv1.TaskSession) *harnessv1.SessionRef {
	return &harnessv1.SessionRef{TenantId: "t_acme", SessionId: r.SessionId}
}

func await(t *testing.T, s *Service, r *harnessv1.SessionRef) *harnessv1.TaskOutcome {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	o, err := s.AwaitOutcome(ctx, r)
	if err != nil {
		t.Fatal(err)
	}
	return o
}

func TestStartTaskRunsToReadyForVerificationIdempotently(t *testing.T) {
	e := newEnv(t, happy)
	ctx := context.Background()
	c := contractPB(true)
	ts, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k1", FencingToken: 1, Contract: c})
	if err != nil {
		t.Fatal(err)
	}
	again, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k1", FencingToken: 1, Contract: c})
	if err != nil || again.SessionId != ts.SessionId {
		t.Fatalf("idempotency: %v %v", err, again)
	}
	o := await(t, e.svc, ref(ts))
	if o.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION || len(o.EvidenceIds) == 0 || o.AttestationDigest == "" {
		t.Fatalf("%+v", o)
	}
	st, _ := e.svc.GetStatus(ctx, ref(ts))
	if st.State != StReady || st.Turn != 2 {
		t.Fatalf("%+v", st)
	}
	if len(e.driver.Destroyed) != 1 {
		t.Fatal("sandbox not destroyed after terminal outcome")
	}
	if c0 := e.driver.Created[0]; c0.Image != img || c0.Profile.ID != sandbox.DevBuild {
		t.Fatalf("sandbox %+v", c0)
	}
	sr, _ := e.store.GetSession(ctx, "t_acme", ts.SessionId)
	if sr == nil || sr.State != StReady || len(sr.Outcome) == 0 {
		t.Fatalf("persisted %+v", sr)
	}
	// a fresh service instance (runner restart) answers idempotent StartTask from the store
	e2 := newEnv(t, happy)
	e2.svc.Store, e2.svc.State.Store = e.store, e.store
	r2, err := e2.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k1", FencingToken: 1, Contract: c})
	if err != nil || r2.SessionId != ts.SessionId || r2.State != StReady {
		t.Fatalf("after restart: %v %+v", err, r2)
	}
}

func TestBlockedSpecRefused(t *testing.T) {
	e := newEnv(t, happy)
	ts, err := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(false)})
	if err != nil || ts.State != StRefused {
		t.Fatalf("%v %+v", err, ts)
	}
	o := await(t, e.svc, ref(ts))
	if o.Outcome != harnessv1.Outcome_OUTCOME_REFUSED || o.Error.Code != commonv1.ErrorCode_ERROR_CODE_BLOCKED_SPEC {
		t.Fatalf("%+v", o)
	}
	if len(e.driver.Created) != 0 {
		t.Fatal("no sandbox for a refused spec")
	}
}

func TestStaleFencingAndBadRequests(t *testing.T) {
	e := newEnv(t, happy)
	ctx := context.Background()
	c := contractPB(true)
	ts, _ := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "a", FencingToken: 5, Contract: c})
	await(t, e.svc, ref(ts))
	_, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "b", FencingToken: 3, Contract: c})
	if status.Code(err) != codes.Aborted || !strings.Contains(err.Error(), "STALE_FENCING_TOKEN") {
		t.Fatalf("stale: %v", err)
	}
	if _, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{FencingToken: 1, Contract: c}); status.Code(err) != codes.InvalidArgument {
		t.Fatal("idempotency key required")
	}
	if _, err := e.svc.Cancel(ctx, &harnessv1.CancelRequest{Session: ref(ts), Actor: "x"}); status.Code(err) != codes.InvalidArgument {
		t.Fatal("cancel requires a cause")
	}
	if _, err := e.svc.GetStatus(ctx, &harnessv1.SessionRef{TenantId: "other", SessionId: ts.SessionId}); status.Code(err) != codes.NotFound {
		t.Fatal("cross-tenant status must be NotFound")
	}
}

func TestMissingImageRefusesWithoutAttestation(t *testing.T) {
	e := newEnv(t, happy, func(o *Options) { o.Images = map[sandbox.ProfileID]sandbox.ImageRef{} })
	ts, _ := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true)})
	o := await(t, e.svc, ref(ts))
	if o.Outcome != harnessv1.Outcome_OUTCOME_REFUSED || o.Error.Code != commonv1.ErrorCode_ERROR_CODE_SANDBOX_NOT_ATTESTED || len(e.execs) != 0 {
		t.Fatalf("%+v", o)
	}
}

func TestPauseAskThenResumeWithHigherToken(t *testing.T) {
	approved := atomic.Bool{}
	e := newEnv(t, func() []adapters.MockTurn {
		return []adapters.MockTurn{
			adapters.Turn(adapters.Ev.Tool("fs.write", map[string]any{"path": "src/a.ts", "content": "x"}, "w1"), adapters.Ev.Tool("shell.exec", map[string]any{"command": "npm publish"}, "pub1")),
			adapters.Turn(adapters.Ev.Claim("done")),
		}
	})
	e.policy.Rule = func(r *platformv1.PolicyRequest) (string, string, error) {
		if r.Action == "shell.exec" && strings.Contains(fmt.Sprint(r.Args.AsMap()["args"]), "publish") {
			if approved.Load() && r.Args.AsMap()["__msn_approval"] != nil {
				return "allow", "", nil
			}
			return "ask", "publishing needs approval", nil
		}
		return "allow", "", nil
	}
	ctx := context.Background()
	ts, _ := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true)})
	o := await(t, e.svc, ref(ts))
	if o.Outcome != harnessv1.Outcome_OUTCOME_PAUSED || o.InboxItemId == "" || o.CheckpointId == "" {
		t.Fatalf("%+v", o)
	}
	if _, err := e.svc.Resume(ctx, &harnessv1.ResumeRequest{Session: ref(ts), FencingToken: 1}); status.Code(err) != codes.Aborted {
		t.Fatalf("same token resume: %v", err)
	}
	approved.Store(true)
	if _, err := e.svc.Resume(ctx, &harnessv1.ResumeRequest{Session: ref(ts), FencingToken: 2, CheckpointId: o.CheckpointId}); err != nil {
		t.Fatal(err)
	}
	o2 := await(t, e.svc, ref(ts))
	if o2.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION {
		t.Fatalf("%+v", o2)
	}
	if len(e.driver.Created) != 1 {
		t.Fatal("sandbox must be reused across pause/resume while attested")
	}
}

func TestDrainPausesRunningSessions(t *testing.T) {
	started := make(chan struct{})
	e := newEnv(t, func() []adapters.MockTurn {
		slow := adapters.TurnFn(func(adapters.MockTurnContext) ([]adapters.Event, error) {
			close(started)
			time.Sleep(150 * time.Millisecond)
			return []adapters.Event{adapters.Ev.Tool("fs.write", map[string]any{"path": "src/a.ts", "content": "x"}, "")}, nil
		})
		return []adapters.MockTurn{slow, adapters.Turn(adapters.Ev.Claim("done"))}
	})
	ts, _ := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true)})
	<-started
	paused, unfinished := e.svc.Drain(time.Now().Add(3 * time.Second))
	if len(paused) != 1 || len(unfinished) != 0 {
		t.Fatalf("paused %v unfinished %v", paused, unfinished)
	}
	o := await(t, e.svc, ref(ts))
	if o.Outcome != harnessv1.Outcome_OUTCOME_PAUSED || o.CheckpointId == "" {
		t.Fatalf("%+v", o)
	}
	cp, _ := e.store.LatestCheckpoint(context.Background(), "t_acme", ts.TaskId)
	if cp == nil || cp.Kind != state.CPPause {
		t.Fatalf("checkpoint %+v", cp)
	}
	if _, err := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "k2", FencingToken: 1, Contract: contractPB(true)}); status.Code(err) != codes.Unavailable {
		t.Fatalf("draining runner must refuse new work: %v", err)
	}
}

func TestCancelRunning(t *testing.T) {
	gate := make(chan struct{})
	e := newEnv(t, func() []adapters.MockTurn {
		return []adapters.MockTurn{adapters.TurnFn(func(adapters.MockTurnContext) ([]adapters.Event, error) {
			<-gate
			return []adapters.Event{adapters.Ev.Text("x")}, nil
		}), adapters.Turn(adapters.Ev.Claim("x"))}
	})
	ctx := context.Background()
	ts, _ := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true)})
	for i := 0; i < 100; i++ {
		st, _ := e.svc.GetStatus(ctx, ref(ts))
		if st.State == StRunning {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := e.svc.Cancel(ctx, &harnessv1.CancelRequest{Session: ref(ts), Cause: "requirements changed", Actor: "user:po"}); err != nil {
		t.Fatal(err)
	}
	close(gate)
	o := await(t, e.svc, ref(ts))
	if o.Outcome != harnessv1.Outcome_OUTCOME_CANCELLED || !strings.Contains(o.Reason, "requirements changed") {
		t.Fatalf("%+v", o)
	}
}

func TestNativeHookAuthentication(t *testing.T) {
	e := newEnv(t, happy)
	if _, err := e.svc.HandleNativeHook(context.Background(), "nope", "x", hooks.WireRequest{}); err != hooks.ErrUnauthorized {
		t.Fatal("unknown session accepted")
	}
	ts, _ := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true)})
	await(t, e.svc, ref(ts))
	if _, err := e.svc.HandleNativeHook(context.Background(), ts.SessionId, "wrong", hooks.WireRequest{}); err != hooks.ErrUnauthorized {
		t.Fatal("wrong token accepted")
	}
}

func TestGRPCStreamEventsAndHealth(t *testing.T) {
	e := newEnv(t, happy)
	lis := bufconn.Listen(1 << 20)
	srv := grpc.NewServer()
	harnessv1.RegisterHarnessServiceServer(srv, e.svc)
	go func() { _ = srv.Serve(lis) }()
	defer srv.Stop()
	conn, err := grpc.NewClient("passthrough:///buf", grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return lis.Dial() }),
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	cl := harnessv1.NewHarnessServiceClient(conn)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ts, err := cl.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "g1", FencingToken: 1, Contract: contractPB(true), AdapterHint: "mock"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cl.AwaitOutcome(ctx, ref(ts)); err != nil {
		t.Fatal(err)
	}
	st, err := cl.StreamEvents(ctx, ref(ts))
	if err != nil {
		t.Fatal(err)
	}
	var types []string
	var last int64
	for {
		ev, err := st.Recv()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if ev.Seq <= last {
			t.Fatal("seq must increase")
		}
		last = ev.Seq
		types = append(types, ev.Type)
	}
	joined := strings.Join(types, ",")
	for _, w := range []string{"sandbox", "harness.session_started", "turn.started", "tool.completed", "completion.claimed", "harness.task_ready_for_verification", "harness.outcome"} {
		if !strings.Contains(joined, w) {
			t.Fatalf("stream %v missing %s", types, w)
		}
	}
	if _, err := cl.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "g2", FencingToken: 1, Contract: contractPB(true), AdapterHint: "gemini"}); status.Code(err) != codes.InvalidArgument {
		t.Fatalf("unknown adapter: %v", err)
	}
}

// blockingTurns: the first turn blocks until gate is closed (keeps the session executing).
func blockingTurns(gate chan struct{}) func() []adapters.MockTurn {
	return func() []adapters.MockTurn {
		return []adapters.MockTurn{adapters.TurnFn(func(adapters.MockTurnContext) ([]adapters.Event, error) {
			<-gate
			return []adapters.Event{adapters.Ev.Tool("fs.write", map[string]any{"path": "src/a.ts", "content": "x"}, "")}, nil
		}), adapters.Turn(adapters.Ev.Claim("done"))}
	}
}

func waitState(t *testing.T, s *Service, r *harnessv1.SessionRef, want string) {
	t.Helper()
	for i := 0; i < 300; i++ {
		if st, _ := s.GetStatus(context.Background(), r); st != nil && st.State == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("session never reached %s", want)
}

// A StartTask refused as Busy must not advance the fence under the live session (its writes would go stale).
func TestBusyStartTaskDoesNotAdvanceFence(t *testing.T) {
	gate := make(chan struct{})
	e := newEnv(t, blockingTurns(gate))
	ctx := context.Background()
	c := contractPB(true)
	ts, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k1", FencingToken: 1, Contract: c})
	if err != nil {
		t.Fatal(err)
	}
	waitState(t, e.svc, ref(ts), StRunning)
	if _, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k2", FencingToken: 7, Contract: c}); err == nil || !strings.Contains(err.Error(), "BUSY") {
		t.Fatalf("want BUSY, got %v", err)
	}
	if cur, _ := e.store.CurrentFence(ctx, "t_acme", c.TaskId); cur != 1 {
		t.Fatalf("fence advanced to %d by a refused StartTask", cur)
	}
	close(gate)
	if o := await(t, e.svc, ref(ts)); o.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION {
		t.Fatalf("live session broken: %+v", o)
	}
}

// Pause that does not reach a turn boundary in time is an error, not the previous checkpoint.
func TestPauseTimeoutIsAnError(t *testing.T) {
	gate := make(chan struct{})
	defer close(gate)
	e := newEnv(t, blockingTurns(gate), func(o *Options) { o.PauseTimeout = 100 * time.Millisecond })
	ctx := context.Background()
	ts, _ := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true)})
	waitState(t, e.svc, ref(ts), StRunning)
	cp, err := e.svc.Pause(ctx, ref(ts))
	if err == nil || !strings.Contains(err.Error(), "TIMEOUT") {
		t.Fatalf("want TIMEOUT, got %+v %v", cp, err)
	}
}

type failingSessionStore struct {
	*state.MemStore
	fail atomic.Bool
}

func (f *failingSessionStore) UpsertSession(ctx context.Context, r state.SessionRecord) error {
	if f.fail.Load() {
		return fmt.Errorf("db down")
	}
	return f.MemStore.UpsertSession(ctx, r)
}

// A session that cannot be persisted is not started (nor resumed): the caller gets the error and can retry.
func TestPersistFailureFailsStartTask(t *testing.T) {
	e := newEnv(t, happy)
	fs := &failingSessionStore{MemStore: e.store}
	e.svc.Store = fs
	fs.fail.Store(true)
	ctx := context.Background()
	c := contractPB(true)
	if _, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: c}); err == nil {
		t.Fatal("StartTask must fail when the session cannot be persisted")
	}
	if len(e.execs) != 0 {
		t.Fatal("an unpersisted session must not run")
	}
	fs.fail.Store(false)
	ts, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: c})
	if err != nil {
		t.Fatal(err)
	}
	if o := await(t, e.svc, ref(ts)); o.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION {
		t.Fatalf("%+v", o)
	}
}

// Terminal sessions leave memory after SessionTTL and are re-adopted from the Store on demand.
func TestTerminalSessionsEvictedAfterTTL(t *testing.T) {
	e := newEnv(t, happy, func(o *Options) { o.SessionTTL = time.Millisecond })
	ctx := context.Background()
	ts, _ := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k1", FencingToken: 1, Contract: contractPB(true)})
	await(t, e.svc, ref(ts))
	time.Sleep(20 * time.Millisecond)
	ts2, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k2", FencingToken: 1, Contract: contractPB(true)})
	if err != nil {
		t.Fatal(err)
	}
	e.svc.mu.Lock()
	_, kept := e.svc.sessions[ts.SessionId]
	e.svc.mu.Unlock()
	if kept {
		t.Fatal("terminal session not evicted after its TTL")
	}
	st, err := e.svc.GetStatus(ctx, ref(ts))
	if err != nil || st.State != StReady {
		t.Fatalf("evicted session must be re-adopted from the store: %v %+v", err, st)
	}
	await(t, e.svc, ref(ts2))
}

// Codex executes tools natively (no pre-execution hook): it may only run in read-only profiles unless the runner
// explicitly allows unhooked writes; fully hooked adapters are unaffected.
func TestUnhookedAdapterConfinedToReadOnlyProfiles(t *testing.T) {
	e := newEnv(t, happy)
	_, err := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "cx1", FencingToken: 1, Contract: contractPB(true),
		AdapterHint: "codex", SandboxProfile: string(sandbox.DevBuild)})
	if err == nil || !strings.Contains(err.Error(), "POLICY_DENY") || !strings.Contains(err.Error(), "read-only sandbox profile") {
		t.Fatalf("codex in a writable profile must be refused, got %v", err)
	}
	if _, err := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "cx2", FencingToken: 1, Contract: contractPB(true),
		AdapterHint: "codex", SandboxProfile: string(sandbox.ReadonlyAnalysis)}); err != nil && strings.Contains(err.Error(), "POLICY_DENY") {
		t.Fatalf("codex in a read-only profile must be accepted: %v", err)
	}
	if !adapters.InterceptsAllTools("claude-code") || !adapters.InterceptsAllTools("mock") || adapters.InterceptsAllTools("codex") ||
		adapters.InterceptsAllTools("unknown") {
		t.Fatal("hook coverage manifest")
	}
	o := newEnv(t, happy, func(o *Options) { o.AllowUnhookedWrites = true })
	if _, err := o.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "cx3", FencingToken: 1, Contract: contractPB(true),
		AdapterHint: "codex", SandboxProfile: string(sandbox.DevBuild)}); err != nil && strings.Contains(err.Error(), "POLICY_DENY") {
		t.Fatalf("explicit override must allow it: %v", err)
	}
}

func TestCodexReadOnlyArgsInPlanMode(t *testing.T) {
	h := &adapters.SessionHandle{Model: "gpt", Spec: adapters.SessionSpec{PermissionMode: "plan"}}
	args := strings.Join(adapters.BuildCodexArgs(h, adapters.TurnInput{Message: "x"}, nil), " ")
	if !strings.Contains(args, "--sandbox read-only") {
		t.Fatalf("args %s", args)
	}
}
