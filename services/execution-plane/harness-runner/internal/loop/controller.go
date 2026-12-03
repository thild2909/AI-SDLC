package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/perf"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// Config of the loop controller.
type Config struct {
	HarnessVersion           string
	AdapterID                string
	PolicyProfile            string
	PolicyBundleHash         string
	Breakers                 BreakerConfig
	CheckpointEveryTurns     int
	CheckpointAtStart        bool // checkpoint right after session start (runner-loss resume before the first periodic one)
	BudgetAskPct             float64
	MinAttributionConfidence float64
	ModelHint                router.Tier
	// Gates evaluated through EvidenceService.EvaluateGates at completion (nil ⇒ TaskGates by tier; empty slice ⇒ none).
	Gates func(tier commonv1.RiskTier) []string
	// AllowedIsolation for attestations (default microvm + container; "none" only with the explicit dev flag).
	AllowedIsolation []sandbox.Isolation
	Signer           sandbox.Signer
	// ContextTokens fixes the context-package budget; 0 ⇒ derived per model from its context window (ContextBudget:
	// (window − ContextReserveTokens) × ContextShare, window = min(model window, adapter MaxContextTokens)).
	ContextTokens        int32
	ContextReserveTokens int
	ContextShare         float64
	// Ensemble: optional multi-model verification of high-risk claims (see ensemble.go).
	Ensemble EnsembleConfig
	// Delegation: platform-level agent self-delegation limits (see delegation.go).
	Delegation   DelegationConfig
	Workdir      string
	AllowedTools []string
	// PermissionMode passed to the adapter session ("plan" ⇒ the vendor CLI's own read-only mode).
	PermissionMode string
	// RoleOutputSchemas maps role → output_schema id (agents/roles/*.json; LoadRoleOutputSchemas). Completion claims of
	// a mapped role are validated against OutputSchemas[id]; nil ⇒ schema unavailable, only citations are checked.
	RoleOutputSchemas map[string]string
	// NativeApprovalWait: how long a native pre-tool hook that needs an approval waits for the Inbox decision (polling
	// the policy re-evaluation) before falling back to pausing the session. 0 ⇒ pause immediately. Keeps autopilot /
	// a watching human from costing a full pause → checkpoint → resume cycle per approval.
	NativeApprovalWait time.Duration
	// NativeApprovalPoll is the polling interval (default 5s).
	NativeApprovalPoll time.Duration
	// TransientRetries: consecutive transient executor errors of a native CLI (rate limit, 5xx, crash, lost vendor
	// session) retried without attribution / repair attempt (default 3; negative ⇒ never).
	TransientRetries int
	// TransientBackoff is the first retry delay, doubled per retry, capped at 1 minute (default 5s).
	TransientBackoff time.Duration
}

// TaskGates are the task-level gates the harness pre-checks (G4+ are integration/release gates run by the orchestrator).
func TaskGates(t commonv1.RiskTier) []string {
	if t <= commonv1.RiskTier_RISK_TIER_T0 {
		return []string{"G2"}
	}
	return []string{"G1", "G2", "G3"}
}

// ApplicableGates drops the code-proof gates (G2 lint/typecheck, G3 per-AC proof) for a task that cannot run checks
// (a read-only role such as the architect's contract task): it can never produce that evidence, so the gates would
// block its completion forever. The ACs are proven by the implementing and verifier tasks; G1 still applies.
func ApplicableGates(gates, allowedCapabilities []string) []string {
	if contract.CanRunChecks(allowedCapabilities) {
		return gates
	}
	out := make([]string, 0, len(gates))
	for _, g := range gates {
		if g != "G2" && g != "G3" {
			out = append(out, g)
		}
	}
	return out
}

// Deps are the collaborators of the controller.
type Deps struct {
	Executor  adapters.Executor
	Tools     ToolInvoker
	Workspace Workspace
	State     *state.Manager
	Hooks     *hooks.Engine
	Router    *router.Router
	Guard     Completion
	Svc       *clients.Set
	// SecondExecutor builds an executor of another adapter for an ensemble second opinion (runs in the same attested
	// sandbox, read-only). Optional: nil ⇒ only another model of the primary adapter.
	SecondExecutor func(adapter string) (adapters.Executor, error)
	// PerfExec runs declared perf checks (k6) in the task's sandbox (the Sandbox Manager). Optional: nil ⇒ not run.
	PerfExec perf.Execer
	// SandboxLive re-verifies the live sandbox (destroyed / TTL) via the Sandbox Manager. Optional.
	SandboxLive func() error
	Now         func() time.Time
	IDs         func(prefix string) string
	OnEvent     func(typ string, data map[string]any)
	Log         *slog.Logger
}

// Controller runs tasks.
type Controller struct {
	D   Deps
	Cfg Config
}

// New builds a controller with defaults.
func New(d Deps, cfg Config) *Controller {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Log == nil {
		d.Log = slog.Default()
	}
	if cfg.Breakers == (BreakerConfig{}) {
		cfg.Breakers = DefaultBreakers
	}
	if cfg.PolicyProfile == "" {
		cfg.PolicyProfile = "standard"
	}
	if cfg.Workdir == "" {
		cfg.Workdir = sandbox.Workdir
	}
	if cfg.TransientRetries == 0 {
		cfg.TransientRetries = 3
	}
	if cfg.TransientBackoff == 0 {
		cfg.TransientBackoff = 5 * time.Second
	}
	if d.Svc == nil {
		d.Svc = &clients.Set{}
	}
	return &Controller{D: d, Cfg: cfg}
}

// TaskRequest starts a task.
type TaskRequest struct {
	Contract      *commonv1.TaskContract
	FencingToken  int64
	Attestation   *sandbox.Attestation
	SessionID     string
	PriorFailures []string
	Control       *Control
	// OnSession is called once the live session exists (native hook routing, status snapshots).
	OnSession func(*Session)
	// Overlay: a Loop C candidate (prompt / skill) applied to this task only (held-out / shadow evaluation).
	Overlay *CandidateOverlay
	// Pin: benchmark model pin (StartTaskRequest.model_pin) — wins over routing, never over the tenant allowlist.
	Pin *router.Pin
	// MemoryMode: memory ablation (on | off | shadow; "" = on), see memorymode.go.
	MemoryMode string
}

// ResumeRequest resumes from a checkpoint with a strictly higher fencing token.
type ResumeRequest struct {
	Contract     *commonv1.TaskContract
	FencingToken int64
	Attestation  *sandbox.Attestation
	CheckpointID string // empty ⇒ latest
	Control      *Control
	OnSession    func(*Session)
}

func (c *Controller) attest(s *Session) error {
	if err := sandbox.Ensure(s.Attestation, sandbox.Expectations{TenantID: s.Contract.Scope.TenantId, TaskID: s.Contract.TaskId,
		PolicyBundleHash: c.Cfg.PolicyBundleHash, AllowedIsolation: c.Cfg.AllowedIsolation, Signer: c.Cfg.Signer, Now: c.D.Now()}); err != nil {
		return err
	}
	if c.D.SandboxLive != nil {
		if err := c.D.SandboxLive(); err != nil {
			if herr.CodeOf(err) != herr.SandboxNotAttested {
				return herr.Wrap(herr.SandboxNotAttested, err, "sandbox verification failed")
			}
			return err
		}
	}
	return nil
}

func validateContract(ct *commonv1.TaskContract) error {
	if ct == nil || ct.Scope == nil || ct.Scope.TenantId == "" {
		return herr.New(herr.BadInput, "contract with scope.tenant_id is required")
	}
	if !contract.Verify(ct) {
		return herr.New(herr.BadInput, "contract_hash missing or does not match contract content (compile the contract first)")
	}
	if len(ct.Acceptance) == 0 {
		return herr.New(herr.BlockedSpec, "task %s has no acceptance criteria", ct.TaskId)
	}
	return nil
}

// ================================================================ start

// RunTask runs a compiled contract inside an attested sandbox until an outcome.
// Errors are returned for refusals that happen before any journal exists (bad contract, missing attestation,
// stale fencing token) and for infrastructure failures (journal / store), which the service maps to outcomes.
func (c *Controller) RunTask(ctx context.Context, req TaskRequest) (Result, error) {
	ctx, span := startTaskSpan(ctx, "harness.task.run", req.Contract, req.FencingToken)
	r, err := c.runTask(ctx, req)
	endTaskSpan(span, r, err)
	return r, err
}

func (c *Controller) runTask(ctx context.Context, req TaskRequest) (Result, error) {
	if err := validateContract(req.Contract); err != nil {
		return Result{}, err
	}
	ct := req.Contract
	ctl := req.Control
	if ctl == nil {
		ctl = NewControl()
	}
	s := &Session{Contract: ct, Attestation: req.Attestation, Ctl: ctl}
	// Invariant H2: no attested sandbox ⇒ no execution (nothing is journaled or started).
	if err := c.attest(s); err != nil {
		return Result{}, err
	}
	d := c.D
	agentRunID := d.IDs("ar")
	sessionID := req.SessionID
	if sessionID == "" {
		sessionID = d.IDs("ses")
	}
	j, err := d.State.Open(ctx, ct.Scope.TenantId, ct.TaskId, agentRunID, req.FencingToken)
	if err != nil {
		return Result{}, err
	}
	now := d.Now()
	b := ct.GetBudget()
	s.J = j
	s.Budget = NewBudget(BudgetLimits{Tokens: b.GetTokens(), USD: b.GetUsd(), ToolCalls: int64(b.GetToolCalls()), WallClockSec: int64(b.GetWallClockSec())}, now, c.Cfg.BudgetAskPct)
	s.Br = &Breakers{Cfg: c.Cfg.Breakers}
	tier, _ := contract.TierOf(ct.RiskTier)
	if err := d.Router.Refresh(ctx, ct.Scope.TenantId); err != nil {
		// price / health / adopted weights unavailable: last-known values (or the static tables) are used
		d.Log.Warn("model router refresh failed (routing on last-known data)", "err", err, "task", ct.TaskId)
	}
	routing, err := d.Router.Route(router.Request{AdapterID: c.Cfg.AdapterID, Role: contract.RoleName(ct.Role), RiskTier: string(tier), BudgetTokens: b.GetTokens(),
		AcceptanceN: len(ct.Acceptance), OwnershipN: len(ct.OwnershipPaths), PriorFailures: req.PriorFailures, Hint: c.Cfg.ModelHint, TenantID: ct.Scope.TenantId, Pin: req.Pin})
	if err != nil {
		return Result{}, err
	}
	s.St = &LoopState{SessionID: sessionID, AgentRunID: agentRunID, History: []HistoryItem{}, Attributions: []Attribution{}, Routing: routing,
		DeniedNative: []string{}, EvidenceRefs: []string{}, PendingApprovals: map[string]string{}, Checks: map[string]string{}, StartedAt: state.NormTime(now),
		Overlay: req.Overlay, Pin: req.Pin, MemoryMode: req.MemoryMode}
	s.replayResults = map[string]adapters.ToolResult{}
	if req.OnSession != nil {
		req.OnSession(s)
	}
	s.Run = &state.AgentRun{AgentRunID: agentRunID, TenantID: ct.Scope.TenantId, TaskID: ct.TaskId, Adapter: c.Cfg.AdapterID, AdapterVersion: d.Executor.ID(),
		HarnessVersion: c.Cfg.HarnessVersion, Model: routing.Model, ModelTier: string(routing.Tier), RoutingReasons: routing.Reasons,
		SandboxAttestation: s.Attestation.Digest, ContractHash: ct.ContractHash, Status: "starting", StartedAt: now}
	if err := d.State.Store.UpsertRun(ctx, *s.Run); err != nil {
		return Result{}, err
	}
	refuse := func(reason string, code herr.Code, inbox string) (Result, error) {
		if _, err := j.Append(ctx, state.KResult, map[string]any{"outcome": string(Refused), "reason": reason, "code": string(code), "inbox_item_id": inbox}); err != nil {
			return Result{}, err
		}
		if err := c.updateRun(ctx, s, string(Refused), false); err != nil {
			d.Log.Warn("agent run update failed (refused session)", "err", err, "agent_run", s.Run.AgentRunID)
		}
		r := c.result(s, Refused, reason)
		r.ErrorCode, r.InboxItemID = code, inbox
		c.emit(ctx, s, "harness.session_ended", map[string]any{"outcome": string(Refused), "reason": reason})
		return r, nil
	}

	// session.start (closed): tenant/project, attestation, policy profile
	if hr := c.hook(ctx, s, hooks.SessionStart, map[string]any{"attestation_digest": s.Attestation.Digest, "policy_profile": c.Cfg.PolicyProfile, "contract_hash": ct.ContractHash}); hr.Blocked {
		return refuse("session.start blocked: "+strings.Join(hr.Reasons, "; "), herr.PolicyDeny, "")
	}
	// Policy AGENT_START (fail-closed): role, autonomy, intent anchor = spec/task
	ds := c.policy(ctx, s, "AGENT_START", "agent.start", "agent.start", "task:"+ct.TaskId, map[string]any{
		"role": contract.RoleName(ct.Role), "goal": ct.Goal, "spec_id": ct.SpecId, "spec_version": ct.SpecVersion, "model": routing.Model, "contract_hash": ct.ContractHash}, "SE0", "")
	if _, err := j.Append(ctx, state.KPolicyDecided, map[string]any{"phase": "AGENT_START", "decision": decisionMap(ds)}); err != nil {
		return Result{}, err
	}
	switch ds.Verdict {
	case "deny":
		return refuse("AGENT_START denied: "+ds.Reason, herr.PolicyDeny, "")
	case "ask":
		inbox := c.requestApproval(ctx, s, "agent.start", "SE0", map[string]any{"decision_id": ds.DecisionId, "reason": ds.Reason, "role": contract.RoleName(ct.Role)})
		return refuse("AGENT_START requires approval: "+ds.Reason, herr.ApprovalRequired, inbox)
	}
	// Evidence: the sandbox attestation (docs/04 §5.1 step 3).
	c.recordEvidence(ctx, s, "sandbox_attestation", map[string]any{"attestation_digest": s.Attestation.Digest, "image_digest": s.Attestation.ImageDigest,
		"profile_hash": s.Attestation.ProfileHash, "policy_bundle_hash": s.Attestation.PolicyBundleHash, "driver": s.Attestation.Driver, "isolation": string(s.Attestation.Isolation)})

	caps := d.Executor.Capabilities()
	if d.Svc.Context == nil {
		return refuse("context engine not configured", herr.Internal, "")
	}
	// task.start memory hook (docs/06 §5.3): memories are retrieved by the Context Engine per the Memory Requirement
	// Profile into its budgeted, trust-framed memory slot — one path, no second harness-rendered memory block
	pkg, err := c.assemble(ctx, s, c.assembleFor(s))
	if err != nil {
		// a precondition only a person can fix (e.g. the role's required skills are not active): blocked, not retried
		if status.Code(err) == codes.FailedPrecondition {
			return refuse("context assembly blocked: "+status.Convert(err).Message(), herr.PlatformBlocked, "")
		}
		return refuse("context assembly failed: "+err.Error(), herr.UpstreamTransient, "")
	}
	if err := c.journalMemory(ctx, j, "task.start", pkg, ct.MemoryProfile); err != nil {
		return Result{}, err
	}
	s.St.ContextDigest, s.St.ContextRef = pkg.Digest, pkg.PackageId
	s.Run.ContextDigest = pkg.Digest
	for _, ev := range []hooks.Event{hooks.AgentStart, hooks.TaskStart} {
		if hr := c.hook(ctx, s, ev, map[string]any{"context_digest": pkg.Digest, "model": routing.Model, "acceptance": acIDs(ct), "budget": ct.Budget}); hr.Blocked {
			return refuse(string(ev)+" blocked: "+strings.Join(hr.Reasons, "; "), herr.PolicyDeny, "")
		}
	}
	system, brief := c.renderContext(ct, pkg)
	if o := s.St.Overlay; o != nil {
		if err := o.Validate(); err != nil {
			return refuse(err.Error(), herr.BadInput, "")
		}
		system += o.systemText()
		if _, err := s.J.Append(ctx, KCandidateOverlay, o.journal()); err != nil {
			return Result{}, err
		}
	}
	spec := adapters.SessionSpec{SessionID: sessionID, TenantID: ct.Scope.TenantId, ProjectID: ct.Scope.ProjectId, TaskID: ct.TaskId, AgentRunID: agentRunID,
		Role: contract.RoleName(ct.Role), Model: routing.Model, SandboxID: s.Attestation.SandboxID, AttestationDigest: s.Attestation.Digest,
		ContextPackageRef: pkg.PackageId, SystemPrompt: system, PolicyProfile: c.Cfg.PolicyProfile, Workdir: c.Cfg.Workdir, AllowedTools: c.Cfg.AllowedTools, PermissionMode: c.Cfg.PermissionMode}
	h, err := d.Executor.Start(ctx, spec)
	if err != nil {
		return refuse("executor start failed: "+err.Error(), herr.UpstreamBroken, "")
	}
	s.H = h
	s.St.NextInput = adapters.TurnInput{Message: brief}
	s.Run.Status = "running"
	if err := d.State.Store.UpsertRun(ctx, *s.Run); err != nil {
		return Result{}, err
	}
	if _, err := j.Append(ctx, state.KSessionStarted, map[string]any{"session_id": sessionID, "contract_hash": ct.ContractHash, "attestation_digest": s.Attestation.Digest,
		"adapter": d.Executor.ID(), "model": routing.Model, "routing": routing, "context_digest": pkg.Digest, "capabilities": caps, "fencing_token": req.FencingToken}); err != nil {
		return Result{}, err
	}
	c.emit(ctx, s, "harness.session_started", map[string]any{"adapter": d.Executor.ID(), "model": routing.Model, "attestation": s.Attestation.Digest, "context_digest": pkg.Digest})
	if c.Cfg.CheckpointAtStart {
		// a runner lost before the first periodic checkpoint must still be resumable: resume restores this checkpoint
		// and replays the journaled tool results after it (executed calls are never re-run)
		if _, err := c.checkpoint(ctx, s, state.CPPeriodic); err != nil {
			return Result{}, err
		}
	}
	return c.loop(ctx, s)
}

