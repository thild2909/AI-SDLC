// Package service implements msn.harness.v1.HarnessService (docs/06 §11) on top of the loop controller:
// StartTask (idempotent by idempotency_key) · Steer · Pause · Resume (strictly higher fencing token) · Cancel (cause
// required) · GetStatus · StreamEvents · AwaitOutcome. The harness never sets Completed: the best outcome is
// READY_FOR_VERIFICATION with evidence ids. It also serves the native hook endpoint for vendor hook shims.
package service

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/relay"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"go.opentelemetry.io/otel/trace"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/types/known/structpb"
)

// Session states.
const (
	StQueued       = "queued"
	StProvisioning = "provisioning"
	StRunning      = "running"
	StPausing      = "pausing"
	StPaused       = "paused"
	StReady        = "ready_for_verification"
	StEscalated    = "escalated"
	StRefused      = "refused"
	StFailed       = "failed"
	StCancelled    = "cancelled"
)

var terminal = map[string]bool{StReady: true, StRefused: true, StFailed: true, StCancelled: true}
var resumable = map[string]bool{StPaused: true, StEscalated: true}

// ExecutorFactory builds the executor for an adapter; the spawner runs processes inside the session's sandbox.
type ExecutorFactory func(adapter string, sp adapters.Spawner) (adapters.Executor, error)

// Options configure the service.
type Options struct {
	// Relay mints gateway session tokens for agent CLIs (nil/disabled ⇒ the CLI uses its own environment).
	Relay *relay.Minter
	// NativeApprovalWait: inline wait of native pre-tool hooks for Inbox approvals (loop.Config).
	NativeApprovalWait   time.Duration
	RunnerID             string
	HarnessVersion       string
	MaxSessions          int
	AllowMock            bool
	DefaultAdapter       string
	DefaultProfile       sandbox.ProfileID
	PolicyBundleHash     string
	Images               map[sandbox.ProfileID]sandbox.ImageRef
	WorkspaceRoot        string
	EgressProxyURL       string
	EgressDefaults       map[string]string
	HookPublicURL        string
	CheckpointEveryTurns int
	InterruptGrace       time.Duration
	Breakers             loop.BreakerConfig
	ProjectPolicy        func(c *commonv1.TaskContract) *contract.ProjectPolicy
	Gates                func(commonv1.RiskTier) []string
	// RoleOutputSchemas: role → output_schema id (agents/roles/*.json) for completion-claim validation (nil ⇒ off).
	RoleOutputSchemas map[string]string
	// Ensemble: multi-model verification of high-risk tasks; Delegation: agent self-delegation via the orchestrator;
	// ContextReserveTokens/ContextShare: per-model context budget (loop.ContextBudget). Zero values ⇒ off / defaults.
	Ensemble             loop.EnsembleConfig
	Delegation           loop.DelegationConfig
	ContextReserveTokens int
	ContextShare         float64
	// ContractMock: the "mock" adapter runs the contract-driven script (adapters.ContractScript) instead of the
	// factory's mock (dev stack / E2E; still requires AllowMock).
	ContractMock bool
	// AllowUnhookedWrites lets an adapter WITHOUT pre-tool interception (codex: tools run natively, policy is only
	// checked afterwards) run in a writable sandbox profile. Default false: such adapters are confined to read-only
	// profiles (verifier / review), so a policy-denied write can never have happened before it is detected.
	AllowUnhookedWrites bool
	// InitWorkspaceGit: initialise each host workspace dir as a git repo with an empty baseline commit.
	InitWorkspaceGit bool
	// SCM: provision task workspaces from a per-work-item integration repository (clone of repo_ref, or an empty
	// baseline), merge upstream task heads listed in base_commit, and publish each task's result (head_commit) for its
	// dependants. Takes precedence over InitWorkspaceGit. Requires WorkspaceRoot.
	SCM *SCM
	// PauseTimeout bounds how long Pause waits for the turn boundary (default 60s).
	PauseTimeout time.Duration
	// SessionTTL: terminal sessions are dropped from memory this long after they ended (default 1h); they stay in
	// the Store and are re-adopted on demand (GetStatus / AwaitOutcome / idempotent StartTask).
	SessionTTL time.Duration
	// CandidateOverlayTenants: tenants whose tasks may carry a Loop C candidate overlay (nil ⇒ only msn-bench; "*" ⇒
	// any). No learning from multi-tenant runs: other tenants' overlays are refused.
	CandidateOverlayTenants []string
}

// Service implements HarnessService.
type Service struct {
	harnessv1.UnimplementedHarnessServiceServer

	O       Options
	Store   state.Store
	State   *state.Manager
	Sandbox *sandbox.Manager
	Svc     *clients.Set
	Router  *router.Router
	Hooks   *hooks.Engine
	Exec    ExecutorFactory
	Metrics *Metrics
	Log     *slog.Logger
	Now     func() time.Time
	// BrowserQA serves RunBrowserQa (nil ⇒ UNAVAILABLE); BrowserQAToken: bearer the caller must present (empty ⇒ none).
	BrowserQA      BrowserQARunner
	BrowserQAToken string

	mu       sync.Mutex
	sessions map[string]*rec
	slots    chan struct{}
	waiting  atomic.Int64
	draining atomic.Bool
	base     context.Context
	stop     context.CancelFunc
	started  time.Time
	wg       sync.WaitGroup
}

type rec struct {
	mu          sync.Mutex
	id          string
	tenant      string
	task        string
	workItem    string
	idem        string
	token       int64
	state       string
	contract    *commonv1.TaskContract
	overlay     *loop.CandidateOverlay // Loop C candidate for this task only (StartTaskRequest.candidate_overlay)
	pin         *router.Pin            // benchmark model pin (StartTaskRequest.model_pin)
	memoryMode  string                 // memory ablation (StartTaskRequest.memory_mode)
	adapter     string
	profile     sandbox.ProfileID
	hookToken   string
	ctl         *loop.Control
	controller  *loop.Controller
	session     *loop.Session
	sandboxID   string
	att         *sandbox.Attestation
	result      *loop.Result
	outcome     *harnessv1.TaskOutcome
	done        chan struct{}
	running     bool
	turn        int
	attempts    int
	usage       loop.BudgetUsage
	lastCP      string
	lastFP      string
	bus         *bus
	createdAt   time.Time
	cancelCause *loop.Steer
	endedAt     time.Time         // set when the session reached a terminal state (eviction clock)
	traceParent trace.SpanContext // span of the StartTask/Resume RPC: the detached session run continues its trace
}