func acIDs(ct *commonv1.TaskContract) []string {
	var out []string
	for _, a := range ct.Acceptance {
		out = append(out, a.AcId)
	}
	return out
}

// CompletionProtocol is appended to every system prompt.
const CompletionProtocol = "When — and only when — every acceptance criterion is met and every required check has been run and passed, " +
	"end your final message with <msn:completion>{\"summary\":\"...\",\"evidence_refs\":[]}</msn:completion>. A claim without it is ignored; " +
	"a claim with TODOs, stubs, skipped tests or checks that were not run is rejected."

// nativeTools reports a vendor CLI that runs its own tools (pre-tool hooks enforce policy).
func (c *Controller) nativeTools() bool {
	return c.D.Executor != nil && c.D.Executor.ToolExecution() == adapters.NativeHooked
}

// renderContext renders the system prompt (context system + completion protocol + output schema) and the brief.
func (c *Controller) renderContext(ct *commonv1.TaskContract, pkg *aiv1.ContextPackage) (string, string) {
	native := c.nativeTools()
	system := strings.TrimSpace(pkg.System+"\n\n"+CompletionProtocol) + c.outputSchemaPrompt(ct)
	if c.Cfg.Delegation.Enabled && native && delegationAllowed(ct.AllowedCapabilities) {
		system += "\n\n" + adapters.DelegateMarkerHelp
	}
	var b strings.Builder
	if pkg.Prefix != "" {
		b.WriteString(pkg.Prefix + "\n\n")
	}
	b.WriteString("Task " + ct.TaskId + ": " + ct.Goal + "\n\nAcceptance criteria:\n")
	for _, a := range ct.Acceptance {
		st := a.Statement
		if st == "" {
			st = strings.TrimSpace("Given " + a.Given + " when " + a.When + " then " + a.Then)
		}
		b.WriteString("- " + a.AcId + ": " + st + "\n")
	}
	if len(ct.NonGoals) > 0 {
		b.WriteString("\nNon-goals: " + strings.Join(ct.NonGoals, "; ") + "\n")
	}
	if native {
		b.WriteString("\n" + checksBrief(ct))
		b.WriteString("\nCompletion: when every acceptance criterion is met, end your final message with exactly one marker like this (valid JSON, no code fences):\n" +
			c.completionExample(ct) + "\n")
	} else if docsOnlyChecks(ct.RequiredChecks) {
		b.WriteString("\n" + docsBrief(append([]string(nil), ct.RequiredChecks...)))
	} else {
		b.WriteString("\nRequired checks (run each with the check.run tool or your shell): " + strings.Join(ct.RequiredChecks, ", ") + "\n")
	}
	for _, sl := range pkg.Slots {
		fmt.Fprintf(&b, "\n<msn:context name=%q framing=%q>\n%s\n</msn:context>\n", sl.Name, sl.Framing, sl.Content)
	}
	return system, b.String()
}

// ================================================================ resume

// ResumeTask resumes from a checkpoint with a strictly higher fencing token. Side effects that already ran are
// never re-run: journaled results are replayed; pending ledger entries are reconciled by idempotency key.
func (c *Controller) ResumeTask(ctx context.Context, req ResumeRequest) (Result, error) {
	ctx, span := startTaskSpan(ctx, "harness.task.resume", req.Contract, req.FencingToken)
	r, err := c.resumeTask(ctx, req)
	endTaskSpan(span, r, err)
	return r, err
}

func (c *Controller) resumeTask(ctx context.Context, req ResumeRequest) (Result, error) {
	if err := validateContract(req.Contract); err != nil {
		return Result{}, err
	}
	ct := req.Contract
	ctl := req.Control
	if ctl == nil {
		ctl = NewControl()
	}
	s := &Session{Contract: ct, Attestation: req.Attestation, Ctl: ctl}
	if err := c.attest(s); err != nil {
		return Result{}, err
	}
	d := c.D
	tenant := ct.Scope.TenantId
	latest, err := d.State.Store.LatestCheckpoint(ctx, tenant, ct.TaskId)
	if err != nil {
		return Result{}, err
	}
	if latest == nil {
		return Result{}, herr.New(herr.NotFound, "no checkpoint for task %s", ct.TaskId)
	}
	if req.CheckpointID != "" && req.CheckpointID != latest.CheckpointID {
		return Result{}, herr.New(herr.Conflict, "checkpoint %s is not the latest (%s): resuming from an older checkpoint would replay side effects", req.CheckpointID, latest.CheckpointID)
	}
	var st LoopState
	if err := json.Unmarshal(latest.State, &st); err != nil {
		return Result{}, herr.Wrap(herr.Internal, err, "decode checkpoint state")
	}
	if st.ExecutorRef == nil {
		return Result{}, herr.New(herr.Internal, "checkpoint has no executor reference")
	}
	j, err := d.State.OpenResume(ctx, tenant, ct.TaskId, st.AgentRunID, req.FencingToken)
	if err != nil {
		return Result{}, err
	}
	after, err := d.State.Store.ReadJournal(ctx, tenant, ct.TaskId, latest.JournalSeq)
	if err != nil {
		return Result{}, err
	}
	all, err := d.State.Store.ReadJournal(ctx, tenant, ct.TaskId, 0)
	if err != nil {
		return Result{}, err
	}
	j.LastSeq = latest.JournalSeq
	if n := len(all); n > 0 {
		j.LastSeq = all[n-1].Seq
	}
	if st.PendingApprovals == nil {
		st.PendingApprovals = map[string]string{}
	}
	if st.Checks == nil {
		st.Checks = map[string]string{}
	}
	s.J, s.St = j, &st
	if req.OnSession != nil {
		req.OnSession(s)
	}
	s.Br = &Breakers{Cfg: c.Cfg.Breakers, State: st.Breaker}
	s.Budget = RestoreBudget(st.Budget, d.Now(), c.Cfg.BudgetAskPct)
	s.replayResults = map[string]adapters.ToolResult{}
	for _, e := range after {
		var p struct {
			CallID string               `json:"call_id"`
			Result *adapters.ToolResult `json:"result"`
		}
		if e.Kind == state.KToolCompleted || e.Kind == state.KToolDenied || e.Kind == state.KSideEffectCommit {
			if json.Unmarshal(e.Payload, &p) == nil && p.Result != nil {
				s.replayResults[p.CallID] = *p.Result
			}
		}
	}
	pending, err := d.State.Store.LedgerPending(ctx, tenant, ct.TaskId)
	if err != nil {
		return Result{}, err
	}
	h, err := d.Executor.Resume(ctx, *st.ExecutorRef)
	if err != nil {
		return Result{}, herr.Wrap(herr.UpstreamBroken, err, "executor resume")
	}
	s.H = h
	run, err := d.State.Store.GetRun(ctx, tenant, st.AgentRunID)
	if err != nil {
		return Result{}, err
	}
	if run == nil {
		return Result{}, herr.New(herr.NotFound, "agent run %s missing", st.AgentRunID)
	}
	run.Status, run.SandboxAttestation, run.EndedAt = "running", s.Attestation.Digest, nil
	s.Run = run
	if err := d.State.Store.UpsertRun(ctx, *run); err != nil {
		return Result{}, err
	}
	replayed := make([]string, 0, len(s.replayResults))
	for k := range s.replayResults {
		replayed = append(replayed, k)
	}
	sort.Strings(replayed)
	unrec := []string{}
	for _, p := range pending {
		unrec = append(unrec, p.IdempotencyKey)
	}
	// A pending needs_input is answered through Steer before Resume.
	if st.PendingInbox != "" {
		if steers := ctl.takeSteers(); len(steers) > 0 {
			for _, sv := range steers {
				c.intervention(ctx, s, "clarification", sv.Actor, "SPEC_GAP", "")
			}
			ctl.mu.Lock()
			ctl.steers = append(steers, ctl.steers...)
			ctl.mu.Unlock()
		}
		if st.PendingTurn == nil && st.NextInput.Message == "" && len(st.NextInput.ToolResults) == 0 {
			// the agent was told to stop and wait: say that the wait is over (else it only gets a generic "continue")
			st.NextInput.Message = "The pending human decision (inbox " + st.PendingInbox + ") has been made and the session resumed. " +
				"If you were waiting for an approval, retry the exact same command now — if it is still refused, the approval was denied: choose another approach. " +
				"Then continue with the task."
		}
		st.PendingInbox = ""
	}
	if _, err := j.Append(ctx, state.KSessionResumed, map[string]any{"checkpoint_id": latest.CheckpointID, "checkpoint_kind": latest.Kind, "from_journal_seq": latest.JournalSeq,
		"fencing_token": req.FencingToken, "attestation_digest": s.Attestation.Digest, "replayed_results": replayed, "unreconciled_side_effects": unrec}); err != nil {
		return Result{}, err
	}
	c.emit(ctx, s, "harness.session_resumed", map[string]any{"checkpoint_id": latest.CheckpointID, "fencing_token": req.FencingToken})
	return c.loop(ctx, s)
}

// ================================================================ main loop

func (c *Controller) loop(ctx context.Context, s *Session) (Result, error) {
	d := c.D
	st := s.St
	for {
		if cn := s.Ctl.cancelled(); cn != nil {
			c.intervention(ctx, s, "cancel", cn.Actor, "OTHER", "")
			return c.finish(ctx, s, Cancelled, fmt.Sprintf("cancelled by %s: %s", firstActor(cn.Actor), cn.Message), finishOpts{})
		}
		if st.PendingTurn == nil {
			if why := s.Ctl.pauseReason(); why != "" {
				cp, err := c.checkpoint(ctx, s, state.CPPause)
				if err != nil {
					return Result{}, err
				}
				return c.finish(ctx, s, Paused, why, finishOpts{checkpoint: cp})
			}
			// no attested sandbox ⇒ no execution (TTL may elapse mid-run)
			if err := c.attest(s); err != nil {
				cp, cerr := c.checkpoint(ctx, s, state.CPPause)
				if cerr != nil && herr.CodeOf(cerr) == herr.StaleFencingToken {
					return Result{}, cerr
				}
				return c.finish(ctx, s, Paused, "sandbox attestation no longer valid: "+err.Error(), finishOpts{checkpoint: cp, code: herr.SandboxNotAttested})
			}
			if steers := s.Ctl.takeSteers(); len(steers) > 0 {
				msgs := []string{}
				if st.NextInput.Message != "" {
					msgs = append(msgs, st.NextInput.Message)
				}
				actors := []string{}
				for _, sv := range steers {
					msgs = append(msgs, "Steering from "+sv.Actor+":\n"+sv.Message)
					actors = append(actors, sv.Actor)
				}
				st.NextInput.Message = strings.Join(msgs, "\n\n")
				if _, err := s.J.Append(ctx, state.KSteerSent, map[string]any{"source": "human", "actors": actors}); err != nil {
					return Result{}, err
				}
			}
			if st.NextInput.Message == "" && len(st.NextInput.ToolResults) == 0 {
				st.NextInput.Message = "Continue with the task. Claim completion only when all acceptance criteria are met and the required checks have been run."
			}
			turnIndex := st.Turn
			s.lastInput = st.NextInput
			c.armHookBudget(s)
			events, err := c.runTurn(ctx, s, turnIndex)
			if err != nil {
				return Result{}, err
			}
			st.Turn++
			st.NextInput = adapters.TurnInput{}
			st.PendingTurn = &PendingTurn{TurnIndex: turnIndex, Events: events, Results: []adapters.ToolResult{}}
		}

		// ---- act: process the turn's events (tool calls through hooks + guard + PEP + tools)
		if r, err := c.processTurn(ctx, s); err != nil || r != nil {
			if err != nil {
				return Result{}, err
			}
			return *r, nil
		}
		turn := st.PendingTurn
		st.PendingTurn = nil

		// ---- observe: fingerprint, breakers, budget
		s.Budget.Tick(d.Now())
		fp, err := d.Workspace.Fingerprint(ctx)
		if err != nil {
			if herr.CodeOf(err) == herr.SandboxNotAttested {
				cp, _ := c.checkpoint(ctx, s, state.CPPause)
				return c.finish(ctx, s, Paused, "sandbox unavailable: "+err.Error(), finishOpts{checkpoint: cp, code: herr.SandboxNotAttested})
			}
			fp = "unavailable"
		}
		prevFP := st.LastFingerprint
		st.LastFingerprint = fp
		if _, err := s.J.Append(ctx, state.KTurnCompleted, map[string]any{"turn": turn.TurnIndex, "fingerprint": fp, "usage": s.Budget.State.Usage, "tool_results": len(turn.Results)}); err != nil {
			return Result{}, err
		}
		s.Run.TokensIn, s.Run.TokensOut, s.Run.USD = s.Budget.State.Usage.TokensIn, s.Budget.State.Usage.TokensOut, s.Budget.State.Usage.USD
		// cost accounting: CUMULATIVE usage of this agent run; the platform charges (cumulative − already accrued)
		// to the agent_run → task → work_item → project → tenant budgets, so replays/duplicates never double-charge
		c.emit(ctx, s, "usage.recorded", map[string]any{"usage": s.Budget.State.Usage, "turn": turn.TurnIndex, "cumulative": true})
		if s.nativeBreach != "" {
			_, _ = s.J.Append(ctx, state.KNativeBreach, map[string]any{"reason": s.nativeBreach})
			return c.escalate(ctx, s, "native_policy_breach", s.nativeBreach, "", "")
		}
		bfp := fp
		if readOnlyRole(s.Contract) {
			// a read-only task never changes the workspace: new distinct tool calls are its progress (readOnlyProgress)
			bfp = fp + "|" + st.readOnlyProgress(turn.Events)
		}
		trip := s.Br.ObserveTurn(turn.Events, bfp)
		if trip == nil && s.pendingTrip != "" {
			trip = &BreakerTrip{Kind: "failing_check_streak", Reason: s.pendingTrip}
		}
		if trip != nil {
			if _, err := s.J.Append(ctx, state.KBreakerTripped, trip); err != nil {
				return Result{}, err
			}
			c.emit(ctx, s, "harness.breaker_tripped", map[string]any{"kind": trip.Kind, "reason": trip.Reason})
			return c.escalate(ctx, s, "breaker", "breaker "+trip.Kind+": "+trip.Reason, "", "")
		}
		var claim, execErr, badClaim *adapters.Event
		for i := range turn.Events {
			e := &turn.Events[i]
			if e.Type == adapters.EvCompletionClaim && claim == nil {
				claim = e
			}
			if e.Type == adapters.EvError && execErr == nil {
				execErr = e
			}
			if e.Type == adapters.EvCompletionInvalid && badClaim == nil {
				badClaim = e
			}
		}
		if execErr == nil {
			st.TransientRetries = 0
		}
		// delegated sub-tasks: a claim (or a turn that only delegated) waits for the open children; results the agent
		// has not seen block the claim and are fed back first (the parent never completes before its children)
		delegMsg := ""
		if len(st.Delegations) > 0 {
			blocked, interrupted, err := c.settleDelegations(ctx, s, claim != nil, turn.Events)
			if err != nil {
				return Result{}, err
			}
			delegMsg, st.NextInput.Message = st.NextInput.Message, ""
			if blocked && claim != nil {
				_, _ = s.J.Append(ctx, state.KCompletionReject, map[string]any{"blockers": []map[string]any{{"kind": "delegations_open", "detail": "delegated sub-task results not yet reviewed"}}})
				claim = nil
			}
			if interrupted {
				st.NextInput = adapters.TurnInput{ToolResults: turn.Results, Message: delegMsg}
				continue
			}
		}
		nativeInbox := s.Ctl.takeNativeInbox()
		if nativeInbox != "" && st.PendingInbox == "" {
			st.PendingInbox = nativeInbox
		}
		// a claim is verified BEFORE the budget / pending-approval pause: a turn that finished the task and crossed a
		// budget threshold on the way must not be escalated or paused instead of being verified
		if claim != nil && st.PendingInbox == "" {
			st.NextInput = adapters.TurnInput{ToolResults: turn.Results}
			if r, err := c.handleClaim(ctx, s, *claim, fp, prevFP); err != nil || r != nil {
				if err != nil {
					return Result{}, err
				}
				return *r, nil
			}
		}
		if r, err := c.checkBudget(ctx, s); err != nil || r != nil {
			if err != nil {
				return Result{}, err
			}
			return *r, nil
		}
		if st.PendingInbox != "" {
			cp, err := c.checkpoint(ctx, s, state.CPPause)
			if err != nil {
				return Result{}, err
			}
			return c.finish(ctx, s, Paused, "waiting for human input", finishOpts{checkpoint: cp, inbox: st.PendingInbox})
		}
		if claim != nil {
			// handled above (rejected ⇒ repair feedback already in NextInput)
		} else if execErr != nil {
			st.NextInput = adapters.TurnInput{ToolResults: turn.Results}
			if retried, err := c.retryTransient(ctx, s, execErr); err != nil {
				return Result{}, err
			} else if !retried {
				if r, err := c.handleFailure(ctx, s, fp, prevFP, failure{err: execErr}); err != nil || r != nil {
					if err != nil {
						return Result{}, err
					}
					return *r, nil
				}
			}
		} else {
			st.NextInput = adapters.TurnInput{ToolResults: turn.Results}
			if badClaim != nil {
				// a marker the harness could not parse is not a claim: say so (else the agent believes it claimed)
				st.NextInput.Message = "Your <msn:completion> marker was found but could not be parsed (" + badClaim.Message + "). " +
					"Re-send it as valid JSON with no code fences, exactly in this form:\n" + c.completionExample(s.Contract)
			}
		}
		if st.pendingWorking != "" {
			st.NextInput.Message = strings.TrimSpace(st.NextInput.Message + "\n\n" + st.pendingWorking)
			st.pendingWorking = ""
		}
		if delegMsg != "" {
			st.NextInput.Message = strings.TrimSpace(st.NextInput.Message + "\n\n" + delegMsg)
		}
		if n := c.Cfg.CheckpointEveryTurns; n > 0 && st.Turn%n == 0 {
			if _, err := c.checkpoint(ctx, s, state.CPPeriodic); err != nil {
				return Result{}, err
			}
		}
	}
}

// runTurn runs one vendor turn, journaling every event. Executor crashes become error events.
func (c *Controller) runTurn(ctx context.Context, s *Session, turnIndex int) (events []adapters.Event, err error) {
	ctx, span := startTurnSpan(ctx, s, turnIndex)
	defer func() { endTurnSpan(span, events, err) }()
	tctx, cancel := context.WithCancel(ctx)
	s.Ctl.setTurnCancel(cancel)
	defer func() { s.Ctl.setTurnCancel(nil); cancel() }()
	c.emit(ctx, s, "turn.started", map[string]any{"turn": turnIndex})
	ch, err := c.D.Executor.RunTurn(tctx, s.H, s.St.NextInput)
	if err != nil {
		events = append(events, adapters.Event{Type: adapters.EvError, Code: string(herr.UpstreamBroken), Message: err.Error()})
		if _, jerr := s.J.Append(ctx, state.KExecutorEvent, map[string]any{"turn": turnIndex, "event": events[0]}); jerr != nil {
			return nil, jerr
		}
		return events, nil
	}
	var jerr error
	for e := range ch {
		events = append(events, e)
		if jerr == nil {
			_, jerr = s.J.Append(ctx, state.KExecutorEvent, map[string]any{"turn": turnIndex, "event": e})
		}
		if e.Type == adapters.EvUsage {
			s.Budget.AddUsage(e.TokensIn, e.TokensOut, e.USD)
		}
		if c.D.OnEvent != nil {
			c.D.OnEvent("executor."+string(e.Type), map[string]any{"turn": turnIndex, "call_id": e.CallID, "capability": e.Capability})
		}
	}
	return events, jerr
}

// ================================================================ act

func (c *Controller) processTurn(ctx context.Context, s *Session) (*Result, error) {
	turn := s.St.PendingTurn
	native := c.D.Executor.ToolExecution() == adapters.NativeHooked
	for turn.Idx < len(turn.Events) {
		e := turn.Events[turn.Idx]
		switch e.Type {
		case adapters.EvToolCallRequest:
			if native {
				if err := c.auditNativeCall(ctx, s, e); err != nil {
					return nil, err
				}
				break
			}
			res, pause, err := c.handleToolCall(ctx, s, e)
			if err != nil {
				return nil, err
			}
			if pause != "" {
				cp, err := c.checkpoint(ctx, s, state.CPPause) // idx still points at this call: re-evaluated on resume
				if err != nil {
					return nil, err
				}
				r, err := c.finish(ctx, s, Paused, fmt.Sprintf("tool call %s awaiting approval", e.CallID), finishOpts{checkpoint: cp, inbox: pause})
				return &r, err
			}
			turn.Results = append(turn.Results, res)
		case adapters.EvToolCallComplete:
			if native {
				s.mu.Lock()
				denied := contains(s.St.DeniedNative, e.CallID)
				if key, asked := s.St.AskedNative[e.CallID]; asked && e.Status == "ok" {
					// executed after an "ask": legitimate only if the pre-tool hook got the approval for this exact call
					if s.St.ApprovedNative[key] > 0 {
						s.St.ApprovedNative[key]--
					} else {
						denied = true
					}
					delete(s.St.AskedNative, e.CallID)
				}
				s.mu.Unlock()
				if e.Status == "ok" && denied {
					s.nativeBreach = fmt.Sprintf("native tool call %s executed although policy denied it (hook coverage gap)", e.CallID)
				}
				c.hook(ctx, s, hooks.ToolAfter, map[string]any{"call_id": e.CallID, "status": e.Status})
				s.St.noteRecentTool(e.CallID, e.Capability, e.Status != "ok", e.Output, turn.TurnIndex)
			}
		case adapters.EvDelegationRequest:
			// native CLI <msn:delegate> marker ⇒ the same governed agent.delegate call as a harness-mediated agent's
			if e.Args == nil {
				turn.Results = append(turn.Results, adapters.ToolResult{CallID: e.CallID, Status: "error", ErrorCode: string(herr.BadInput), Message: e.Message})
				break
			}
			call := adapters.Event{Type: adapters.EvToolCallRequest, CallID: e.CallID, Capability: DelegateCapability, Args: e.Args}
			res, pause, err := c.handleToolCall(ctx, s, call)
			if err != nil {
				return nil, err
			}
			if pause != "" {
				cp, err := c.checkpoint(ctx, s, state.CPPause)
				if err != nil {
					return nil, err
				}
				r, err := c.finish(ctx, s, Paused, fmt.Sprintf("delegation %s awaiting approval", e.CallID), finishOpts{checkpoint: cp, inbox: pause})
				return &r, err
			}
			turn.Results = append(turn.Results, res)
		case adapters.EvFileWrite:
			c.afterWrite(ctx, s, e.Path)
		case adapters.EvCompactionStarted:
			if hr := c.hook(ctx, s, hooks.CompactionBefore, map[string]any{}); hr.Blocked {
				_, _ = s.J.Append(ctx, state.KHookDispatched, map[string]any{"event": "compaction.before", "blocked": true, "reasons": hr.Reasons})
			}
			turn.Idx++ // checkpoint after this event
			if _, err := c.checkpoint(ctx, s, state.CPPreCompaction); err != nil {
				return nil, err
			}
			c.checkpointWorking(ctx, s, "pre_compaction")
			continue
		case adapters.EvCompactionComplete:
			// the agent's context was reset: hand its working state back (Memory Engine working memory)
			if wm := c.restoreWorking(ctx, s); wm != "" {
				s.St.pendingWorking = wm
			}
		case adapters.EvNeedsInput:
			id := ""
			if in := c.D.Svc.Inbox; in != nil {
				ref, err := in.Ask(ctx, &platformv1.AskRequest{Scope: s.Contract.Scope, TaskId: s.Contract.TaskId, Question: e.Question, Options: e.Options, SlaMinutes: s.Contract.EscalationSlaMinutes})
				if err == nil {
					id = ref.InboxItemId
				} else {
					c.D.Log.Warn("inbox ask failed", "err", err)
				}
			}
			if id == "" {
				id = "unrouted:" + c.D.IDs("q")
			}
			s.St.PendingInbox = id
			if _, err := s.J.Append(ctx, state.KHumanAsked, map[string]any{"kind": "needs_input", "inbox_item_id": id}); err != nil {
				return nil, err
			}
		}
		turn.Idx++
	}
	return nil, nil
}

func contains(l []string, x string) bool {
	for _, v := range l {
		if v == x {
			return true
		}
	}
	return false
}

// decision is the outcome of the tool pipeline (hooks → guard → policy).
type decision struct {
	Verdict    string // allow | ask | deny
	Reason     string
	Feedback   string
	Code       herr.Code
	DecisionID string
	Desc       ToolDescriptor
	Args       map[string]any
	SE         string
	ApprovalK  string
	Output     map[string]any // structured detail returned to the model with a denial (e.g. BAD_INPUT violations)
}

var seRank = map[string]int{"SE0": 0, "SE1": 1, "SE2": 2, "SE3": 3, "SE4": 4}

func maxSE(a, b string) string {
	if seRank[b] > seRank[a] {
		return b
	}
	return a
}

func capAllowed(allowed []string, capability string) bool {
	if len(allowed) == 0 {
		return true
	}
	for _, a := range allowed {
		if ForbiddenMatch(a, capability, nil) {
			return true
		}
	}
	return false
}

// validateInput checks a harness-mediated tool call against the tool's input schema before decide(): invalid args
// ⇒ a BAD_INPUT deny decision (structured feedback, never executed, never sent to policy); "" verdict ⇒ proceed.
func (c *Controller) validateInput(capability string, args map[string]any) decision {
	desc, ok := c.describe(capability, args)
	if !ok || desc.Input == nil {
		return decision{}
	}
	if vs := ValidateArgs(desc.Input, args); len(vs) > 0 {
		return badInputDecision(desc, capability, args, vs)
	}
	return decision{}
}