// New creates the service.
func New(o Options, store state.Store, sm *state.Manager, sbx *sandbox.Manager, svc *clients.Set, rt *router.Router, hk *hooks.Engine, ex ExecutorFactory, log *slog.Logger) *Service {
	if o.MaxSessions < 1 {
		o.MaxSessions = 1
	}
	if o.DefaultProfile == "" {
		o.DefaultProfile = sandbox.DevBuild
	}
	if o.InterruptGrace == 0 {
		o.InterruptGrace = 15 * time.Second
	}
	if o.PauseTimeout <= 0 {
		o.PauseTimeout = 60 * time.Second
	}
	if o.SessionTTL <= 0 {
		o.SessionTTL = time.Hour
	}
	if log == nil {
		log = slog.Default()
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Service{O: o, Store: store, State: sm, Sandbox: sbx, Svc: svc, Router: rt, Hooks: hk, Exec: ex, Log: log, Now: time.Now,
		sessions: map[string]*rec{}, slots: make(chan struct{}, o.MaxSessions), base: ctx, stop: cancel}
	s.Metrics = NewMetrics(func() float64 { return float64(s.Backlog()) })
	s.Metrics.Capacity.Set(float64(o.MaxSessions))
	s.started = s.Now()
	return s
}

// Backlog = sessions waiting for a slot or provisioning a sandbox.
func (s *Service) Backlog() int64 {
	n := s.waiting.Load()
	s.mu.Lock()
	for _, r := range s.sessions {
		r.mu.Lock()
		if r.state == StProvisioning {
			n++
		}
		r.mu.Unlock()
	}
	s.mu.Unlock()
	return n
}

func (s *Service) refreshGauge() {
	counts := map[string]float64{}
	s.mu.Lock()
	for _, r := range s.sessions {
		r.mu.Lock()
		counts[r.state]++
		r.mu.Unlock()
	}
	s.mu.Unlock()
	s.Metrics.Sessions.Reset()
	for k, v := range counts {
		s.Metrics.Sessions.WithLabelValues(k).Set(v)
	}
}

func randHex(n int) string { b := make([]byte, n); _, _ = rand.Read(b); return hex.EncodeToString(b) }

func gerr(err error) error { return herr.GRPC(err) }

// ================================================================ StartTask

// StartTask compiles the contract, claims the fence and queues the session. Idempotent by idempotency_key.
func (s *Service) StartTask(ctx context.Context, req *harnessv1.StartTaskRequest) (*harnessv1.TaskSession, error) {
	if s.draining.Load() {
		return nil, gerr(herr.New(herr.UpstreamTransient, "runner is draining; dispatch to another runner"))
	}
	in := req.GetContract()
	if in == nil || in.GetScope().GetTenantId() == "" || in.GetTaskId() == "" {
		return nil, gerr(herr.New(herr.BadInput, "contract with scope.tenant_id and task_id is required"))
	}
	if req.IdempotencyKey == "" {
		return nil, gerr(herr.New(herr.BadInput, "idempotency_key is required"))
	}
	if req.FencingToken <= 0 {
		return nil, gerr(herr.New(herr.BadInput, "fencing_token must be positive"))
	}
	tenant := in.Scope.TenantId
	if ex, err := s.findByIdem(ctx, tenant, req.IdempotencyKey); err != nil {
		return nil, gerr(err)
	} else if ex != nil {
		ex.mu.Lock()
		defer ex.mu.Unlock()
		if ex.task != in.TaskId {
			return nil, gerr(herr.New(herr.Conflict, "idempotency key reused with a different task"))
		}
		return &harnessv1.TaskSession{SessionId: ex.id, TaskId: ex.task, State: ex.state, FencingToken: ex.token}, nil
	}
	var overlay *loop.CandidateOverlay
	if co := req.GetCandidateOverlay(); co != nil {
		if !s.overlayAllowed(tenant) {
			return nil, gerr(herr.New(herr.PermissionDenied, "candidate overlays are not allowed for tenant %q (benchmark tenants only: "+
				"MSN_HARNESS_CANDIDATE_OVERLAY_TENANTS); no learning from multi-tenant runs", tenant))
		}
		overlay = &loop.CandidateOverlay{CandidateID: co.GetCandidateId(), Kind: co.GetKind(), Payload: co.GetPayload().AsMap(), Target: co.GetTarget()}
		if err := overlay.Validate(); err != nil {
			return nil, gerr(err)
		}
	}
	pin, memMode, perr := benchControls(req)
	if perr != nil {
		return nil, gerr(perr)
	}
	adapter := req.AdapterHint
	if pa := req.GetModelPin().GetAdapter(); pa != "" {
		if adapter != "" && adapter != pa {
			return nil, gerr(herr.New(herr.BadInput, "model_pin.adapter %q contradicts adapter_hint %q", pa, adapter))
		}
		adapter = pa
	}
	if adapter == "" {
		adapter = s.O.DefaultAdapter
	}
	if adapter == "mock" && !s.O.AllowMock {
		return nil, gerr(herr.New(herr.PlatformBlocked, "mock adapter is disabled on this runner"))
	}
	if adapter != "mock" && adapter != "claude-code" && adapter != "codex" {
		return nil, gerr(herr.New(herr.BadInput, "unknown adapter %q", adapter))
	}
	profile := sandbox.ProfileID(req.SandboxProfile)
	if profile == "" {
		profile = s.O.DefaultProfile
	}
	if _, ok := sandbox.Profiles[profile]; !ok {
		return nil, gerr(herr.New(herr.BadInput, "unknown sandbox profile %q", profile))
	}
	if !adapters.InterceptsAllTools(adapter) && !sandbox.Profiles[profile].ReadOnlyWorkspace && !s.O.AllowUnhookedWrites {
		return nil, gerr(herr.New(herr.PolicyDeny, "adapter %q executes tools natively without pre-execution policy checks; it may only run "+
			"in a read-only sandbox profile (requested %q). Use a fully hooked adapter (claude-code) for writing roles", adapter, profile))
	}
	r := &rec{id: "hs_" + randHex(10), tenant: tenant, task: in.TaskId, workItem: in.WorkItemId, idem: req.IdempotencyKey, token: req.FencingToken,
		adapter: adapter, profile: profile, hookToken: randHex(32), ctl: loop.NewControl(), done: make(chan struct{}), bus: newBus(), createdAt: s.Now(), contract: in, overlay: overlay, pin: pin, memoryMode: memMode}
	var pp *contract.ProjectPolicy
	if s.O.ProjectPolicy != nil {
		pp = s.O.ProjectPolicy(in)
	}
	compiled, cerr := contract.Compile(in, pp)
	// Busy BEFORE the fence: a refused StartTask must not advance the fence under the live session (which would
	// then fail every journal write with a stale token).
	s.mu.Lock()
	err := s.busyLocked(tenant, in.TaskId)
	s.mu.Unlock()
	if err != nil {
		return nil, gerr(err)
	}
	if cerr == nil {
		r.contract = compiled
		// stale fencing tokens are rejected up front (the loop re-checks on every write)
		if _, err := s.Store.ClaimFence(ctx, tenant, in.TaskId, req.FencingToken); err != nil {
			return nil, gerr(err)
		}
	}
	s.mu.Lock()
	if err := s.busyLocked(tenant, in.TaskId); err != nil { // a concurrent StartTask won the race
		s.mu.Unlock()
		return nil, gerr(err)
	}
	s.evictLocked()
	s.sessions[r.id] = r
	s.mu.Unlock()
	if cerr != nil {
		// BLOCKED_SPEC / invalid contract ⇒ refused outcome (observable through GetStatus / AwaitOutcome)
		s.setState(r, StRefused)
		s.finishRec(r, &harnessv1.TaskOutcome{SessionId: r.id, Outcome: harnessv1.Outcome_OUTCOME_REFUSED, Reason: cerr.Error(), Error: herr.ToProto(cerr)})
		if err := s.persist(ctx, r); err != nil {
			s.forget(r)
			return nil, gerr(err)
		}
		return &harnessv1.TaskSession{SessionId: r.id, TaskId: r.task, State: StRefused, FencingToken: r.token}, nil
	}
	s.setState(r, StQueued)
	if err := s.persist(ctx, r); err != nil {
		// not durable ⇒ not started: a retry with the same idempotency key starts it afresh
		s.forget(r)
		return nil, gerr(err)
	}
	s.launch(ctx, r, "start", "")
	return &harnessv1.TaskSession{SessionId: r.id, TaskId: r.task, State: StQueued, FencingToken: r.token}, nil
}

// busyLocked (s.mu held): the task already has an executing (non-terminal, non-resumable) session.
func (s *Service) busyLocked(tenant, task string) error {
	for _, o := range s.sessions {
		o.mu.Lock()
		busy := o.tenant == tenant && o.task == task && !terminal[o.state] && !resumable[o.state]
		o.mu.Unlock()
		if busy {
			return herr.New(herr.Busy, "task %s already has active session %s; use Pause/Resume/Cancel", task, o.id)
		}
	}
	return nil
}

// evictLocked (s.mu held) drops terminal sessions that ended more than SessionTTL ago. Their record stays in the
// Store; get / findByIdem re-adopt it on demand.
func (s *Service) evictLocked() {
	cutoff := s.Now().Add(-s.O.SessionTTL)
	for id, o := range s.sessions {
		o.mu.Lock()
		old := terminal[o.state] && !o.running && !o.endedAt.IsZero() && o.endedAt.Before(cutoff)
		o.mu.Unlock()
		if old {
			delete(s.sessions, id)
		}
	}
}

// forget removes a session that was never made durable.
func (s *Service) forget(r *rec) {
	s.mu.Lock()
	if s.sessions[r.id] == r {
		delete(s.sessions, r.id)
	}
	s.mu.Unlock()
	s.refreshGauge()
}

func (s *Service) findByIdem(ctx context.Context, tenant, key string) (*rec, error) {
	s.mu.Lock()
	for _, r := range s.sessions {
		if r.tenant == tenant && r.idem == key {
			s.mu.Unlock()
			return r, nil
		}
	}
	s.mu.Unlock()
	sr, err := s.Store.FindSessionByIdempotency(ctx, tenant, key)
	if err != nil || sr == nil {
		return nil, err
	}
	return s.adopt(sr)
}

// adopt loads a session record persisted by another (crashed / restarted) runner.
func (s *Service) adopt(sr *state.SessionRecord) (*rec, error) {
	var c commonv1.TaskContract
	if err := protojson.Unmarshal(sr.Contract, &c); err != nil {
		return nil, herr.Wrap(herr.Internal, err, "decode persisted contract")
	}
	r := &rec{id: sr.SessionID, tenant: sr.TenantID, task: sr.TaskID, workItem: sr.WorkItemID, idem: sr.IdempotencyKey, token: sr.FencingToken, state: sr.State,
		contract: &c, adapter: sr.Adapter, profile: sandbox.ProfileID(sr.SandboxProfile), hookToken: randHex(32), ctl: loop.NewControl(), done: make(chan struct{}),
		bus: newBus(), createdAt: sr.CreatedAt, lastCP: sr.LastCheckpointID}
	lost := false
	if !terminal[r.state] && !resumable[r.state] {
		// the runner that owned it died mid-run: its last checkpoint is resumable with a new token
		r.state, lost = StPaused, true
	}
	if len(sr.Outcome) > 0 && !lost {
		var o harnessv1.TaskOutcome
		if protojson.Unmarshal(sr.Outcome, &o) == nil {
			r.outcome = &o
		}
	}
	if lost {
		// AwaitOutcome must not hang or fail for a session orphaned by a crashed runner: report it PAUSED with no
		// inbox item (= no human needed). The caller re-leases the task and calls Resume with a higher fencing token;
		// resume replays journaled tool results and reconciles pending side effects (no duplicate execution).
		r.outcome = &harnessv1.TaskOutcome{SessionId: r.id, Outcome: harnessv1.Outcome_OUTCOME_PAUSED, // no checkpoint id: Resume uses the latest

			Reason: "runner_lost: the runner executing this session stopped mid-run; resume from the last checkpoint with a new fencing token"}
	}
	if terminal[r.state] {
		r.endedAt = s.Now()
	}
	close(r.done)
	s.mu.Lock()
	if ex, ok := s.sessions[r.id]; ok {
		s.mu.Unlock()
		return ex, nil
	}
	s.evictLocked()
	s.sessions[r.id] = r
	s.mu.Unlock()
	return r, nil
}

func (s *Service) get(ctx context.Context, ref *harnessv1.SessionRef) (*rec, error) {
	if ref == nil || ref.SessionId == "" || ref.TenantId == "" {
		return nil, herr.New(herr.BadInput, "session ref with tenant_id and session_id is required")
	}
	s.mu.Lock()
	r, ok := s.sessions[ref.SessionId]
	s.mu.Unlock()
	if ok {
		if r.tenant != ref.TenantId {
			return nil, herr.New(herr.NotFound, "session %s not found", ref.SessionId)
		}
		return r, nil
	}
	sr, err := s.Store.GetSession(ctx, ref.TenantId, ref.SessionId)
	if err != nil {
		return nil, err
	}
	if sr == nil {
		return nil, herr.New(herr.NotFound, "session %s not found", ref.SessionId)
	}
	return s.adopt(sr)
}

func (s *Service) setState(r *rec, st string) {
	r.mu.Lock()
	r.state = st
	r.mu.Unlock()
	r.bus.publish("state", map[string]any{"state": st}, s.Now())
	s.refreshGauge()
}

func (s *Service) persist(ctx context.Context, r *rec) error {
	r.mu.Lock()
	cj, _ := protojson.Marshal(r.contract)
	var oj []byte
	if r.outcome != nil {
		oj, _ = protojson.Marshal(r.outcome)
	}
	runID := ""
	if r.result != nil {
		runID = r.result.AgentRunID
	}
	sr := state.SessionRecord{SessionID: r.id, TenantID: r.tenant, TaskID: r.task, WorkItemID: r.workItem, IdempotencyKey: r.idem, FencingToken: r.token,
		State: r.state, Adapter: r.adapter, SandboxProfile: string(r.profile), Contract: cj, ContractHash: r.contract.GetContractHash(), AgentRunID: runID,
		LastCheckpointID: r.lastCP, Outcome: oj, RunnerID: s.O.RunnerID, CreatedAt: r.createdAt, UpdatedAt: s.Now()}
	r.mu.Unlock()
	if err := s.Store.UpsertSession(context.WithoutCancel(ctx), sr); err != nil {
		s.Log.Warn("persist session failed", "err", err, "session", sr.SessionID)
		return herr.Wrap(herr.UpstreamTransient, err, "persist session %s", sr.SessionID)
	}
	return nil
}

// ================================================================ execution

func (s *Service) launch(rpc context.Context, r *rec, mode, checkpointID string) {
	r.mu.Lock()
	r.traceParent = trace.SpanContextFromContext(rpc) // invalid (no-op) when tracing is off
	r.running = true
	r.done = make(chan struct{})
	r.mu.Unlock()
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.waiting.Add(1)
		select {
		case s.slots <- struct{}{}:
			s.waiting.Add(-1)
		case <-s.base.Done():
			s.waiting.Add(-1)
			s.complete(r, nil, herr.New(herr.UpstreamTransient, "runner shut down before start"), true)
			return
		}
		defer func() { <-s.slots }()
		res, err := s.execute(r, mode, checkpointID)
		s.complete(r, res, err, false)
	}()
}