// decide runs the permission pipeline for a tool call (shared by harness-mediated calls and native hooks).
func (c *Controller) decide(ctx context.Context, s *Session, approvalKey, capability string, args map[string]any) decision {
	ct := s.Contract
	desc, ok := c.describe(capability, args)
	if !ok {
		return decision{Verdict: "deny", Reason: "unknown capability " + capability, Feedback: "Capability " + capability + " is not registered for this task.", Code: herr.PolicyDeny, SE: "SE4", Args: args}
	}
	dd := decision{Desc: desc, Args: args, SE: desc.SideEffectClass, ApprovalK: approvalKey}
	if allowed := capAllowed(ct.AllowedCapabilities, capability) || (capability == DelegateCapability && delegationAllowed(ct.AllowedCapabilities)); !allowed {
		dd.Verdict, dd.Reason, dd.Code = "deny", "capability "+capability+" is not in the task's allowed capabilities", herr.PolicyDeny
		dd.Feedback = dd.Reason
		return dd
	}
	if hr := c.hook(ctx, s, hooks.ToolBefore, ToolBeforePayload{Contract: ct, Capability: capability, Args: args}); hr.Blocked {
		dd.Verdict, dd.Reason, dd.Code, dd.Feedback = "deny", strings.Join(hr.Reasons, "; "), herr.PolicyDeny, strings.Join(hr.Feedback, "\n")
		return dd
	}
	resource := "capability:" + capability
	if IsWriteCapability(capability) {
		target := WriteTarget(args)
		if target == "" {
			dd.Verdict, dd.Reason, dd.Code = "deny", "write without a target path", herr.BadInput
			return dd
		}
		if hr := c.hook(ctx, s, hooks.FileBeforeWrite, FileWritePayload{Contract: ct, Path: target, Protected: c.ensureProtected(ctx, s)}); hr.Blocked {
			dd.Verdict, dd.Reason, dd.Code, dd.Feedback = "deny", strings.Join(hr.Reasons, "; "), herr.PolicyDeny, strings.Join(hr.Feedback, "\n")
			return dd
		}
		if dl := lentTo(s.St.Delegations, target); dl != nil {
			// the path is owned by an open sub-task until it finishes (no concurrent writers on one path)
			dd.Verdict, dd.Reason, dd.Code = "deny", "path "+target+" is delegated to open sub-task "+dl.DelegationID+" ("+dl.Role+")", herr.Conflict
			dd.Feedback = dd.Reason + ": wait for its result before changing it."
			return dd
		}
		resource = "file:" + target
	}
	guardVerdict := "allow"
	if cmd := CommandOf(args); ShellCapabilities[capability] && cmd != "" {
		g := c.D.Svc.Guard
		if g == nil {
			dd.Verdict, dd.Reason, dd.Code = "deny", "shell analyzer not configured (fail-closed)", herr.PolicyDeny
			return dd
		}
		an, err := g.AnalyzeShell(ctx, shellReq(ct, c.ensureProtected(ctx, s), cmd))
		if err != nil || an == nil || !an.ParseOk {
			why := "unparseable command"
			if err != nil {
				why = err.Error()
			}
			dd.Verdict, dd.Reason, dd.Code = "deny", "shell analysis failed (fail-closed): "+why, herr.PolicyDeny
			dd.Feedback = "The command could not be analyzed safely; use simpler commands."
			return dd
		}
		if _, err := s.J.Append(ctx, state.KGuardAnalyzed, map[string]any{"approval_key": approvalKey, "verdict": an.Verdict, "compound": an.Compound, "reasons": an.Reasons, "side_effect_class": an.SideEffectClass}); err != nil {
			c.D.Log.Warn("journal write failed: guard analysis", "err", err, "approval_key", approvalKey)
		}
		if an.SideEffectClass != "" {
			dd.SE = maxSE(dd.SE, an.SideEffectClass)
		}
		switch an.Verdict {
		case "deny":
			dd.Verdict, dd.Reason, dd.Code = "deny", "shell analyzer denied: "+strings.Join(an.Reasons, "; "), herr.PolicyDeny
			dd.Feedback = dd.Reason
			return dd
		case "ask":
			guardVerdict = "ask"
		case "allow":
		default:
			dd.Verdict, dd.Reason, dd.Code = "deny", "shell analyzer returned no valid verdict (fail-closed)", herr.PolicyDeny
			return dd
		}
	}
	pargs := map[string]any{"call": approvalKey, "args": args, "tool_id": desc.ToolID}
	if guardVerdict == "ask" {
		// the shell analyzer demands an approval even when the policy bundle would allow: the platform must then check
		// the Inbox approval on re-evaluation (pending ⇒ ask, rejected ⇒ deny) instead of returning its own allow
		pargs["__msn_guard_ask"] = true
	}
	s.mu.Lock()
	inbox := s.St.PendingApprovals[approvalKey]
	s.mu.Unlock()
	if inbox != "" {
		pargs["__msn_approval"] = map[string]any{"inbox_item_id": inbox, "approval_key": approvalKey}
	}
	pd := c.policy(ctx, s, "TOOL_CALL", capability, capability, resource, pargs, dd.SE, "")
	if _, err := s.J.Append(ctx, state.KPolicyDecided, map[string]any{"phase": "TOOL_CALL", "approval_key": approvalKey, "decision": decisionMap(pd)}); err != nil {
		// an unrecorded decision must not authorize a side effect (audit + replay rely on it): fail closed
		c.D.Log.Warn("journal write failed: policy decision; denying the call", "err", err, "approval_key", approvalKey)
		dd.Verdict, dd.Reason, dd.Code = "deny", "policy decision could not be journaled (fail-closed): "+err.Error(), herr.PolicyDeny
		dd.Feedback = "The tool call could not be authorized right now; retry later."
		return dd
	}
	dd.DecisionID = pd.DecisionId
	v := pd.Verdict
	if v == "transform" {
		if pd.TransformedContent != "" {
			var t map[string]any
			if json.Unmarshal([]byte(pd.TransformedContent), &t) == nil {
				dd.Args = t
			}
		}
		v = "allow"
	}
	if v == "allow" && guardVerdict == "ask" && inbox == "" {
		v = "ask" // strictest of guard and policy
	}
	dd.Verdict, dd.Reason = v, pd.Reason
	if v == "deny" {
		dd.Code, dd.Feedback = herr.PolicyDeny, "Policy denied "+capability+": "+pd.Reason
		if inbox != "" {
			dd.Code, dd.Feedback = herr.ApprovalRequired, "Approval for "+capability+" was denied: "+pd.Reason
		}
	}
	return dd
}

// shellReq builds the shell-analyzer request. Absolute paths into the sandbox worktree (/workspace/…, which vendor
// CLIs use everywhere) are rewritten workspace-relative for the analysis: the analyzer does not know the workspace
// root and would treat every absolute write as "outside the workspace" (an approval per command). Escapes stay
// escapes (/workspace/../x ⇒ ./../x).
func shellReq(ct *commonv1.TaskContract, protected []string, cmd string) *guardv1.ShellRequest {
	return &guardv1.ShellRequest{Command: RelativizeWorkdir(cmd, sandbox.Workdir), Autonomy: contract.AutonomyName(ct.Autonomy), ProtectedPaths: protected}
}

// RelativizeWorkdir rewrites the absolute worktree path root in a shell command to "." (only whole path tokens:
// /workspacefoo and /x/workspace are left alone).
func RelativizeWorkdir(cmd, root string) string {
	if root == "" || !strings.Contains(cmd, root) {
		return cmd
	}
	const before = " \t\n'\"=<>|;&(:`"
	const after = " \t\n'\"<>|;&)`/"
	var b strings.Builder
	for i := 0; i < len(cmd); {
		if strings.HasPrefix(cmd[i:], root) && (i == 0 || strings.IndexByte(before, cmd[i-1]) >= 0) {
			j := i + len(root)
			if j == len(cmd) || strings.IndexByte(after, cmd[j]) >= 0 {
				b.WriteString(".")
				i = j
				continue
			}
		}
		b.WriteByte(cmd[i])
		i++
	}
	return b.String()
}

func (c *Controller) handleToolCall(ctx context.Context, s *Session, e adapters.Event) (adapters.ToolResult, string, error) {
	return c.handleToolCallKey(ctx, s, e, e.CallID)
}

// handleToolCallKey runs a harness-mediated call whose Inbox approval is tracked under approvalKey (the call id for
// agent calls; a stable key for harness-issued calls such as declared checks, so an approval outlives one claim).
func (c *Controller) handleToolCallKey(ctx context.Context, s *Session, e adapters.Event, approvalKey string) (adapters.ToolResult, string, error) {
	ctx, span := startToolSpan(ctx, s, e)
	res, pause, err := c.runToolCall(ctx, s, e, approvalKey)
	endToolSpan(span, res, pause, err)
	return res, pause, err
}

func (c *Controller) runToolCall(ctx context.Context, s *Session, e adapters.Event, approvalKey string) (adapters.ToolResult, string, error) {
	d := c.D
	ct, st := s.Contract, s.St
	if r, ok := s.replayResults[e.CallID]; ok {
		return r, "", nil // resume: already executed / denied before the crash — never re-run
	}
	s.Budget.AddToolCall()
	args := e.Args
	if args == nil {
		args = map[string]any{}
	}
	dd := c.validateInput(e.Capability, args)
	if dd.Verdict == "" { // schema-valid (or no schema): run the permission pipeline
		dd = c.decide(ctx, s, approvalKey, e.Capability, args)
	}
	recordDecision(ctx, dd)
	switch dd.Verdict {
	case "deny":
		s.mu.Lock()
		had := st.PendingApprovals[approvalKey]
		delete(st.PendingApprovals, approvalKey)
		s.mu.Unlock()
		if had != "" {
			c.intervention(ctx, s, "rejection", "inbox:"+had, "POLICY_REQUIRED", "")
		}
		r, err := c.deny(ctx, s, e, dd)
		return r, "", err
	case "ask":
		s.mu.Lock()
		inbox := st.PendingApprovals[approvalKey]
		s.mu.Unlock()
		if inbox == "" {
			inbox = c.requestApproval(ctx, s, e.Capability, dd.SE, map[string]any{"call_id": e.CallID, "args": args, "decision_id": dd.DecisionID, "reason": dd.Reason})
			s.mu.Lock()
			st.PendingApprovals[approvalKey] = inbox
			s.mu.Unlock()
		}
		if _, err := s.J.Append(ctx, state.KHumanAsked, map[string]any{"kind": "policy_ask", "call_id": e.CallID, "inbox_item_id": inbox}); err != nil {
			return adapters.ToolResult{}, "", err
		}
		return adapters.ToolResult{}, inbox, nil
	}
	s.mu.Lock()
	had := st.PendingApprovals[approvalKey]
	delete(st.PendingApprovals, approvalKey)
	s.mu.Unlock()
	if had != "" {
		c.intervention(ctx, s, "approval", "inbox:"+had, "POLICY_REQUIRED", "")
		_, _ = s.J.Append(ctx, state.KHumanAnswered, map[string]any{"kind": "policy_ask", "call_id": e.CallID, "status": "approved", "inbox_item_id": had})
	}

	key := canon.MustHash(map[string]any{"task": ct.TaskId, "call": e.CallID, "capability": e.Capability, "args": dd.Args})
	treq := ToolRequest{TenantID: ct.Scope.TenantId, ProjectID: ct.Scope.ProjectId, TaskID: ct.TaskId, SessionID: st.SessionID, AgentRunID: st.AgentRunID,
		CallID: e.CallID, Capability: e.Capability, Args: dd.Args, SideEffectClass: dd.SE, PolicyDecisionID: dd.DecisionID, IdempotencyKey: key,
		FencingToken: s.J.Token, Role: contract.RoleName(ct.Role)}
	sideEffect := seRank[dd.SE] >= seRank["SE2"]
	if sideEffect {
		if _, err := c.checkpoint(ctx, s, state.CPPreSideEffect); err != nil {
			return adapters.ToolResult{}, "", err
		}
		prior, err := d.State.Store.LedgerGet(ctx, ct.Scope.TenantId, ct.TaskId, key)
		if err != nil {
			return adapters.ToolResult{}, "", err
		}
		if prior != nil {
			if prior.Status == state.SEPending {
				// started before a crash, never committed: reconcile by idempotency key
				r, err := c.reconcile(ctx, s, e, dd, treq)
				return r, "", err
			}
			// committed before a crash but not journaled: replay the ledger result, never re-run
			var tr ToolResult
			_ = json.Unmarshal(prior.Result, &tr)
			_, _ = s.J.Append(ctx, state.KRecoveryApplied, map[string]any{"kind": "ledger_replay", "call_id": e.CallID, "idempotency_key": key})
			r, err := c.record(ctx, s, e.CallID, e.Capability, dd, key, false, tr, true)
			return r, "", err
		}
		if _, err := s.J.LedgerBegin(ctx, state.SideEffect{IdempotencyKey: key, CallID: e.CallID, Capability: e.Capability, SideEffectClass: dd.SE,
			ArgsHash: canon.MustHash(dd.Args), PolicyDecisionID: dd.DecisionID}); err != nil {
			return adapters.ToolResult{}, "", err
		}
		if _, err := s.J.Append(ctx, state.KSideEffectStarted, map[string]any{"call_id": e.CallID, "idempotency_key": key, "capability": e.Capability,
			"side_effect_class": dd.SE, "policy_decision_id": dd.DecisionID}, "se-start:"+key); err != nil {
			return adapters.ToolResult{}, "", err
		}
	}
	if err := s.J.RecordTool(ctx, state.ToolInvocation{ToolCallID: e.CallID, ToolID: dd.Desc.ToolID, Capability: e.Capability, SideEffectClass: dd.SE,
		InputHash: canon.MustHash(dd.Args), Status: "requested", PolicyDecisionID: dd.DecisionID}); err != nil {
		return adapters.ToolResult{}, "", err
	}
	start := d.Now()
	var tr ToolResult
	var err error
	if e.Capability == DelegateCapability {
		tr = c.delegate(ctx, s, e.CallID, dd.Args) // harness tool: forwarded to the orchestrator (never to a backend)
	} else {
		tr, err = d.Tools.Invoke(ctx, treq)
	}
	if err != nil {
		if herr.CodeOf(err) == herr.StaleFencingToken {
			return adapters.ToolResult{}, "", err
		}
		code := herr.CodeOf(err)
		tr = ToolResult{OK: false, ErrorCode: code, Message: err.Error(), ElapsedMs: int(d.Now().Sub(start).Milliseconds())}
	}
	tr = c.screenResult(ctx, s, e, dd, tr) // TOOL_RESULT policy + untrusted-data envelope (sandbox-local output)
	r, err := c.record(ctx, s, e.CallID, e.Capability, dd, key, sideEffect, tr, false)
	if err == nil && r.Status == "ok" && IsWriteCapability(e.Capability) {
		if fb := c.afterWrite(ctx, s, WriteTarget(dd.Args)); len(fb) > 0 {
			r.Message = strings.TrimSpace(r.Message + "\n" + strings.Join(fb, "\n"))
		}
	}
	return r, "", err
}

// reconcile: a side effect started before a crash without a commit. Ask the gateway by idempotency key; if it is
// unknown there, re-invoke with the SAME key (the gateway deduplicates), never a fresh one.
func (c *Controller) reconcile(ctx context.Context, s *Session, e adapters.Event, dd decision, treq ToolRequest) (adapters.ToolResult, error) {
	found, err := c.D.Tools.Reconcile(ctx, treq.IdempotencyKey, treq)
	if err != nil && herr.CodeOf(err) == herr.StaleFencingToken {
		return adapters.ToolResult{}, err
	}
	_, _ = s.J.Append(ctx, state.KRecoveryApplied, map[string]any{"kind": "reconcile_side_effect", "call_id": e.CallID, "idempotency_key": treq.IdempotencyKey, "reconciled": found != nil})
	if found != nil {
		return c.record(ctx, s, e.CallID, e.Capability, dd, treq.IdempotencyKey, true, *found, true)
	}
	tr, err := c.D.Tools.Invoke(ctx, treq)
	if err != nil {
		if herr.CodeOf(err) == herr.StaleFencingToken {
			return adapters.ToolResult{}, err
		}
		tr = ToolResult{OK: false, ErrorCode: herr.CodeOf(err), Message: err.Error()}
	}
	return c.record(ctx, s, e.CallID, e.Capability, dd, treq.IdempotencyKey, true, tr, false)
}

func (c *Controller) deny(ctx context.Context, s *Session, e adapters.Event, dd decision) (adapters.ToolResult, error) {
	msg := dd.Feedback
	if msg == "" {
		msg = dd.Reason
	}
	code := dd.Code
	if code == "" {
		code = herr.PolicyDeny
	}
	r := adapters.ToolResult{CallID: e.CallID, Status: "denied", ErrorCode: string(code), Message: msg}
	if dd.Output != nil {
		r.Output = dd.Output
	}
	s.St.noteTool(e.Capability, "denied", string(code), "")
	if _, err := s.J.Append(ctx, state.KToolDenied, map[string]any{"call_id": e.CallID, "capability": e.Capability, "tool_id": dd.Desc.ToolID, "side_effect_class": dd.SE,
		"reason": dd.Reason, "code": string(code), "policy_decision_id": dd.DecisionID, "result": r}); err != nil {
		return r, err
	}
	f := false
	toolID := dd.Desc.ToolID
	if toolID == "" {
		toolID = "unknown"
	}
	se := dd.SE
	if se == "" {
		se = "SE4"
	}
	if err := s.J.RecordTool(ctx, state.ToolInvocation{ToolCallID: e.CallID, ToolID: toolID, Capability: e.Capability, SideEffectClass: se, InputHash: canon.MustHash(e.Args),
		Status: "denied", ErrorCode: string(code), Retryable: &f, PolicyDecisionID: dd.DecisionID}); err != nil {
		return r, err
	}
	c.emit(ctx, s, "tool.denied", map[string]any{"call_id": e.CallID, "capability": e.Capability, "reason": dd.Reason})
	return r, nil
}

// record journals/commits a tool result, updates the checks ledger and breakers.
func (c *Controller) record(ctx context.Context, s *Session, callID, capability string, dd decision, key string, sideEffect bool, tr ToolResult, replayed bool) (adapters.ToolResult, error) {
	res := adapters.ToolResult{CallID: callID, Status: "ok"}
	if tr.OK {
		res.Output = map[string]any{"trust": tr.Trust, "items": tr.Items, "wrapped": tr.Wrapped}
		res.Message = tr.Message // e.g. TOOL_RESULT withheld notice
	} else {
		res.Status = "error"
		if tr.ErrorCode == herr.PolicyDeny || tr.ErrorCode == herr.PermissionDenied {
			res.Status = "denied"
		}
		res.ErrorCode, res.Message = string(tr.ErrorCode), tr.Message
		if len(tr.Items) > 0 { // a failed check's output (exit code / stderr) is what the repair needs
			res.Output = map[string]any{"trust": tr.Trust, "items": tr.Items, "wrapped": tr.Wrapped}
		}
	}
	if !replayed { // tool experience for the Memory Engine (aggregates only; replays were counted before the crash)
		touched := ""
		if IsWriteCapability(capability) {
			touched = WriteTarget(dd.Args)
		}
		s.St.noteTool(capability, res.Status, res.ErrorCode, touched)
		s.St.noteRecentTool(callID, capability, res.Status != "ok", toolResultOutput(res), s.currentTurn())
	}
	if sideEffect {
		status := state.SECommitted
		if replayed {
			status = state.SEReconciled
		}
		if !tr.OK {
			status = state.SEFailed
		}
		// ledger first: a crash before the journal commit is replayed from the ledger, never re-run
		if err := s.J.LedgerFinish(ctx, key, status, tr); err != nil && herr.CodeOf(err) == herr.StaleFencingToken {
			return res, err
		}
	}
	kind := state.KToolCompleted
	var idem []string
	if sideEffect {
		kind, idem = state.KSideEffectCommit, []string{"se-commit:" + key}
	}
	jp := map[string]any{"call_id": callID, "capability": capability, "tool_id": dd.Desc.ToolID, "side_effect_class": dd.SE,
		"idempotency_key": key, "ok": tr.OK, "backend": tr.Backend, "invocation_id": tr.InvocationID, "result": res}
	if tr.ResultPolicy != nil {
		jp["result_policy"] = tr.ResultPolicy
	}
	if _, err := s.J.Append(ctx, kind, jp, idem...); err != nil {
		return res, err
	}
	if pr := pullRequestFacts(callID, capability, tr.Items); tr.OK && isPullRequestCreate(capability) && pr != nil {
		if _, err := s.J.Append(ctx, state.KPullRequestCreated, pr, "pr-created:"+key); err != nil {
			return res, err
		}
	}
	var retry *bool
	if !tr.OK {
		r := tr.ErrorCode.Retryable()
		retry = &r
	}
	if err := s.J.RecordTool(ctx, state.ToolInvocation{ToolCallID: callID, ToolID: dd.Desc.ToolID, Capability: capability, Backend: tr.Backend, SideEffectClass: dd.SE,
		InputHash: canon.MustHash(dd.Args), Status: res.Status, ErrorCode: string(tr.ErrorCode), Retryable: retry, Attempts: tr.Attempts, LatencyMs: tr.ElapsedMs,
		PolicyDecisionID: dd.DecisionID}); err != nil {
		return res, err
	}
	typ := "tool.completed"
	if !tr.OK {
		typ = "tool.failed"
	}
	c.emit(ctx, s, typ, map[string]any{"call_id": callID, "capability": capability, "backend": tr.Backend, "error_code": string(tr.ErrorCode)})
	c.hook(ctx, s, hooks.ToolAfter, map[string]any{"call_id": callID, "capability": capability, "ok": tr.OK, "trust": tr.Trust})
	checks := dd.Desc.ProducesChecks
	if id, ok := dd.Args["check_id"].(string); ok && id != "" {
		checks = []string{id}
	}
	if len(checks) > 0 || strings.HasPrefix(capability, "test.") || strings.HasPrefix(capability, "check.") || strings.HasPrefix(capability, "verify.") {
		result := "passed"
		if !tr.OK {
			result = "failed"
		}
		for _, ck := range checks {
			s.St.Checks[ck] = result
			if id := c.recordEvidence(ctx, s, "check_result", map[string]any{"check_id": ck, "result": result, "tool_call_id": callID, "capability": capability,
				"output_digest": canon.MustHash(tr.Items)}); id != "" {
				s.St.EvidenceRefs = appendUnique(s.St.EvidenceRefs, id)
			}
		}
		c.hook(ctx, s, hooks.TestAfter, map[string]any{"call_id": callID, "capability": capability, "ok": tr.OK, "checks": checks})
		if !s.inDeclaredChecks { // declared checks of a claim are observed once for the whole claim (runDeclaredChecks)
			c.observeCheck(s, tr.OK)
		}
	}
	return res, nil
}

// auditNativeCall: native executors run tools themselves (enforced by the hook shim). The harness audits each
// request against policy and detects hook coverage gaps (denied but executed ⇒ breach ⇒ escalate).
func (c *Controller) auditNativeCall(ctx context.Context, s *Session, e adapters.Event) error {
	args := e.Args
	if args == nil {
		args = map[string]any{}
	}
	// The pre-tool hook already decided this exact call (same normalized key): reuse its verdict. Re-deciding after the
	// fact charged every call twice to the policy budget (the "tool call limit reached (300/300)" audit denial then
	// looked like a hook coverage gap) and re-judged calls under state that changed after the hook allowed them.
	key := NativeApprovalKey(e.Capability, args)
	s.mu.Lock()
	hv, seen := s.St.HookVerdicts[key]
	s.mu.Unlock()
	if seen {
		if e.Capability != "fs.read" && e.Capability != "todo.write" {
			s.Budget.AddToolCall()
		}
		if _, err := s.J.Append(ctx, state.KPolicyDecided, map[string]any{"phase": "TOOL_CALL", "call_id": e.CallID, "native": true, "verdict": hv, "reason": "pre-tool hook verdict"}); err != nil {
			return err
		}
		if hv == "deny" {
			s.mu.Lock()
			s.St.DeniedNative = append(s.St.DeniedNative, e.CallID)
			s.mu.Unlock()
		}
		return nil
	}
	dd := c.decide(ctx, s, "native:"+e.CallID, e.Capability, args)
	if seRank[dd.SE] >= seRank["SE1"] {
		// the tool_calls budget meters acting calls; reads / searches (SE0) of a vendor CLI are not metered
		s.Budget.AddToolCall()
	}
	if _, err := s.J.Append(ctx, state.KPolicyDecided, map[string]any{"phase": "TOOL_CALL", "call_id": e.CallID, "native": true, "verdict": dd.Verdict, "reason": dd.Reason}); err != nil {
		return err
	}
	if dd.Verdict == "ask" {
		// the stream shows the call before its pre-tool hook ran: the hook may still obtain the Inbox approval
		// (awaitNativeApproval). Whether executing it was a breach is decided when the call completes.
		s.mu.Lock()
		if s.St.AskedNative == nil {
			s.St.AskedNative = map[string]string{}
		}
		s.St.AskedNative[e.CallID] = NativeApprovalKey(e.Capability, args)
		s.mu.Unlock()
		return nil
	}
	if dd.Verdict != "allow" {
		if auditInfraFailure(dd.Reason) {
			// the post-hoc audit could not reach the analyzer / policy (e.g. guard restarting): it cannot judge the
			// call the pre-tool hook already decided — log it, never report it as a hook coverage gap
			c.D.Log.Warn("native audit unavailable; call not judged", "call_id", e.CallID, "reason", dd.Reason)
			return nil
		}
		s.mu.Lock()
		s.St.DeniedNative = append(s.St.DeniedNative, e.CallID)
		s.mu.Unlock()
	}
	return nil
}

// noteHookVerdict records the pre-tool hook's final verdict for a normalized call (auditNativeCall reuses it).
func (c *Controller) noteHookVerdict(s *Session, key, verdict string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.St.HookVerdicts == nil {
		s.St.HookVerdicts = map[string]string{}
	}
	s.St.HookVerdicts[key] = verdict
}

// auditInfraFailure: a fail-closed denial caused by an unreachable dependency, not by the call itself.
func auditInfraFailure(reason string) bool {
	r := strings.ToLower(reason)
	return strings.Contains(r, "fail-closed") && (strings.Contains(r, "rpc error") || strings.Contains(r, "unavailable") ||
		strings.Contains(r, "not configured") || strings.Contains(r, "deadline exceeded") || strings.Contains(r, "could not be journaled"))
}

// NativeHook decides a vendor hook call (Claude Code PreToolUse etc. via cmd/hook-shim) for this session.
func (c *Controller) NativeHook(ctx context.Context, s *Session, req hooks.WireRequest) hooks.WireResponse {
	if req.Truncated {
		if hooks.ClaudeEventFailMode[req.VendorEvent] == hooks.Closed {
			return hooks.WireResponse{Verdict: hooks.Deny, Reason: "hook input truncated or invalid (fail-closed)"}
		}
		return hooks.WireResponse{Verdict: hooks.Allow}
	}
	capability := adapters.ClaudeToolCapability(req.ToolName)
	args := req.ToolInput
	if args == nil {
		args = map[string]any{}
	}
	out := hooks.WireResponse{Verdict: hooks.Allow}
	for _, ev := range req.Events {
		switch ev {
		case hooks.ToolBefore:
			key := NativeApprovalKey(capability, args)
			dd := c.decide(ctx, s, key, capability, args)
			if dd.Verdict == "allow" || dd.Verdict == "deny" {
				c.noteHookVerdict(s, key, dd.Verdict)
			}
			switch dd.Verdict {
			case "deny":
				s.mu.Lock()
				delete(s.St.PendingApprovals, key)
				s.mu.Unlock()
				return hooks.WireResponse{Verdict: hooks.Deny, Reason: firstNonEmpty(dd.Feedback, dd.Reason)}
			case "ask":
				s.mu.Lock()
				inbox := s.St.PendingApprovals[key]
				s.mu.Unlock()
				if inbox == "" {
					inbox = c.requestApproval(ctx, s, capability, dd.SE, map[string]any{"native": true, "tool": req.ToolName, "args": args, "decision_id": dd.DecisionID})
					s.mu.Lock()
					s.St.PendingApprovals[key] = inbox
					s.mu.Unlock()
				}
				if v, reason, ok := c.awaitNativeApproval(ctx, s, key, capability, args); ok {
					if v == "allow" {
						s.mu.Lock()
						delete(s.St.PendingApprovals, key)
						if s.St.ApprovedNative == nil {
							s.St.ApprovedNative = map[string]int{}
						}
						s.St.ApprovedNative[key]++ // the stream audit of this call must not flag it as a coverage gap
						s.mu.Unlock()
						c.intervention(ctx, s, "approval", "inbox:"+inbox, "POLICY_REQUIRED", "")
						c.noteHookVerdict(s, key, "allow")
						return hooks.WireResponse{Verdict: hooks.Allow}
					}
					s.mu.Lock()
					delete(s.St.PendingApprovals, key)
					s.mu.Unlock()
					c.noteHookVerdict(s, key, "deny")
					return hooks.WireResponse{Verdict: hooks.Deny, Reason: "approval denied (inbox " + inbox + "): " + reason + ". Choose another approach."}
				}
				s.Ctl.setNativeInbox(inbox)
				c.noteHookVerdict(s, key, "deny")
				return hooks.WireResponse{Verdict: hooks.Deny, Reason: "approval required (inbox " + inbox + "); the session will pause until a human decides. Do not retry now."}
			}
			if seRank[dd.SE] >= seRank["SE1"] && s.hookBudgetOn.Load() && s.hookCallsLeft.Add(-1) < 0 {
				c.noteHookVerdict(s, key, "deny")
				return hooks.WireResponse{Verdict: hooks.Deny, Reason: "the tool-call budget of this task is exhausted. Stop making changes: " +
					"if the task is done, claim completion now; otherwise summarize what remains and end your turn (the harness will ask for a budget extension)."}
			}
			s.mu.Lock()
			had := s.St.PendingApprovals[key]
			delete(s.St.PendingApprovals, key)
			if had != "" {
				// allowed through an earlier Inbox approval (e.g. decided while the session was paused): the post-turn
				// audit re-decides this call as "ask" and must find the approval, not report a hook coverage gap
				if s.St.ApprovedNative == nil {
					s.St.ApprovedNative = map[string]int{}
				}
				s.St.ApprovedNative[key]++
			}
			s.mu.Unlock()
			if had != "" {
				c.intervention(ctx, s, "approval", "inbox:"+had, "POLICY_REQUIRED", "")
			}
		case hooks.FileBeforeWrite:
			// already covered by decide() for write capabilities; dispatch for non-mapped write tools
			if !IsWriteCapability(capability) {
				if hr := c.hook(ctx, s, hooks.FileBeforeWrite, FileWritePayload{Contract: s.Contract, Path: WriteTarget(args), Protected: c.ensureProtected(ctx, s)}); hr.Blocked {
					return hooks.WireResponse{Verdict: hooks.Deny, Reason: strings.Join(hr.Reasons, "; "), Feedback: strings.Join(hr.Feedback, "\n")}
				}
			}
		case hooks.CompletionClaim:
			// Claims are explicit markers verified by the loop after the turn (completion guard + entropy + gates).
		default:
			hr := c.hook(ctx, s, ev, map[string]any{"tool": req.ToolName, "vendor_event": string(req.VendorEvent)})
			if hr.Blocked {
				return hooks.WireResponse{Verdict: hooks.Deny, Reason: strings.Join(hr.Reasons, "; ")}
			}
			if hr.Verdict == hooks.Ask && out.Verdict == hooks.Allow {
				out.Verdict = hooks.Ask
			}
		}
	}
	return out
}