func (s *Service) execute(r *rec, mode, checkpointID string) (*loop.Result, error) {
	ctx := s.base
	r.mu.Lock()
	cn := r.cancelCause
	if r.traceParent.IsValid() {
		ctx = trace.ContextWithSpanContext(ctx, r.traceParent)
	}
	r.mu.Unlock()
	if cn != nil {
		return nil, nil // cancelled while queued; complete() finalizes
	}
	s.setState(r, StProvisioning)
	if err := s.ensureSandbox(ctx, r); err != nil {
		return nil, err
	}
	ctl, err := s.controller(ctx, r)
	if err != nil {
		return nil, err
	}
	r.mu.Lock()
	r.controller = ctl
	pausing := r.ctl.PauseRequested()
	r.mu.Unlock()
	if pausing {
		s.setState(r, StPausing)
	} else {
		s.setState(r, StRunning)
	}
	onSession := func(ls *loop.Session) {
		r.mu.Lock()
		r.session = ls
		r.mu.Unlock()
	}
	var res loop.Result
	if mode == "resume" {
		res, err = ctl.ResumeTask(ctx, loop.ResumeRequest{Contract: r.contract, FencingToken: r.token, Attestation: r.att, CheckpointID: checkpointID, Control: r.ctl, OnSession: onSession})
	} else {
		res, err = ctl.RunTask(ctx, loop.TaskRequest{Contract: r.contract, FencingToken: r.token, Attestation: r.att, SessionID: r.id, Control: r.ctl, OnSession: onSession, Overlay: r.overlay, Pin: r.pin, MemoryMode: r.memoryMode})
	}
	if err != nil {
		return nil, err
	}
	return &res, nil
}