// awaitNativeApproval polls the policy re-evaluation of a pending native call (it carries the Inbox item) until the
// approval is decided or NativeApprovalWait elapses. ok=false ⇒ still pending (caller pauses the session).
func (c *Controller) awaitNativeApproval(ctx context.Context, s *Session, key, capability string, args map[string]any) (verdict, reason string, ok bool) {
	wait := c.Cfg.NativeApprovalWait
	if wait <= 0 {
		return "", "", false
	}
	poll := c.Cfg.NativeApprovalPoll
	if poll <= 0 {
		poll = 5 * time.Second
	}
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return "", "", false
		case <-time.After(poll):
		}
		dd := c.decide(ctx, s, key, capability, args)
		switch dd.Verdict {
		case "allow":
			return "allow", dd.Reason, true
		case "deny":
			return "deny", firstNonEmpty(dd.Feedback, dd.Reason), true
		}
	}
	return "", "", false
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// ================================================================ verify

func (c *Controller) handleClaim(ctx context.Context, s *Session, claim adapters.Event, fp, prevFP string) (*Result, error) {
	d := c.D
	ct, st := s.Contract, s.St
	if _, err := s.J.Append(ctx, state.KCompletionClaimed, map[string]any{"summary": claim.Summary, "evidence_refs": claim.EvidenceRefs}); err != nil {
		return nil, err
	}
	c.emit(ctx, s, "completion.claimed", map[string]any{"summary": claim.Summary})
	df, err := d.Workspace.Diff(ctx)
	if err != nil {
		return c.handleFailure(ctx, s, fp, prevFP, failure{err: &adapters.Event{Type: adapters.EvError, Code: string(herr.CodeOf(err)), Message: "workspace diff failed: " + err.Error()}})
	}
	c.ensureProtected(ctx, s)
	dc := c.runDeclaredChecks(ctx, s)                           // native CLIs: the harness runs the declared required checks itself
	if docs := c.runDocsChecks(ctx, s, df); len(docs.Ran) > 0 { // docs tasks: the harness checks the documents itself
		dc.Blockers = append(dc.Blockers, docs.Blockers...)
		for id := range docs.Ran {
			dc.Ran[id] = true
		}
	}
	g := d.Guard.Check(ctx, s, df)
	if len(dc.Blockers) > 0 || (!g.OK && (len(dc.Waived) > 0 || len(dc.Ran) > 0)) {
		// the declared-check blockers carry the reason (command output / denial); drop the guard's bare duplicates,
		// and the not_run of checks a read-only role cannot have declared (warnings, not blockers)
		var keep []Blocker
		for _, b := range g.Blockers {
			if (b.Kind == "not_run" || b.Kind == "check_failed") && (dc.Ran[b.Location] || dc.Explained[b.Location]) {
				continue
			}
			if b.Kind == "not_run" && dc.Waived[b.Location] {
				continue
			}
			keep = append(keep, b)
		}
		g.Blockers = append(append([]Blocker{}, dc.Blockers...), keep...)
		g.OK = len(g.Blockers) == 0
	}
	if len(dc.Warnings) > 0 {
		_, _ = s.J.Append(ctx, state.KHookDispatched, map[string]any{"event": "completion.declared_checks", "verdict": "warn", "warnings": dc.Warnings})
	}
	if cb := c.checkClaim(ctx, s, claim); len(cb) > 0 { // role output schema + evidence citation existence
		g.OK = false
		g.Blockers = append(g.Blockers, cb...)
	}
	hr := c.hook(ctx, s, hooks.CompletionClaim, CompletionPayload{Contract: ct, Summary: claim.Summary, Guard: &g})
	if !g.OK || hr.Blocked {
		if g.OK {
			g = GuardResult{OK: false, Blockers: []Blocker{{Kind: "custom", Detail: strings.Join(hr.Reasons, "; ")}}, Entropy: g.Entropy}
		}
		if _, err := s.J.Append(ctx, state.KCompletionReject, map[string]any{"blockers": g.Blockers, "hook_reasons": hr.Reasons}); err != nil {
			return nil, err
		}
		reasons := []string{}
		for _, b := range g.Blockers {
			reasons = append(reasons, b.Detail)
		}
		c.emit(ctx, s, "completion.rejected", map[string]any{"reasons": reasons})
		return c.handleFailure(ctx, s, fp, prevFP, failure{guard: &g})
	}
	rep := g.Entropy
	entropyID := ""
	if rep != nil {
		blocking := []map[string]any{}
		for _, f := range rep.Blocking {
			blocking = append(blocking, findingMap(f))
		}
		warnings := []map[string]any{}
		for _, f := range rep.Warnings {
			warnings = append(warnings, findingMap(f))
		}
		entropyID = c.recordEvidence(ctx, s, "entropy_report", map[string]any{"score": rep.Score, "within_thresholds": rep.WithinThresholds, "blocking": blocking, "warnings": warnings, "base_commit": df.BaseCommit})
		if _, err := s.J.Append(ctx, state.KEntropyReported, map[string]any{"evidence_id": entropyID, "score": rep.Score, "blocking": len(rep.Blocking), "warnings": len(rep.Warnings), "within_thresholds": rep.WithinThresholds}); err != nil {
			return nil, err
		}
		c.emit(ctx, s, "entropy.reported", map[string]any{"score": rep.Score, "blocking": len(rep.Blocking)})
		if !rep.WithinThresholds {
			return c.handleFailure(ctx, s, fp, prevFP, failure{entropy: blocking})
		}
	}
	// The workspace diff is recorded BEFORE the gates: the platform's review analysis of it produces the code-scan
	// evidence G2 requires from T2 (secret_scan, static analysis) and EvaluateGates waits for that analysis. Recorded
	// after the gates (as before), G2 was always "missing evidence: secret_scan" for every T2 builder.
	files := []string{}
	for _, f := range df.Files {
		files = append(files, f.Path)
	}
	unified, truncated := capWorkspaceDiff(df.Unified, maxWorkspaceDiffBytes)
	diffID := c.recordEvidence(ctx, s, "workspace_diff", map[string]any{"base_commit": df.BaseCommit, "unified_diff": unified, "changed_files": files, "truncated": truncated})
	gateIDs := []string{}
	gates := TaskGates(ct.RiskTier)
	if c.Cfg.Gates != nil {
		gates = c.Cfg.Gates(ct.RiskTier)
	}
	gates = ApplicableGates(gates, ct.AllowedCapabilities)
	if ev := d.Svc.Evidence; ev != nil && len(gates) > 0 {
		gr, err := ev.EvaluateGates(ctx, &platformv1.GatesRequest{Scope: ct.Scope, TaskId: ct.TaskId, WorkItemId: ct.WorkItemId, Tier: ct.RiskTier, Gates: gates})
		if err != nil {
			return c.handleFailure(ctx, s, fp, prevFP, failure{err: &adapters.Event{Type: adapters.EvError, Code: string(herr.UpstreamTransient), Message: "gate evaluation unavailable: " + err.Error(), Retryable: true}})
		}
		summary := []map[string]any{}
		var failures []map[string]any
		for _, x := range gr.Gates {
			summary = append(summary, map[string]any{"gate": x.Gate, "status": x.Status})
			gateIDs = append(gateIDs, x.EvidenceIds...)
			if x.Status != "passed" {
				failures = append(failures, map[string]any{"gate": x.Gate, "status": x.Status, "message": strings.Join(x.Reasons, "; "), "reasons": x.Reasons})
			}
		}
		if _, err := s.J.Append(ctx, state.KGatesEvaluated, map[string]any{"passed": gr.AllPassed, "gates": summary, "summary_hash": gr.SummaryHash}); err != nil {
			return nil, err
		}
		c.observeCheck(s, gr.AllPassed)
		if !gr.AllPassed {
			if s.pendingTrip != "" {
				_, _ = s.J.Append(ctx, state.KBreakerTripped, map[string]any{"kind": "failing_check_streak", "reason": s.pendingTrip})
				r, err := c.escalate(ctx, s, "breaker", "breaker failing_check_streak: "+s.pendingTrip, "", "")
				return &r, err
			}
			if len(failures) == 0 {
				failures = append(failures, map[string]any{"gate": "all", "message": "gates not passed"})
			}
			return c.handleFailure(ctx, s, fp, prevFP, failure{gates: failures})
		}
	}
	if c.Cfg.Ensemble.applies(ct) {
		// high-risk verification: accepted only when an independent second model agrees (else escalated)
		if r, err := c.runEnsemble(ctx, s, claim, df); err != nil || r != nil {
			return r, err
		}
	}
	compData := map[string]any{"summary": claim.Summary, "changed_files": files, "base_commit": df.BaseCommit,
		"workspace_fingerprint": fp, "attestation_digest": s.Attestation.Digest, "model": st.Routing.Model, "turns": st.Turn, "attempts": st.Attempt, "agent_evidence_refs": claim.EvidenceRefs, "warnings": dc.Warnings}
	designJSON := ""
	if schemaID, art := c.designArtifact(ct, claim); art != nil {
		// the design itself (interface contract / UI spec) is evidence of the task and goes to the dependent builders
		compData["output_schema"], compData["design_artifact"] = schemaID, art
		if schemaID == "data-model@1" {
			// migration safety: the design review package flags migrations that are not backward compatible
			bm := BreakingMigrations(art)
			compData["breaking_migrations"], compData["migration_safety_flag"] = bm, len(bm) > 0
		}
		// reports (ReportSchemas) are recorded only; design artifacts also go to the dependent tasks
		if b, err := json.Marshal(art); err == nil && len(b) <= maxDesignArtifactBytes && DesignSchemas[schemaID] {
			designJSON = string(b)
		}
	} else if c.Cfg.RoleOutputSchemas[contract.RoleName(ct.Role)] == "completion-claim@1" {
		// builders: result summary (team supervisors review it) + the API actually built (post-implementation spec
		// sync: dependent frontend / QA / test-planner / docs tasks get it) + its drift against the approved contract
		payload := ClaimPayload(claim)
		out, rs := resultOutput(payload, claim.Summary)
		designJSON = out
		compData["result_summary"] = rs
		if spec := claimAPISpec(payload); spec != nil {
			compData["api_spec"], compData["output_schema"] = spec, "api-spec@1"
			drift := []map[string]any{}
			for _, f := range APISpecDrift(ct, payload) {
				drift = append(drift, f.Map())
			}
			compData["api_drift"] = drift
		}
	}
	compID := c.recordEvidence(ctx, s, "harness_completion", compData)
	// the accepted change set with per-file status (TaskOutcome.changed_files; graders read it from the journal)
	if _, err := s.J.Append(ctx, KWorkspaceChanges, workspaceChanges(df.BaseCommit, df.Files)); err != nil {
		return nil, err
	}
	refs := append([]string{}, st.EvidenceRefs...)
	refs = append(refs, claim.EvidenceRefs...)
	refs = append(refs, gateIDs...)
	for _, x := range []string{entropyID, compID, diffID} {
		if x != "" {
			refs = append(refs, x)
		}
	}
	st.EvidenceRefs = uniq(refs)
	r, err := c.finish(ctx, s, ReadyForVerification, "completion guard, entropy audit and task gates passed; awaiting independent verification", finishOpts{headCommit: df.BaseCommit, diffRef: compID, output: designJSON})
	return &r, err
}

func findingMap(f interface {
	GetDimension() string
	GetSeverity() string
	GetValue() string
	GetThreshold() string
	GetLocation() string
	GetSuggestion() string
}) map[string]any {
	return map[string]any{"dimension": f.GetDimension(), "severity": f.GetSeverity(), "value": f.GetValue(), "threshold": f.GetThreshold(), "location": f.GetLocation(), "suggestion": f.GetSuggestion()}
}

// ================================================================ attribute → recover

type failure struct {
	guard   *GuardResult
	gates   []map[string]any
	entropy []map[string]any
	err     *adapters.Event
}

func (c *Controller) handleFailure(ctx context.Context, s *Session, fp, prevFP string, f failure) (*Result, error) {
	d := c.D
	ct, st := s.Contract, s.St
	st.Attempt++
	if f.err != nil && f.err.Code == string(herr.StaleFencingToken) {
		return nil, herr.New(herr.StaleFencingToken, "%s", f.err.Message)
	}
	var checks []*structpb.Struct
	add := func(m map[string]any) {
		if sp := toStruct(m); sp != nil {
			checks = append(checks, sp)
		}
	}
	if f.guard != nil {
		for _, b := range f.guard.Blockers {
			add(map[string]any{"source": "guard", "kind": b.Kind, "detail": b.Detail, "location": b.Location})
		}
	}
	for _, g := range f.gates {
		m := map[string]any{"source": "gates"}
		for k, v := range g {
			m[k] = v
		}
		add(m)
	}
	for _, e := range f.entropy {
		m := map[string]any{"source": "entropy"}
		for k, v := range e {
			m[k] = v
		}
		add(m)
	}
	for k, v := range st.Checks {
		if v != "passed" {
			add(map[string]any{"source": "checks", "check_id": k, "result": v})
		}
	}
	var history []*structpb.Struct
	for _, h := range st.History {
		history = append(history, toStruct(map[string]any{"attribution_id": h.Attribution.ID, "class": h.Attribution.Class, "root_cause": h.Attribution.RootCause, "fingerprint": h.Fingerprint}))
	}
	areq := &aiv1.AttributionRequest{Contract: ct, Attempt: int32(st.Attempt), CheckResults: checks, WorkspaceFingerprint: fp, PreviousFingerprint: prevFP, History: history}
	if f.err != nil {
		areq.ErrorText, areq.ErrorCode = f.err.Message, f.err.Code
	}
	var a Attribution
	deterministic := false
	if c.nativeTools() {
		// blockers whose cause and fix the harness knows exactly (manifest missing, claim JSON, TODO/stub/residue) are
		// CODE repairs: an attributor guessing SPEC / UNKNOWN on them escalated tasks the agent can fix itself
		a, deterministic = HarnessAttribution(f, c.D.IDs)
	}
	if !deterministic {
		if d.Svc.Attribution == nil {
			r, err := c.escalate(ctx, s, "unknown", "no failure attribution available: no retry without attribution", "", "")
			return &r, err
		}
		pa, err := d.Svc.Attribution.Attribute(ctx, areq)
		if err != nil {
			// Invariant: no retry without attribution.
			_, _ = s.J.Append(ctx, state.KFailureAttributed, map[string]any{"error": err.Error()})
			r, err := c.escalate(ctx, s, "unknown", "failure attribution unavailable ("+err.Error()+"): no retry without attribution", "", "")
			return &r, err
		}
		a = Attribution{ID: pa.AttributionId, Class: strings.ToUpper(pa.FailureClass), Confidence: pa.Confidence, DecidedBy: pa.DecidedBy.String(), RootCause: pa.RootCause,
			RootCauseKey: pa.RootCauseKey, Signals: pa.Signals, RecoveryKind: pa.RecoveryKind, Instructions: pa.RecoveryInstructions, Refs: pa.Refs, Escalate: pa.Escalate, SimilarMem: pa.SimilarMemoryIds}
	}
	if a.Class == "" {
		a.Class = "UNKNOWN"
	}
	st.Attributions = append(st.Attributions, a)
	if _, err := s.J.Append(ctx, state.KFailureAttributed, map[string]any{"attribution_id": a.ID, "class": a.Class, "confidence": a.Confidence, "root_cause": a.RootCause,
		"root_cause_key": RootCauseKey(a), "signals": a.Signals, "recovery_kind": a.RecoveryKind}); err != nil {
		return nil, err
	}
	c.emit(ctx, s, "failure.attributed", map[string]any{"class": a.Class, "confidence": a.Confidence, "attribution_id": a.ID})
	dec := PlanRecovery(PlanInput{Attribution: a, Attempt: st.Attempt, RepairLoops: int(ct.GetBudget().GetRepairLoops()), Fingerprint: fp, History: st.History, MinConfidence: c.Cfg.MinAttributionConfidence})
	st.History = append(st.History, HistoryItem{Attribution: a, Fingerprint: fp})
	if _, err := s.J.Append(ctx, state.KRecoveryPlanned, dec); err != nil {
		return nil, err
	}
	if dec.Escalate {
		r, err := c.escalate(ctx, s, dec.EscalationKind, dec.Reason, a.ID, "")
		return &r, err
	}
	return c.applyRecovery(ctx, s, a, dec, f)
}