var orgRe = regexp.MustCompile(`^(?:https?://)?[^/]+/([A-Za-z0-9._-]+)/`)

func (s *Service) ensureSandbox(ctx context.Context, r *rec) error {
	r.mu.Lock()
	id := r.sandboxID
	r.mu.Unlock()
	if id != "" && s.Sandbox.Verify(id) == nil {
		return nil
	}
	if id != "" {
		_ = s.Sandbox.Destroy(ctx, id)
	}
	img, ok := s.O.Images[r.profile]
	if !ok {
		return herr.New(herr.SandboxNotAttested, "no pinned image configured for sandbox profile %s", r.profile)
	}
	vars := map[string]string{}
	for k, v := range s.O.EgressDefaults {
		vars[k] = v
	}
	if m := orgRe.FindStringSubmatch(r.contract.GetRepoRef() + "/"); m != nil {
		vars["org"] = m[1]
	}
	spec := sandbox.Spec{TenantID: r.tenant, TaskID: r.task, ProfileID: r.profile, Image: img, PolicyBundleHash: s.O.PolicyBundleHash, EgressVars: vars, ProxyURL: s.O.EgressProxyURL}
	if s.O.WorkspaceRoot != "" {
		p := filepath.Join(s.O.WorkspaceRoot, r.tenant, r.task)
		if err := os.MkdirAll(p, 0o750); err != nil {
			return herr.Wrap(herr.Internal, err, "workspace dir")
		}
		if s.O.SCM != nil {
			if _, err := s.O.SCM.Prepare(ctx, p, r.tenant, r.workItem, r.contract.GetRepoRef(), r.contract.GetBaseCommit()); err != nil {
				return err
			}
		} else if s.O.InitWorkspaceGit {
			if err := initGitWorkspace(p); err != nil {
				return herr.Wrap(herr.UpstreamBroken, err, "workspace git baseline")
			}
		}
		spec.WorkspacePath = p
	}
	box, err := s.Sandbox.Create(ctx, spec)
	if err != nil {
		return err
	}
	att, err := s.Sandbox.Attest(ctx, box.SandboxID)
	if err != nil {
		_ = s.Sandbox.Destroy(ctx, box.SandboxID)
		return err
	}
	r.mu.Lock()
	r.sandboxID, r.att = box.SandboxID, att
	r.mu.Unlock()
	r.bus.publish("sandbox", map[string]any{"sandbox_id": box.SandboxID, "isolation": string(box.Isolation), "attestation_digest": att.Digest}, s.Now())
	return nil
}