func (c *Controller) applyRecovery(ctx context.Context, s *Session, a Attribution, dec RecoveryDecision, f failure) (*Result, error) {
	d := c.D
	ct, st := s.Contract, s.St
	preface, injected := "", ""
	escalate := func(reason string) (*Result, error) {
		r, err := c.escalate(ctx, s, "recovery", reason, a.ID, "")
		return &r, err
	}
	switch dec.Kind {
	case ResetEnv:
		if err := d.Workspace.ResetEnvironment(ctx, a.RootCause); err != nil {
			return escalate("environment reset failed: " + err.Error())
		}
		preface = "The sandbox environment was reset because the failure was attributed to the ENVIRONMENT (" + a.Class + "), not your code. Do NOT change code for this failure; re-run the checks."
		if a.Class == "TEST_DEFECT" {
			preface += " The failing test is flagged for quarantine review."
		}
	case ResetData:
		if err := d.Workspace.ResetData(ctx, a.RootCause); err != nil {
			if errors.Is(err, sandbox.ErrNotSupported) {
				return escalate("DATA recovery requested but no data reset is configured")
			}
			return escalate("data reset failed: " + err.Error())
		}
		preface = "Test data/fixtures were reset (DATA failure). Do NOT change production code for this failure; re-run the checks."
	case InjectContext:
		if d.Svc.Context != nil && len(dec.Refs) > 0 {
			pkg, err := c.assemble(ctx, s, &aiv1.AssembleRequest{Contract: ct, Profile: "deep", TokenBudget: 8000, TouchedPaths: dec.Refs})
			if err == nil {
				var parts []string
				for _, sl := range pkg.Slots {
					if sl.Name != "task" {
						parts = append(parts, sl.Content)
					}
				}
				injected = strings.Join(parts, "\n")
			}
		}
		if injected == "" {
			return escalate("inject_context requested but no context could be injected")
		}
	case SwitchModel:
		if st.Pin != nil {
			// a pinned model (benchmark comparison) is never switched: the run would no longer measure the pinned model
			return escalate("MODEL failure on pinned model " + st.Routing.Model + " (model pin: no switch)")
		}
		tier, _ := contract.TierOf(ct.RiskTier)
		var prior []string
		for _, x := range st.Attributions {
			prior = append(prior, x.Class)
		}
		_ = d.Router.Refresh(ctx, ct.Scope.TenantId)
		rd, err := d.Router.Route(router.Request{AdapterID: c.Cfg.AdapterID, Role: contract.RoleName(ct.Role), RiskTier: string(tier), BudgetTokens: ct.GetBudget().GetTokens(),
			AcceptanceN: len(ct.Acceptance), OwnershipN: len(ct.OwnershipPaths), PriorFailures: prior, ForceEscalate: true, TenantID: ct.Scope.TenantId})
		if err != nil || rd.Model == st.Routing.Model {
			return escalate("MODEL failure but no stronger model available (" + st.Routing.Model + ")")
		}
		fromPosture, fromKnown := d.Router.Posture(st.Routing.Model)
		toPosture, toKnown := d.Router.Posture(rd.Model)
		if fromKnown && toKnown && toPosture < fromPosture {
			// failover never lowers the data-handling posture: pause for a human instead
			return escalate(fmt.Sprintf("MODEL failure: %s has a lower data-handling posture (%d < %d); not failing over", rd.Model, toPosture, fromPosture))
		}
		ref, err := d.Executor.Checkpoint(ctx, s.H)
		if err != nil {
			return escalate("executor checkpoint failed: " + err.Error())
		}
		_ = d.Executor.Terminate(ctx, s.H, "switch_model → "+rd.Model)
		spec := ref.Spec
		spec.Model = rd.Model
		h, err := d.Executor.Start(ctx, spec)
		if err != nil {
			return escalate("executor restart failed: " + err.Error())
		}
		prevModel := st.Routing.Model
		s.H, st.Routing = h, rd
		s.Run.Model, s.Run.ModelTier, s.Run.RoutingReasons = rd.Model, string(rd.Tier), rd.Reasons
		if err := d.State.Store.UpsertRun(ctx, *s.Run); err != nil {
			return nil, err
		}
		// explainable routing: the switch decision (reasons, quality bar, price, weights version) is journaled
		if _, err := s.J.Append(ctx, state.KRecoveryApplied, map[string]any{"kind": "model_routed", "from_model": prevModel, "routing": rd}); err != nil {
			return nil, err
		}
		fo := map[string]any{"from_model": prevModel, "to_model": rd.Model, "reason": "MODEL failure"}
		if fromKnown && toKnown {
			fo["from_posture"], fo["to_posture"] = fromPosture, toPosture
		}
		if _, err := s.J.Append(ctx, state.KModelFailover, fo); err != nil {
			return nil, err
		}
		preface = "Session restarted on model " + rd.Model + " after a MODEL failure."
		if c.nativeTools() {
			// a fresh vendor CLI session has no transcript: it needs the task brief again (the workspace is kept)
			// the new model's budget + the tool results so far (the engine digests the cold ones)
			if pkg, err := c.assemble(ctx, s, c.assembleFor(s)); err == nil {
				_, brief := c.renderContext(ct, pkg)
				preface += " Your earlier work is in the workspace; review it before continuing.\n" + brief
			}
		}
	case RebuildContext:
		pkg, err := c.assemble(ctx, s, c.assembleFor(s))
		if err != nil {
			return escalate("context rebuild failed: " + err.Error())
		}
		st.ContextDigest, st.ContextRef = pkg.Digest, pkg.PackageId
		_ = c.journalMemory(ctx, s.J, "context_rebuild", pkg, ct.MemoryProfile)
		_, brief := c.renderContext(ct, pkg)
		preface = "Context was rebuilt.\n" + brief
	case FallbackBackend:
		preface = "A tool backend failed transiently; the Tool Gateway will select a fallback backend. Retry the failed action."
	}
	if dec.Kind != RebuildContext {
		// memory + similar past failures + tool digest through the Context Engine (one budgeted, trust-framed path)
		if fc := c.failureContext(ctx, s, f); fc != "" {
			injected = strings.TrimSpace(injected + "\n" + fc)
		}
	}
	var failing []map[string]any
	failing = append(failing, f.gates...)
	if f.err != nil {
		failing = append(failing, map[string]any{"message": f.err.Code + ": " + f.err.Message})
	}
	fi := FeedbackInput{Attempt: st.Attempt, RepairLoops: int(ct.GetBudget().GetRepairLoops()), Attribution: a, Decision: dec, FailingChecks: failing,
		EntropyBlocking: f.entropy, InjectedContext: injected, ProtectedPaths: s.Protected(), OwnershipPaths: ct.OwnershipPaths}
	if c.nativeTools() && len(ct.RequiredChecks) > 0 {
		fi.ExtraRules = append(fi.ExtraRules, manifestRule(ct))
	}
	if f.guard != nil {
		fi.GuardBlockers = f.guard.Blockers
	}
	msg := BuildRepairFeedback(fi)
	if preface != "" {
		msg = preface + "\n\n" + msg
	}
	st.NextInput = adapters.TurnInput{Message: msg, ToolResults: st.NextInput.ToolResults}
	if _, err := s.J.Append(ctx, state.KRecoveryApplied, map[string]any{"kind": dec.Kind, "attribution_id": a.ID, "attempt": st.Attempt}); err != nil {
		return nil, err
	}
	if _, err := s.J.Append(ctx, state.KSteerSent, map[string]any{"source": "recovery", "kind": dec.Kind, "attribution_id": a.ID, "digest": canon.SHA256Hex([]byte(msg))}); err != nil {
		return nil, err
	}
	c.emit(ctx, s, "harness.recovery", map[string]any{"kind": dec.Kind, "attribution_id": a.ID, "attempt": st.Attempt})
	return nil, nil
}

// ================================================================ budget (ask at 80%, stop at 100%)

func (c *Controller) checkBudget(ctx context.Context, s *Session) (*Result, error) {
	bs := s.Budget.Status()
	if bs.Kind == BudgetOK {
		return nil, nil
	}
	ct, st := s.Contract, s.St
	if _, err := s.J.Append(ctx, state.KBudgetThreshold, bs); err != nil {
		return nil, err
	}
	pct := int(bs.Pct * 100)
	c.emit(ctx, s, "budget.threshold_reached", map[string]any{"dimension": bs.Dimension, "pct": pct, "kind": bs.Kind})
	if bs.Kind == BudgetExhausted && c.nativeTools() && (!s.Budget.Raised(bs.Dimension) || st.PendingApprovals["budget:"+bs.Dimension] != "") {
		// one vendor CLI turn can run dozens of tool calls: usage jumps past 100% without ever stopping at the ask
		// threshold. Exhaustion therefore goes through the extension request once (and re-evaluates a pending one)
		// before it escalates.
		bs.Kind = BudgetAsk
	}
	if bs.Kind == BudgetExhausted {
		r, err := c.escalate(ctx, s, "budget", fmt.Sprintf("budget exhausted on %s (%d%%)", bs.Dimension, pct), "", herr.BudgetExhausted)
		return &r, err
	}
	key := "budget:" + bs.Dimension
	pending := st.PendingApprovals[key]
	s.Budget.MarkRaised(bs.Dimension)
	args := map[string]any{"dimension": bs.Dimension, "pct": pct, "usage": s.Budget.State.Usage, "limits": s.Budget.State.Limits}
	if pending != "" {
		args["__msn_approval"] = map[string]any{"inbox_item_id": pending, "approval_key": key}
	}
	pd := c.policy(ctx, s, "REQUEST", "budget.extend", "budget.extend", "task:"+ct.TaskId, args, "SE0", "")
	_, _ = s.J.Append(ctx, state.KPolicyDecided, map[string]any{"phase": "REQUEST", "action": "budget.extend", "decision": decisionMap(pd)})
	v := pd.Verdict
	if contains(pd.Labels, "fail_closed") {
		v = "ask" // an unreachable PDP never silently grants budget: route to a human
	}
	switch v {
	case "allow", "transform":
		s.Budget.Extend(bs.Dimension, 1.5)
		if pending != "" {
			delete(st.PendingApprovals, key)
			c.intervention(ctx, s, "approval", "inbox:"+pending, "OTHER", "")
			_, _ = s.J.Append(ctx, state.KHumanAnswered, map[string]any{"kind": "budget_extension", "status": "approved", "dimension": bs.Dimension})
		}
		return nil, nil
	case "deny":
		if pending != "" {
			delete(st.PendingApprovals, key)
			c.intervention(ctx, s, "rejection", "inbox:"+pending, "OTHER", "")
		}
		_, _ = s.J.Append(ctx, state.KHumanAnswered, map[string]any{"kind": "budget_extension", "status": "denied", "dimension": bs.Dimension})
		r, err := c.finish(ctx, s, Failed, "budget extension denied: "+pd.Reason, finishOpts{code: herr.BudgetExhausted})
		return &r, err
	}
	if pending == "" {
		pending = c.requestApproval(ctx, s, "budget.extend", "SE0", args)
		st.PendingApprovals[key] = pending
	}
	if _, err := s.J.Append(ctx, state.KHumanAsked, map[string]any{"kind": "budget_extension", "dimension": bs.Dimension, "inbox_item_id": pending}); err != nil {
		return nil, err
	}
	cp, err := c.checkpoint(ctx, s, state.CPPause)
	if err != nil {
		return nil, err
	}
	r, err := c.finish(ctx, s, Paused, fmt.Sprintf("budget %s at %d%%: awaiting extension approval", bs.Dimension, pct), finishOpts{checkpoint: cp, inbox: pending})
	return &r, err
}

// ================================================================ terminal paths

type finishOpts struct {
	checkpoint string
	inbox      string
	code       herr.Code
	headCommit string
	diffRef    string
	output     string
}

func (c *Controller) escalate(ctx context.Context, s *Session, kind, reason, attributionID string, code herr.Code) (Result, error) {
	ct, st := s.Contract, s.St
	inbox := ""
	if in := c.D.Svc.Inbox; in != nil {
		hist := []any{}
		for _, h := range st.History {
			hist = append(hist, map[string]any{"class": h.Attribution.Class, "root_cause": h.Attribution.RootCause, "fingerprint": h.Fingerprint})
		}
		ref, err := in.Escalate(ctx, &platformv1.EscalateRequest{Scope: ct.Scope, TaskId: ct.TaskId, Reason: reason, Diagnosis: toStruct(map[string]any{
			"kind": kind, "attribution_id": attributionID, "evidence_ids": st.EvidenceRefs, "attempts": st.Attempt, "turns": st.Turn, "history": hist,
			"agent_run_id": st.AgentRunID, "session_id": st.SessionID, "sla_minutes": ct.EscalationSlaMinutes, "work_item_id": ct.WorkItemId})})
		if err != nil {
			c.D.Log.Error("inbox escalate failed", "err", err, "task", ct.TaskId)
		} else {
			inbox = ref.InboxItemId
		}
	}
	if _, err := s.J.Append(ctx, state.KEscalated, map[string]any{"kind": kind, "reason": reason, "inbox_item_id": inbox, "attribution_id": attributionID}); err != nil {
		return Result{}, err
	}
	c.emit(ctx, s, "harness.escalated", map[string]any{"kind": kind, "reason": reason, "inbox_item_id": inbox})
	cp, err := c.checkpoint(ctx, s, state.CPPause)
	if err != nil {
		return Result{}, err
	}
	return c.finish(ctx, s, Escalated, reason, finishOpts{checkpoint: cp, inbox: inbox, code: code})
}

func (c *Controller) finish(ctx context.Context, s *Session, outcome Outcome, reason string, o finishOpts) (Result, error) {
	d := c.D
	ct, st := s.Contract, s.St
	paused := outcome == Paused
	if paused {
		c.hook(ctx, s, hooks.SessionPause, map[string]any{"reason": reason})
	} else {
		c.hook(ctx, s, hooks.TaskEnd, map[string]any{"outcome": string(outcome), "reason": reason})
		if m := d.Svc.Memory; m != nil {
			var attrs []any
			for _, a := range st.Attributions {
				attrs = append(attrs, map[string]any{"id": a.ID, "class": a.Class, "root_cause": a.RootCause})
			}
			cr, err := m.CaptureTaskEnd(ctx, &aiv1.CaptureRequest{Scope: ct.Scope, TaskId: ct.TaskId, Outcome: string(outcome), EvidenceIds: st.EvidenceRefs,
				Episode: toStruct(map[string]any{"summary": reason, "agent_run_id": st.AgentRunID, "role": contract.RoleName(ct.Role), "attributions": attrs,
					"turns": st.Turn, "attempts": st.Attempt, "contract_hash": ct.ContractHash, "multi_tenant": false,
					// tool experience + success signature inputs (msn_ai.memory.extractors tool-experience@1 / success-pattern@1)
					// never null: the AI service TaskEpisode requires a list (read-only tasks touch no path)
					"tool_calls": st.toolCallsEpisode(), "touched_paths": append([]string{}, st.TouchedPaths...)})})
			if err != nil {
				d.Log.Warn("memory capture failed", "err", err)
			} else if _, err := s.J.Append(ctx, state.KMemoryCaptured, map[string]any{"candidate_ids": cr.CandidateIds}); err != nil {
				return Result{}, err
			}
		}
		c.endWorking(ctx, s)
		if s.H != nil {
			_ = d.Executor.Terminate(ctx, s.H, string(outcome)+": "+reason)
		}
		c.hook(ctx, s, hooks.SessionEnd, map[string]any{"outcome": string(outcome)})
	}
	if outcome == Cancelled || outcome == Failed || outcome == Refused {
		c.cancelDelegations(ctx, s, "parent task "+string(outcome)+": "+reason)
	}
	r := c.result(s, outcome, reason)
	r.CheckpointID, r.InboxItemID, r.ErrorCode, r.HeadCommit, r.DiffRef, r.Output = o.checkpoint, o.inbox, o.code, o.headCommit, o.diffRef, o.output
	if _, err := s.J.Append(ctx, state.KResult, map[string]any{"outcome": string(outcome), "reason": reason, "evidence_ids": r.EvidenceIDs, "inbox_item_id": r.InboxItemID,
		"error_code": string(r.ErrorCode), "checkpoint_id": r.CheckpointID}); err != nil {
		return Result{}, err
	}
	if err := c.updateRun(ctx, s, string(outcome), paused); err != nil {
		return Result{}, err
	}
	if outcome == ReadyForVerification {
		c.emit(ctx, s, "harness.task_ready_for_verification", map[string]any{"evidence_ids": r.EvidenceIDs, "contract_hash": ct.ContractHash})
	}
	if s.Budget != nil { // final cumulative usage (wall clock of the last segment included)
		c.emit(ctx, s, "usage.recorded", map[string]any{"usage": s.Budget.State.Usage, "turn": st.Turn, "cumulative": true, "final": !paused})
	}
	typ := "harness.session_ended"
	if paused {
		typ = "harness.session_paused"
	}
	c.emit(ctx, s, typ, map[string]any{"outcome": string(outcome), "reason": reason, "inbox_item_id": r.InboxItemID})
	return r, nil
}

func (c *Controller) result(s *Session, outcome Outcome, reason string) Result {
	st := s.St
	att := ""
	if s.Attestation != nil {
		att = s.Attestation.Digest
	}
	usage := BudgetUsage{}
	if s.Budget != nil {
		usage = s.Budget.State.Usage
	}
	return Result{Outcome: outcome, SessionID: st.SessionID, AgentRunID: st.AgentRunID, TaskID: s.Contract.TaskId, ContractHash: s.Contract.ContractHash, Reason: reason,
		EvidenceIDs: append([]string{}, st.EvidenceRefs...), Attributions: append([]Attribution{}, st.Attributions...), Turns: st.Turn, Attempts: st.Attempt,
		Usage: usage, Model: st.Routing.Model, AttestationDigest: att}
}

func (c *Controller) updateRun(ctx context.Context, s *Session, status string, keepOpen bool) error {
	r := s.Run
	if status == string(Refused) || status == string(ReadyForVerification) || status == string(Escalated) || status == string(Failed) || status == string(Cancelled) || status == string(Paused) {
		r.Status = status
	}
	if s.Budget != nil {
		u := s.Budget.State.Usage
		r.TokensIn, r.TokensOut, r.USD = u.TokensIn, u.TokensOut, u.USD
	}
	if !keepOpen {
		t := state.NormTime(c.D.Now())
		r.EndedAt = &t
	}
	return c.D.State.Store.UpsertRun(ctx, *r)
}

// ================================================================ helpers

func (c *Controller) checkpoint(ctx context.Context, s *Session, kind string) (string, error) {
	if s.H != nil {
		ref, err := c.D.Executor.Checkpoint(ctx, s.H)
		if err != nil {
			return "", herr.Wrap(herr.UpstreamBroken, err, "executor checkpoint")
		}
		s.St.ExecutorRef = &ref
	}
	s.St.Breaker = s.Br.State
	s.St.Budget = s.Budget.State
	fp, err := c.D.Workspace.Fingerprint(ctx)
	if err != nil {
		fp = "unavailable"
	}
	s.mu.Lock()
	snapshot, err := canon.Normalize(s.St)
	s.mu.Unlock()
	if err != nil {
		return "", err
	}
	cp, err := s.J.Checkpoint(ctx, kind, snapshot, fp)
	if err != nil {
		return "", err
	}
	c.emit(ctx, s, "checkpoint.created", map[string]any{"kind": kind, "checkpoint_id": cp.CheckpointID, "workspace_fingerprint": fp})
	return cp.CheckpointID, nil
}

// policy evaluates a phase. Errors / invalid verdicts are a DENY (fail-closed), never a fallback.
func (c *Controller) policy(ctx context.Context, s *Session, phase, capability, action, resource string, args map[string]any, se, content string) *platformv1.PolicyDecision {
	ct := s.Contract
	failClosed := func(why string) *platformv1.PolicyDecision {
		return &platformv1.PolicyDecision{DecisionId: c.D.IDs("pd"), Verdict: "deny", DecidedBy: commonv1.DecidedBy_DECIDED_BY_SYSTEM,
			DecidingPolicies: []string{"harness.fail_closed"}, Reason: "policy evaluation failed (fail-closed): " + why, Labels: []string{"fail_closed"}, RiskScore: 1, BundleVersion: "unavailable"}
	}
	p := c.D.Svc.Policy
	if p == nil {
		return failClosed("no policy engine configured")
	}
	seEnum := commonv1.SideEffectClass(commonv1.SideEffectClass_value["SIDE_EFFECT_CLASS_"+se])
	sessionID := ""
	if s.St != nil {
		sessionID = s.St.SessionID
	}
	pd, err := p.Evaluate(ctx, &platformv1.PolicyRequest{Phase: phase, Scope: ct.Scope, SessionId: sessionID, TaskId: ct.TaskId, Autonomy: ct.Autonomy, RiskTier: ct.RiskTier,
		Capability: capability, Action: action, Resource: resource, Args: toStruct(args), SideEffectClass: seEnum, AllowedCapabilities: ct.AllowedCapabilities, Content: content})
	if err != nil {
		return failClosed(err.Error())
	}
	switch pd.GetVerdict() {
	case "allow", "ask", "deny", "transform":
		return pd
	}
	return failClosed("policy returned no valid verdict")
}

func (c *Controller) requestApproval(ctx context.Context, s *Session, action, se string, pkg map[string]any) string {
	ct := s.Contract
	if in := c.D.Svc.Inbox; in != nil {
		ref, err := in.RequestApproval(ctx, &platformv1.ApprovalRequest{Scope: ct.Scope, TaskId: ct.TaskId, WorkItemId: ct.WorkItemId, Action: action,
			SideEffectClass: commonv1.SideEffectClass(commonv1.SideEffectClass_value["SIDE_EFFECT_CLASS_"+se]), Package: toStruct(pkg), SlaMinutes: ct.EscalationSlaMinutes})
		if err == nil {
			return ref.InboxItemId
		}
		c.D.Log.Error("approval request failed", "err", err, "task", ct.TaskId)
	}
	return "unrouted:" + c.D.IDs("appr")
}

func (c *Controller) hook(ctx context.Context, s *Session, ev hooks.Event, payload any) hooks.Result {
	if c.D.Hooks == nil {
		return hooks.Result{Event: ev, Verdict: hooks.Allow}
	}
	hc := hooks.Context{Event: ev, TenantID: s.Contract.Scope.TenantId, TaskID: s.Contract.TaskId, Role: contract.RoleName(s.Contract.Role), Payload: payload}
	if s.St != nil {
		hc.SessionID, hc.AgentRunID = s.St.SessionID, s.St.AgentRunID
	}
	r := c.D.Hooks.Dispatch(ctx, hc)
	if r.Verdict != hooks.Allow && s.J != nil {
		_, _ = s.J.Append(ctx, state.KHookDispatched, map[string]any{"event": string(ev), "verdict": string(r.Verdict), "blocked_by": r.BlockedBy, "reasons": r.Reasons})
	}
	return r
}

// Intervention records a human intervention (docs/06 §8) via InboxService.RecordIntervention + journal.
func (c *Controller) intervention(ctx context.Context, s *Session, typ, actor, reasonCode, linked string) {
	ct := s.Contract
	actor, pre := SplitActor(actor)
	id := c.D.IDs("iv")
	if pre != "" {
		id = pre
	}
	iv := map[string]any{"intervention_id": id, "tenant_id": ct.Scope.TenantId, "task_id": ct.TaskId, "work_item_id": ct.WorkItemId, "type": typ,
		"actor": actor, "reason_code": reasonCode, "created_at": state.NormTime(c.D.Now()).Format(time.RFC3339Nano)}
	if linked != "" {
		iv["linked_attribution"] = linked
	}
	if in := c.D.Svc.Inbox; in != nil && pre == "" {
		if err := in.RecordIntervention(ctx, toStruct(iv)); err != nil {
			c.D.Log.Warn("record intervention failed", "err", err)
		}
	}
	if s.J != nil {
		_, _ = s.J.Append(ctx, state.KIntervention, iv)
	}
}

// SplitActor splits "user:alice#iv_123" into ("user:alice", "iv_123"). The suffix means the caller (the platform's
// console BFF) already recorded this intervention through the InterventionLogger, so the harness journals it under
// that id instead of recording it a second time (the HIR KPI counts each human intervention once).
func SplitActor(actor string) (string, string) {
	if i := strings.LastIndex(actor, "#iv_"); i > 0 {
		return actor[:i], actor[i+1:]
	}
	return actor, ""
}

// RecordIntervention is the public entry for service-level interventions (steering, cancel before start).
func (c *Controller) RecordIntervention(ctx context.Context, s *Session, typ, actor, reasonCode string) {
	c.intervention(ctx, s, typ, actor, reasonCode, "")
}

// maxWorkspaceDiffBytes caps the workspace_diff evidence payload (the platform gRPC limit is 16 MiB).
const maxWorkspaceDiffBytes = 4 << 20

// capWorkspaceDiff keeps whole files only: a cut is made at the last `diff --git` boundary under the cap, so the
// stored diff always parses (a truncated hunk would be rejected by the platform's diff parser).
func capWorkspaceDiff(unified string, limit int) (string, bool) {
	if len(unified) <= limit {
		return unified, false
	}
	cut := strings.LastIndex(unified[:limit], "\ndiff --git ")
	if cut < 0 {
		return "", true
	}
	return unified[:cut+1], true
}

func (c *Controller) recordEvidence(ctx context.Context, s *Session, kind string, data map[string]any) string {
	ev := c.D.Svc.Evidence
	if ev == nil {
		return ""
	}
	ct, st := s.Contract, s.St
	payload := map[string]any{"kind": kind, "task_id": ct.TaskId, "work_item_id": ct.WorkItemId, "contract_hash": ct.ContractHash, "produced_by": "harness",
		"harness_version": c.Cfg.HarnessVersion, "session_id": st.SessionID, "agent_run_id": st.AgentRunID, "data": data,
		"at": state.NormTime(c.D.Now()).Format(time.RFC3339Nano)}
	ref, err := ev.Record(ctx, &platformv1.RecordEvidenceRequest{Scope: ct.Scope, Evidence: toStruct(payload)})
	if err != nil {
		c.D.Log.Warn("evidence record failed", "err", err, "kind", kind)
		return ""
	}
	_, _ = s.J.Append(ctx, state.KEvidenceRecorded, map[string]any{"kind": kind, "evidence_id": ref.EvidenceId})
	return ref.EvidenceId
}

var emittedToPlatform = map[string]bool{
	"harness.session_started": true, "harness.session_resumed": true, "harness.session_paused": true, "harness.session_ended": true,
	"harness.task_ready_for_verification": true, "harness.escalated": true, "harness.breaker_tripped": true, "harness.recovery": true,
	"tool.completed": true, "tool.failed": true, "tool.denied": true, "completion.claimed": true, "completion.rejected": true,
	"failure.attributed": true, "entropy.reported": true, "checkpoint.created": true, "budget.threshold_reached": true,
	"usage.recorded": true,
}

func (c *Controller) emit(ctx context.Context, s *Session, typ string, data map[string]any) {
	if c.D.OnEvent != nil {
		c.D.OnEvent(typ, data)
	}
	ev := c.D.Svc.Events
	if ev == nil || !emittedToPlatform[typ] {
		return
	}
	ct, st := s.Contract, s.St
	id := c.D.IDs("evt")
	env := &commonv1.EventEnvelope{EventId: id, EventType: typ, EventVersion: 1, TenantId: ct.Scope.TenantId, ProjectId: ct.Scope.ProjectId, WorkItemId: ct.WorkItemId,
		TaskId: ct.TaskId, ExecutionId: st.AgentRunID, Actor: "system:harness", OccurredAt: timestamppb.New(c.D.Now()), CorrelationId: st.SessionID,
		IdempotencyKey: id, Payload: toStruct(data), SchemaRef: "msn://events/" + typ + "/v1"}
	if err := ev.Append(ctx, env); err != nil {
		c.D.Log.Warn("event append failed", "err", err, "type", typ)
	}
}

func decisionMap(d *platformv1.PolicyDecision) map[string]any {
	return map[string]any{"decision_id": d.DecisionId, "verdict": d.Verdict, "reason": d.Reason, "deciding_policies": d.DecidingPolicies, "labels": d.Labels,
		"risk_score": d.RiskScore, "bundle_version": d.BundleVersion, "decided_by": d.DecidedBy.String()}
}

// toStruct converts any JSON-encodable value to a protobuf Struct (nil on failure).
func toStruct(v any) *structpb.Struct {
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(b, &m) != nil {
		return nil
	}
	s, err := structpb.NewStruct(m)
	if err != nil {
		return nil
	}
	return s
}

func appendUnique(l []string, x string) []string {
	if contains(l, x) {
		return l
	}
	return append(l, x)
}

func uniq(l []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, x := range l {
		if x != "" && !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	return out
}

func firstActor(a string) string { who, _ := SplitActor(a); return who }