func (s *Service) controller(ctx context.Context, r *rec) (*loop.Controller, error) {
	sid := r.sandboxID
	exec := func(ctx context.Context, argv []string, o sandbox.ExecOptions) (sandbox.ExecResult, error) {
		return s.Sandbox.Exec(ctx, sid, argv, o)
	}
	sp := &sandbox.ProcessSpawner{M: s.Sandbox, SandboxID: func() string { return sid }, ExtraEnv: func() map[string]string {
		env := map[string]string{"MSN_HOOK_ENDPOINT": strings.TrimRight(s.O.HookPublicURL, "/") + "/v1/hooks/claude-code", "MSN_HOOK_TOKEN": r.hookToken, "MSN_HARNESS_SESSION_ID": r.id}
		if s.O.NativeApprovalWait > 0 { // the shim must outwait an inline approval wait
			env["MSN_HOOK_TIMEOUT"] = (s.O.NativeApprovalWait + 30*time.Second).String()
		}
		if s.O.Relay.Enabled() {
			rctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			renv, err := s.O.Relay.Env(rctx, r.tenant, r.task, r.id)
			if err != nil {
				s.Log.Error("model relay unavailable: the agent CLI cannot reach a model", "session", r.id, "err", err)
			}
			for k, v := range renv {
				env[k] = v
			}
		}
		return env
	}}
	var ex adapters.Executor
	var err error
	if r.adapter == "mock" && s.O.AllowMock && s.O.ContractMock {
		ex = adapters.NewContractMock(r.contract)
	} else {
		ex, err = s.Exec(r.adapter, sp)
	}
	if err != nil {
		return nil, err
	}
	tools := &loop.CompositeTools{Exec: exec, Gateway: s.Svc.Tools}
	if err := tools.LoadCatalog(ctx, r.contract.Scope, r.task); err != nil {
		s.Log.Warn("tool catalog unavailable: only sandbox tools are offered (others are denied)", "err", err)
	}
	ledger := loop.EvidenceLedger{Evidence: s.Svc.Evidence}
	permissionMode := ""
	if !adapters.InterceptsAllTools(r.adapter) && sandbox.Profiles[r.profile].ReadOnlyWorkspace {
		permissionMode = "plan" // codex: --sandbox read-only (defence in depth on top of the read-only workspace)
	}
	cfg := loop.Config{HarnessVersion: s.O.HarnessVersion, AdapterID: r.adapter, PolicyBundleHash: s.O.PolicyBundleHash, Breakers: s.O.Breakers, PermissionMode: permissionMode,
		CheckpointEveryTurns: s.O.CheckpointEveryTurns, CheckpointAtStart: true, AllowedIsolation: s.Sandbox.AllowedIsolation(), Signer: s.Sandbox.Signer(), Gates: s.O.Gates,
		RoleOutputSchemas: s.O.RoleOutputSchemas, NativeApprovalWait: s.O.NativeApprovalWait,
		Ensemble: s.O.Ensemble, Delegation: s.O.Delegation, ContextReserveTokens: s.O.ContextReserveTokens, ContextShare: s.O.ContextShare}
	// ensemble second opinion: another adapter's executor in the same attested sandbox (read-only session)
	second := func(adapter string) (adapters.Executor, error) { return s.Exec(adapter, sp) }
	return loop.New(loop.Deps{Executor: ex, SecondExecutor: second, PerfExec: s.Sandbox, Tools: tools, Workspace: &sandbox.Workspace{M: s.Sandbox, SandboxID: func() string { return sid }},
		State: s.State, Hooks: s.Hooks, Router: s.Router, Guard: &loop.CompletionGuard{Guard: s.Svc.Guard, Ledger: ledger}, Svc: s.Svc,
		SandboxLive: func() error { return s.Sandbox.Verify(sid) }, Now: s.Now, IDs: func(p string) string { return p + "_" + randHex(8) }, Log: s.Log,
		OnEvent: func(typ string, data map[string]any) { s.onEvent(r, typ, data) }}, cfg), nil
}

// onEvent runs on the loop goroutine: safe to snapshot the session's counters.
func (s *Service) onEvent(r *rec, typ string, data map[string]any) {
	s.Metrics.Observe(typ, data)
	r.mu.Lock()
	if ls := r.session; ls != nil && ls.St != nil {
		r.turn, r.attempts = ls.St.Turn, ls.St.Attempt
		if ls.Budget != nil {
			r.usage = ls.Budget.State.Usage
		}
	}
	if typ == "checkpoint.created" {
		r.lastCP, _ = data["checkpoint_id"].(string)
		r.lastFP, _ = data["workspace_fingerprint"].(string)
	}
	r.mu.Unlock()
	r.bus.publish(typ, data, s.Now())
}

var outcomeEnum = map[loop.Outcome]harnessv1.Outcome{
	loop.ReadyForVerification: harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION, loop.Escalated: harnessv1.Outcome_OUTCOME_ESCALATED,
	loop.Paused: harnessv1.Outcome_OUTCOME_PAUSED, loop.Refused: harnessv1.Outcome_OUTCOME_REFUSED, loop.Failed: harnessv1.Outcome_OUTCOME_FAILED,
	loop.Cancelled: harnessv1.Outcome_OUTCOME_CANCELLED,
}

func (s *Service) complete(r *rec, res *loop.Result, err error, shutdown bool) {
	ctx := context.Background()
	r.mu.Lock()
	cn := r.cancelCause
	sid := r.sandboxID
	r.mu.Unlock()
	var out *harnessv1.TaskOutcome
	var st string
	if res != nil && res.Outcome == loop.ReadyForVerification && s.O.SCM != nil && s.O.WorkspaceRoot != "" {
		// publish the task's result for its dependants / the verifier; an unpublishable result is not ready
		head, serr := s.O.SCM.Seal(ctx, filepath.Join(s.O.WorkspaceRoot, r.tenant, r.task), r.tenant, r.workItem, r.task)
		if serr != nil {
			s.Log.Error("workspace seal failed", "session", r.id, "err", serr)
			sealed := *res
			sealed.Outcome, sealed.ErrorCode = loop.Failed, herr.CodeOf(serr)
			sealed.Reason = "task result could not be published to the integration repository: " + serr.Error()
			res = &sealed
		} else {
			sealed := *res
			sealed.HeadCommit = head
			res = &sealed
		}
	}
	switch {
	case res != nil:
		out = &harnessv1.TaskOutcome{SessionId: r.id, Outcome: outcomeEnum[res.Outcome], Reason: res.Reason, EvidenceIds: res.EvidenceIDs, CheckpointId: res.CheckpointID,
			InboxItemId: res.InboxItemID, AttestationDigest: res.AttestationDigest, HeadCommit: res.HeadCommit, DiffRef: res.DiffRef, OutputJson: res.Output,
			Usage: &commonv1.Budget{Tokens: res.Usage.Tokens, Usd: res.Usage.USD, WallClockSec: int32(res.Usage.WallClockSec), ToolCalls: int32(res.Usage.ToolCalls), RepairLoops: int32(res.Attempts)}}
		if res.ErrorCode != "" {
			out.Error = herr.ToProto(herr.New(res.ErrorCode, "%s", res.Reason))
		}
		st = string(res.Outcome)
		r.mu.Lock()
		r.result = res
		if res.CheckpointID != "" {
			r.lastCP = res.CheckpointID
		}
		r.mu.Unlock()
	case cn != nil:
		who, _ := loop.SplitActor(cn.Actor)
		out = &harnessv1.TaskOutcome{SessionId: r.id, Outcome: harnessv1.Outcome_OUTCOME_CANCELLED, Reason: fmt.Sprintf("cancelled by %s: %s", who, cn.Message)}
		st = StCancelled
		s.recordIntervention(ctx, r, "cancel", cn.Actor, "OTHER")
	case shutdown:
		out = &harnessv1.TaskOutcome{SessionId: r.id, Outcome: harnessv1.Outcome_OUTCOME_PAUSED, Reason: "runner shutdown before start", Error: herr.ToProto(err)}
		st = StPaused
	default:
		code := herr.CodeOf(err)
		o := harnessv1.Outcome_OUTCOME_FAILED
		st = StFailed
		if code == herr.SandboxNotAttested || code == herr.BadInput || code == herr.BlockedSpec || code == herr.PlatformBlocked || code == herr.ApprovalRequired {
			o, st = harnessv1.Outcome_OUTCOME_REFUSED, StRefused
		}
		out = &harnessv1.TaskOutcome{SessionId: r.id, Outcome: o, Reason: err.Error(), Error: herr.ToProto(err)}
		s.Log.Error("session ended with error", "session", r.id, "code", code, "err", err)
	}
	r.mu.Lock()
	out.CheckpointId = firstNonEmpty(out.CheckpointId, r.lastCP)
	if out.AttestationDigest == "" && r.att != nil {
		out.AttestationDigest = r.att.Digest
	}
	r.mu.Unlock()
	// tear the sandbox down BEFORE releasing AwaitOutcome waiters
	if terminal[st] && sid != "" {
		if err := s.Sandbox.Destroy(ctx, sid); err != nil {
			s.Log.Warn("sandbox destroy failed", "err", err, "sandbox", sid)
		} else {
			s.journalEgress(ctx, r, sid)
		}
	}
	s.enrichOutcome(ctx, r, out) // tool calls, checks, file changes, candidate overlay (journal-derived)
	s.Metrics.Outcomes.WithLabelValues(st).Inc()
	r.mu.Lock()
	r.outcome = out
	r.mu.Unlock()
	s.setState(r, st)
	_ = s.persist(ctx, r) // logged; the outcome is still delivered to waiters (re-persisted on the next change)
	s.finishRec(r, out)
}

// journalEgress journals what the destroyed sandbox tried to reach (egress proxy decision counts + last denials).
func (s *Service) journalEgress(ctx context.Context, r *rec, sid string) {
	box, ok := s.Sandbox.Get(sid)
	if !ok || box.EgressSummary == nil {
		return
	}
	r.mu.Lock()
	ls := r.session
	r.mu.Unlock()
	if ls == nil || ls.J == nil {
		return
	}
	if _, err := ls.J.Append(ctx, "sandbox.egress_summary", map[string]any{"sandbox_id": sid, "summary": box.EgressSummary}); err != nil {
		s.Log.Warn("egress summary not journaled", "err", err, "session", r.id)
	}
}

func (s *Service) finishRec(r *rec, out *harnessv1.TaskOutcome) {
	r.mu.Lock()
	r.outcome = out
	r.running = false
	if terminal[r.state] {
		r.endedAt = s.Now()
	}
	done := r.done
	r.mu.Unlock()
	select {
	case <-done:
	default:
		close(done)
	}
	data := map[string]any{"outcome": out.Outcome.String(), "reason": out.Reason, "evidence_ids": out.EvidenceIds, "inbox_item_id": out.InboxItemId, "checkpoint_id": out.CheckpointId}
	r.bus.publish("harness.outcome", data, s.Now())
	r.bus.endRun()
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// ================================================================ control RPCs

// Steer delivers a message at the next turn (recorded as a steering intervention).
func (s *Service) Steer(ctx context.Context, req *harnessv1.SteerRequest) (*harnessv1.Ack, error) {
	r, err := s.get(ctx, req.GetSession())
	if err != nil {
		return nil, gerr(err)
	}
	if strings.TrimSpace(req.Message) == "" || req.Actor == "" {
		return nil, gerr(herr.New(herr.BadInput, "message and actor are required"))
	}
	r.mu.Lock()
	st, ls, ctl := r.state, r.session, r.controller
	r.mu.Unlock()
	if terminal[st] {
		return nil, gerr(herr.New(herr.Conflict, "session is %s", st))
	}
	r.ctl.Steer(req.Message, req.Actor)
	s.Metrics.Interventions.WithLabelValues("steering").Inc()
	if ctl != nil && ls != nil {
		ctl.RecordIntervention(ctx, ls, "steering", req.Actor, "AGENT_WRONG_APPROACH")
	} else {
		s.recordIntervention(ctx, r, "steering", req.Actor, "AGENT_WRONG_APPROACH")
	}
	r.bus.publish("steer.received", map[string]any{"actor": req.Actor}, s.Now())
	return &harnessv1.Ack{Ok: true}, nil
}

// recordIntervention records a service-level intervention (no loop session yet) unless the caller pre-recorded it
// (actor suffix "#iv_<id>", see loop.SplitActor).
func (s *Service) recordIntervention(ctx context.Context, r *rec, typ, actor, reason string) {
	actor, pre := loop.SplitActor(actor)
	in := s.Svc.Inbox
	if in == nil || pre != "" {
		return
	}
	iv, _ := structpb.NewStruct(map[string]any{"intervention_id": "iv_" + randHex(8), "tenant_id": r.tenant, "task_id": r.task, "work_item_id": r.workItem,
		"type": typ, "actor": actor, "reason_code": reason, "created_at": s.Now().UTC().Format(time.RFC3339Nano)})
	if err := in.RecordIntervention(ctx, iv); err != nil {
		s.Log.Warn("record intervention failed", "err", err, "session", r.id, "type", typ)
	}
}

// Pause checkpoints at the next turn boundary and returns the checkpoint.
func (s *Service) Pause(ctx context.Context, ref *harnessv1.SessionRef) (*harnessv1.CheckpointRef, error) {
	r, err := s.get(ctx, ref)
	if err != nil {
		return nil, gerr(err)
	}
	r.mu.Lock()
	st, done := r.state, r.done
	r.mu.Unlock()
	if terminal[st] {
		return nil, gerr(herr.New(herr.Conflict, "session is %s", st))
	}
	if !resumable[st] {
		r.ctl.RequestPause("orchestrator pause")
		if st == StRunning {
			s.setState(r, StPausing)
		}
		select {
		case <-done:
		case <-ctx.Done():
			return nil, gerr(herr.New(herr.Timeout, "pause requested; session still running"))
		case <-time.After(s.O.PauseTimeout):
			// the pause stays requested (the loop checkpoints at its next turn boundary), but no checkpoint exists
			// yet: returning the previous one would claim a pause that did not happen
			return nil, gerr(herr.New(herr.Timeout, "pause requested; session did not reach a turn boundary within %s", s.O.PauseTimeout))
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return &harnessv1.CheckpointRef{CheckpointId: r.lastCP, WorkspaceFingerprint: r.lastFP}, nil
}

// Resume continues a paused/escalated session from its checkpoint; requires a strictly higher fencing token.
func (s *Service) Resume(ctx context.Context, req *harnessv1.ResumeRequest) (*harnessv1.TaskSession, error) {
	if s.draining.Load() {
		return nil, gerr(herr.New(herr.UpstreamTransient, "runner is draining; dispatch to another runner"))
	}
	r, err := s.get(ctx, req.GetSession())
	if err != nil {
		return nil, gerr(err)
	}
	r.mu.Lock()
	st, running, tok := r.state, r.running, r.token
	r.mu.Unlock()
	if running || !resumable[st] {
		return nil, gerr(herr.New(herr.Conflict, "session is %s and cannot be resumed", st))
	}
	if req.FencingToken <= tok {
		return nil, gerr(herr.New(herr.StaleFencingToken, "resume requires a fencing token greater than %d", tok))
	}
	if cur, err := s.Store.CurrentFence(ctx, r.tenant, r.task); err == nil && req.FencingToken <= cur {
		return nil, gerr(herr.New(herr.StaleFencingToken, "resume requires a fencing token greater than %d", cur))
	}
	// an operator resume request (HarnessAdminService.ResumeFromCheckpoint) is honoured here, on the normal path
	cp := s.honourResumeRequest(ctx, r, req.CheckpointId, req.FencingToken)
	r.mu.Lock()
	prevOutcome := r.outcome
	r.token = req.FencingToken
	r.ctl.ClearPause()
	r.outcome = nil
	r.mu.Unlock()
	s.setState(r, StQueued)
	if err := s.persist(ctx, r); err != nil {
		// not durable ⇒ not resumed: restore the paused session so the caller can retry
		r.mu.Lock()
		r.token, r.outcome = tok, prevOutcome
		r.mu.Unlock()
		s.setState(r, st)
		return nil, gerr(err)
	}
	s.launch(ctx, r, "resume", cp)
	return &harnessv1.TaskSession{SessionId: r.id, TaskId: r.task, State: StQueued, FencingToken: req.FencingToken}, nil
}

// Cancel stops a session (cause required).
func (s *Service) Cancel(ctx context.Context, req *harnessv1.CancelRequest) (*harnessv1.Ack, error) {
	r, err := s.get(ctx, req.GetSession())
	if err != nil {
		return nil, gerr(err)
	}
	if strings.TrimSpace(req.Cause) == "" || req.Actor == "" {
		return nil, gerr(herr.New(herr.BadInput, "cancel requires a cause and an actor"))
	}
	r.mu.Lock()
	st, running := r.state, r.running
	if !terminal[st] {
		r.cancelCause = &loop.Steer{Message: req.Cause, Actor: req.Actor}
	}
	r.mu.Unlock()
	if terminal[st] {
		return &harnessv1.Ack{Ok: true}, nil
	}
	s.Metrics.Interventions.WithLabelValues("cancel").Inc()
	if running {
		r.ctl.Cancel(req.Actor, req.Cause) // the loop records the intervention and finishes "cancelled"
		return &harnessv1.Ack{Ok: true}, nil
	}
	s.recordIntervention(ctx, r, "cancel", req.Actor, "OTHER")
	r.mu.Lock()
	sid := r.sandboxID
	r.mu.Unlock()
	s.setState(r, StCancelled)
	who, _ := loop.SplitActor(req.Actor)
	s.finishRec(r, &harnessv1.TaskOutcome{SessionId: r.id, Outcome: harnessv1.Outcome_OUTCOME_CANCELLED, Reason: fmt.Sprintf("cancelled by %s: %s", who, req.Cause)})
	_ = s.persist(ctx, r) // logged
	if sid != "" {
		_ = s.Sandbox.Destroy(ctx, sid)
	}
	return &harnessv1.Ack{Ok: true}, nil
}

// GetStatus returns a status snapshot.
func (s *Service) GetStatus(ctx context.Context, ref *harnessv1.SessionRef) (*harnessv1.TaskSessionStatus, error) {
	r, err := s.get(ctx, ref)
	if err != nil {
		return nil, gerr(err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	u := r.usage
	if r.result != nil {
		u = r.result.Usage
	}
	return &harnessv1.TaskSessionStatus{SessionId: r.id, State: r.state, Turn: int32(r.turn), RepairLoops: int32(r.attempts), LastCheckpointId: r.lastCP,
		Spent: &commonv1.Budget{Tokens: u.Tokens, Usd: u.USD, WallClockSec: int32(u.WallClockSec), ToolCalls: int32(u.ToolCalls), RepairLoops: int32(r.attempts)}}, nil
}

// AwaitOutcome blocks until the session is terminal or paused.
func (s *Service) AwaitOutcome(ctx context.Context, ref *harnessv1.SessionRef) (*harnessv1.TaskOutcome, error) {
	r, err := s.get(ctx, ref)
	if err != nil {
		return nil, gerr(err)
	}
	r.mu.Lock()
	done := r.done
	r.mu.Unlock()
	select {
	case <-done:
	case <-ctx.Done():
		return nil, gerr(herr.New(herr.Timeout, "session still running"))
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.outcome == nil {
		return nil, gerr(herr.New(herr.NotFound, "no outcome recorded"))
	}
	return r.outcome, nil
}

// StreamEvents replays the session's events and streams live ones until the current run ends.
func (s *Service) StreamEvents(ref *harnessv1.SessionRef, stream grpc.ServerStreamingServer[harnessv1.HarnessEvent]) error {
	r, err := s.get(stream.Context(), ref)
	if err != nil {
		return gerr(err)
	}
	ch, cancel := r.bus.subscribe(0)
	defer cancel()
	for {
		select {
		case e, ok := <-ch:
			if !ok {
				return nil
			}
			data, _ := structpb.NewStruct(jsonSafe(e.Data))
			if err := stream.Send(&harnessv1.HarnessEvent{Seq: e.Seq, SessionId: r.id, Type: e.Type, Data: data, At: e.At.UTC().Format(time.RFC3339Nano)}); err != nil {
				return err
			}
		case <-stream.Context().Done():
			return nil
		}
	}
}

func jsonSafe(m map[string]any) map[string]any {
	b, err := json.Marshal(m)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return out
}

// ================================================================ native hooks

// HandleNativeHook authenticates the sandbox hook shim (per-session bearer) and asks the loop to decide.
func (s *Service) HandleNativeHook(ctx context.Context, sessionID, bearer string, req hooks.WireRequest) (hooks.WireResponse, error) {
	s.mu.Lock()
	r, ok := s.sessions[sessionID]
	s.mu.Unlock()
	if !ok {
		return hooks.WireResponse{}, hooks.ErrUnauthorized
	}
	r.mu.Lock()
	tok, ls, ctl, st := r.hookToken, r.session, r.controller, r.state
	r.mu.Unlock()
	if subtle.ConstantTimeCompare([]byte(tok), []byte(bearer)) != 1 {
		return hooks.WireResponse{}, hooks.ErrUnauthorized
	}
	if terminal[st] || ls == nil || ctl == nil {
		return hooks.WireResponse{Verdict: hooks.Deny, Reason: "session is not executing"}, nil
	}
	return ctl.NativeHook(ctx, ls, req), nil
}

// ================================================================ shutdown

// Drain stops accepting work, pauses (checkpoints) every executing session at its next turn boundary, interrupts
// vendor turns still running near the deadline, then returns. Paused sessions are resumable with a new token.
func (s *Service) Drain(deadline time.Time) (paused, unfinished []string) {
	s.draining.Store(true)
	s.mu.Lock()
	var running []*rec
	for _, r := range s.sessions {
		r.mu.Lock()
		if r.running {
			running = append(running, r)
		}
		r.mu.Unlock()
	}
	s.mu.Unlock()
	for _, r := range running {
		r.ctl.RequestPause("runner shutdown")
	}
	wait := func(until time.Time) {
		for _, r := range running {
			r.mu.Lock()
			d := r.done
			r.mu.Unlock()
			select {
			case <-d:
			case <-time.After(time.Until(until)):
			}
		}
	}
	wait(deadline.Add(-s.O.InterruptGrace))
	for _, r := range running {
		r.mu.Lock()
		still := r.running
		r.mu.Unlock()
		if still {
			s.Log.Warn("interrupting turn still running at the shutdown deadline", "session", r.id)
			r.ctl.Interrupt()
		}
	}
	wait(deadline)
	s.stop() // queued sessions waiting for a slot are handed back as paused
	for _, r := range running {
		r.mu.Lock()
		if r.running {
			unfinished = append(unfinished, r.id)
		} else if r.state == StPaused {
			paused = append(paused, r.id)
		}
		r.mu.Unlock()
	}
	return paused, unfinished
}

// Wait blocks until all session goroutines finished.
func (s *Service) Wait(timeout time.Duration) bool {
	c := make(chan struct{})
	go func() { s.wg.Wait(); close(c) }()
	select {
	case <-c:
		return true
	case <-time.After(timeout):
		return false
	}
}

// initGitWorkspace makes a host workspace directory a git worktree with an empty baseline commit (no SCM checkout
// exists yet: dev stack / E2E only, MSN_HARNESS_WORKSPACE_GIT_INIT). The completion guard needs `git diff HEAD`, and
// read-only profiles cannot initialise the repository from inside the sandbox. Idempotent.
func initGitWorkspace(dir string) error {
	if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
		return nil
	}
	for _, args := range [][]string{{"init", "-q"}, {"-c", "user.email=harness@msn.local", "-c", "user.name=msn-harness", "commit", "-q", "--allow-empty", "-m", "msn: baseline workspace"}} {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("git %s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
		}
	}
	return nil
}

// DefaultExecutorFactory builds executors for real adapters.
func DefaultExecutorFactory(claudeBin, codexBin string, allowMock bool, prices map[string]adapters.ModelPrice) ExecutorFactory {
	return func(adapter string, sp adapters.Spawner) (adapters.Executor, error) {
		switch adapter {
		case "claude-code":
			cc := adapters.NewClaudeCode(sp, claudeBin, "", nil)
			if p, ok := prices["claude-code"]; ok {
				cc.Price = &p
			}
			return cc, nil
		case "codex":
			return adapters.NewCodex(sp, codexBin, "", prices, nil), nil
		case "mock":
			if !allowMock {
				return nil, herr.New(herr.PlatformBlocked, "mock adapter is disabled (MSN_HARNESS_ALLOW_MOCK)")
			}
			return adapters.NewMock(adapters.MockOptions{Turns: []adapters.MockTurn{adapters.Turn(adapters.Ev.Text("mock agent: nothing to do"), adapters.Ev.Claim("mock run"))}}), nil
		}
		return nil, errors.New("unknown adapter " + adapter)
	}
}
