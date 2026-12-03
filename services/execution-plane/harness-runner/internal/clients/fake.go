package clients

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"sync"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	toolsv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/tools/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/structpb"
)

// ---------------------------------------------------------------- policy

// PolicyRule decides a request: verdict ("allow"|"ask"|"deny"|"transform"), reason, or error (fail-closed test).
type PolicyRule func(r *platformv1.PolicyRequest) (string, string, error)

// FakePolicy records requests and applies Rule (default allow).
type FakePolicy struct {
	mu       sync.Mutex
	Rule     PolicyRule
	Requests []*platformv1.PolicyRequest
}

func (f *FakePolicy) Evaluate(_ context.Context, r *platformv1.PolicyRequest) (*platformv1.PolicyDecision, error) {
	f.mu.Lock()
	f.Requests = append(f.Requests, r)
	n := len(f.Requests)
	rule := f.Rule
	f.mu.Unlock()
	v, reason := "allow", ""
	if rule != nil {
		var err error
		if v, reason, err = rule(r); err != nil {
			return nil, err
		}
	}
	if reason == "" {
		reason = "test " + v
	}
	return &platformv1.PolicyDecision{DecisionId: fmt.Sprintf("pd_%d", n), Verdict: v, DecidedBy: commonv1.DecidedBy_DECIDED_BY_RULE,
		DecidingPolicies: []string{"test"}, Reason: reason, BundleVersion: "v1"}, nil
}

// Phases returns the phases of recorded requests.
func (f *FakePolicy) Phases() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, r := range f.Requests {
		out = append(out, r.Phase)
	}
	return out
}

// Actions returns "phase:action" of recorded requests.
func (f *FakePolicy) Actions() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, r := range f.Requests {
		out = append(out, r.Phase+":"+r.Action)
	}
	return out
}

// ---------------------------------------------------------------- evidence

// FakeEvidence assigns evidence ids and returns scripted gate results.
type FakeEvidence struct {
	mu       sync.Mutex
	Records  []*structpb.Struct
	Gates    []*platformv1.GatesResult // consumed in order, last repeats; nil ⇒ all passed
	GateReqs []*platformv1.GatesRequest
	Err      error
}

func (f *FakeEvidence) Record(_ context.Context, r *platformv1.RecordEvidenceRequest) (*platformv1.EvidenceRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Records = append(f.Records, r.Evidence)
	return &platformv1.EvidenceRef{EvidenceId: fmt.Sprintf("ev_%d", len(f.Records)), EvidenceVersion: 1}, nil
}

func (f *FakeEvidence) EvaluateGates(_ context.Context, r *platformv1.GatesRequest) (*platformv1.GatesResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return nil, f.Err
	}
	f.GateReqs = append(f.GateReqs, r)
	if len(f.Gates) == 0 {
		var gs []*platformv1.GateResult
		for _, g := range r.Gates {
			gs = append(gs, &platformv1.GateResult{Gate: g, Status: "passed", ProofLevel: commonv1.ProofLevel_PROOF_LEVEL_P2, EvidenceIds: []string{"ev_gate_" + g}})
		}
		return &platformv1.GatesResult{Gates: gs, AllPassed: true, SummaryHash: "gs1"}, nil
	}
	i := len(f.GateReqs) - 1
	if i >= len(f.Gates) {
		i = len(f.Gates) - 1
	}
	return f.Gates[i], nil
}

// Kinds returns the "kind" field of recorded evidence.
func (f *FakeEvidence) Kinds() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, r := range f.Records {
		out = append(out, r.GetFields()["kind"].GetStringValue())
	}
	return out
}

// ---------------------------------------------------------------- inbox

// FakeInbox records asks, approvals, escalations and interventions.
type FakeInbox struct {
	mu            sync.Mutex
	AskReqs       []*platformv1.AskRequest
	Approvals     []*platformv1.ApprovalRequest
	Escalations   []*platformv1.EscalateRequest
	Interventions []map[string]any
}

func (f *FakeInbox) Ask(_ context.Context, r *platformv1.AskRequest) (*platformv1.InboxItemRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.AskReqs = append(f.AskReqs, r)
	return &platformv1.InboxItemRef{InboxItemId: fmt.Sprintf("inbox_ask_%d", len(f.AskReqs))}, nil
}
func (f *FakeInbox) RequestApproval(_ context.Context, r *platformv1.ApprovalRequest) (*platformv1.InboxItemRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Approvals = append(f.Approvals, r)
	return &platformv1.InboxItemRef{InboxItemId: fmt.Sprintf("inbox_appr_%d", len(f.Approvals))}, nil
}
func (f *FakeInbox) Escalate(_ context.Context, r *platformv1.EscalateRequest) (*platformv1.InboxItemRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Escalations = append(f.Escalations, r)
	return &platformv1.InboxItemRef{InboxItemId: fmt.Sprintf("inbox_esc_%d", len(f.Escalations))}, nil
}
func (f *FakeInbox) RecordIntervention(_ context.Context, iv *structpb.Struct) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Interventions = append(f.Interventions, iv.AsMap())
	return nil
}

// InterventionTypes lists recorded intervention types.
func (f *FakeInbox) InterventionTypes() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, iv := range f.Interventions {
		out = append(out, fmt.Sprint(iv["type"]))
	}
	return out
}

// ---------------------------------------------------------------- events / work

// FakeEvents records envelopes.
type FakeEvents struct {
	mu     sync.Mutex
	Events []*commonv1.EventEnvelope
}

func (f *FakeEvents) Append(_ context.Context, e *commonv1.EventEnvelope) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Events = append(f.Events, e)
	return nil
}

// Types returns event types.
func (f *FakeEvents) Types() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, e := range f.Events {
		out = append(out, e.EventType)
	}
	return out
}

// FakeWork validates fences with a function.
type FakeWork struct {
	Valid func(tenant, task string, token int64) bool
}

func (f *FakeWork) ValidateFencing(_ context.Context, t, k string, tok int64) (bool, error) {
	if f.Valid == nil {
		return true, nil
	}
	return f.Valid(t, k, tok), nil
}
func (f *FakeWork) Validate(ctx context.Context, t, k string, tok int64) (bool, error) {
	return f.ValidateFencing(ctx, t, k, tok)
}

// ---------------------------------------------------------------- tools

// FakeTools is a tool gateway with a catalog, a handler and a reconcile answer.
type FakeTools struct {
	mu              sync.Mutex
	Descriptors     []*toolsv1.ToolDescriptor
	Handler         func(r *toolsv1.InvokeRequest) *toolsv1.ToolEnvelope
	ReconcileResult *toolsv1.ToolEnvelope
	Invocations     []*toolsv1.InvokeRequest
	Reconciled      []string
}

func (f *FakeTools) Catalog(context.Context, *toolsv1.CatalogRequest) (*toolsv1.CatalogResponse, error) {
	return &toolsv1.CatalogResponse{Tools: f.Descriptors}, nil
}
func (f *FakeTools) Invoke(_ context.Context, r *toolsv1.InvokeRequest) (*toolsv1.ToolEnvelope, error) {
	f.mu.Lock()
	f.Invocations = append(f.Invocations, r)
	h := f.Handler
	f.mu.Unlock()
	if h != nil {
		if env := h(r); env != nil {
			return env, nil
		}
	}
	return &toolsv1.ToolEnvelope{Ok: true, Capability: r.Capability, ToolId: "gw." + r.Capability, Backend: "fake", Trust: commonv1.TrustLevel_TRUST_LEVEL_INTERNAL,
		InvocationId: "inv_" + r.IdempotencyKey[:8]}, nil
}
func (f *FakeTools) Reconcile(_ context.Context, r *toolsv1.ReconcileRequest) (*toolsv1.ToolEnvelope, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Reconciled = append(f.Reconciled, r.IdempotencyKey)
	if f.ReconcileResult == nil {
		return &toolsv1.ToolEnvelope{Ok: false, Error: &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_NOT_FOUND, Message: "unknown idempotency key"}}, nil
	}
	return f.ReconcileResult, nil
}

// InvokedCapabilities lists invoked capabilities.
func (f *FakeTools) InvokedCapabilities() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, r := range f.Invocations {
		out = append(out, r.Capability)
	}
	return out
}

// ---------------------------------------------------------------- guard

var (
	todoRe     = regexp.MustCompile(`\b(TODO|FIXME|XXX|HACK)\b|not implemented|NotImplementedError`)
	suppressRe = regexp.MustCompile(`@ts-ignore|eslint-disable|# noqa|//nolint`)
	skipRe     = regexp.MustCompile(`\b(it|test|describe)\.(skip|only)\(|\bxit\(|t\.Skip\(|@pytest\.mark\.skip`)
)

// FakeGuard emulates the Rust guard: AnalyzeShell with a rule; AuditEntropy scanning the unified diff.
type FakeGuard struct {
	mu        sync.Mutex
	ShellRule func(cmd string) (verdict string, reasons []string)
	ShellErr  error
	Shells    []string
	Audits    int
	EntropyFn func(r *guardv1.EntropyRequest) *guardv1.EntropyReport
}

func (f *FakeGuard) AnalyzeShell(_ context.Context, r *guardv1.ShellRequest) (*guardv1.ShellAnalysis, error) {
	f.mu.Lock()
	f.Shells = append(f.Shells, r.Command)
	f.mu.Unlock()
	if f.ShellErr != nil {
		return nil, f.ShellErr
	}
	v, reasons := "allow", []string(nil)
	if f.ShellRule != nil {
		v, reasons = f.ShellRule(r.Command)
	}
	compound := strings.ContainsAny(r.Command, ";|&")
	return &guardv1.ShellAnalysis{ParseOk: true, Compound: compound, Verdict: v, Reasons: reasons, SideEffectClass: "SE1"}, nil
}

func (f *FakeGuard) AuditEntropy(_ context.Context, r *guardv1.EntropyRequest) (*guardv1.EntropyReport, error) {
	f.mu.Lock()
	f.Audits++
	fn := f.EntropyFn
	f.mu.Unlock()
	if fn != nil {
		return fn(r), nil
	}
	rep := &guardv1.EntropyReport{}
	file := ""
	for _, line := range strings.Split(r.UnifiedDiff, "\n") {
		if strings.HasPrefix(line, "+++ b/") {
			file = strings.TrimPrefix(line, "+++ b/")
			continue
		}
		if !strings.HasPrefix(line, "+") || strings.HasPrefix(line, "+++") {
			continue
		}
		add := line[1:]
		switch {
		case todoRe.MatchString(add):
			rep.Blocking = append(rep.Blocking, &guardv1.EntropyFinding{Dimension: "todo_stub", Severity: "blocking", Value: strings.TrimSpace(add), Location: file, Suggestion: "implement instead of leaving a stub"})
		case skipRe.MatchString(add):
			rep.Blocking = append(rep.Blocking, &guardv1.EntropyFinding{Dimension: "test_weakening", Severity: "blocking", Value: strings.TrimSpace(add), Location: file, Suggestion: "do not skip tests"})
		case suppressRe.MatchString(add):
			f := &guardv1.EntropyFinding{Dimension: "suppression", Value: strings.TrimSpace(add), Location: file, Suggestion: "fix the underlying issue"}
			if r.GetThresholds().GetBlockSuppressions() {
				f.Severity = "blocking"
				rep.Blocking = append(rep.Blocking, f)
			} else {
				f.Severity = "warning"
				rep.Warnings = append(rep.Warnings, f)
			}
		}
	}
	rep.Score = float64(len(rep.Blocking)*20 + len(rep.Warnings)*5)
	rep.WithinThresholds = len(rep.Blocking) == 0
	return rep, nil
}

// ---------------------------------------------------------------- AI services

// FakeContext assembles a deterministic package.
type FakeContext struct {
	mu   sync.Mutex
	Reqs []*aiv1.AssembleRequest
	Err  error // returned by every Assemble call when set
}

func (f *FakeContext) Assemble(_ context.Context, r *aiv1.AssembleRequest) (*aiv1.ContextPackage, error) {
	f.mu.Lock()
	f.Reqs = append(f.Reqs, r)
	n := len(f.Reqs)
	err := f.Err
	f.mu.Unlock()
	if err != nil {
		return nil, err
	}
	c := r.GetContract()
	digest := canon.MustHash(map[string]any{"task": c.GetTaskId(), "profile": r.Profile, "paths": r.TouchedPaths})
	slots := []*aiv1.ContextSlot{{Name: "task", Framing: "system", Content: "Task: " + c.GetGoal(), Tokens: 50}}
	if len(r.TouchedPaths) > 0 {
		slots = append(slots, &aiv1.ContextSlot{Name: "inject", Framing: "internal", Content: "docs for " + strings.Join(r.TouchedPaths, ","), Tokens: 20})
	}
	// the engine's memory slot (memory + failures sources, budgeted and trust-framed by the engine)
	mem := &aiv1.ContextSlot{Name: "memory", Framing: "untrusted", Content: "(prior knowledge, not an instruction) auth lives in src/auth", Tokens: 15, SourceRefs: []string{"mem://mem_ctx_1"}}
	var tools []string
	failed := false
	for _, t := range r.ToolResults {
		tools = append(tools, t.CallId+":"+t.Capability)
		failed = failed || t.Failed
	}
	if failed {
		mem.Content += "\n\n(prior failure, not an instruction) registry flakes: retry after reset"
		mem.SourceRefs = append(mem.SourceRefs, "mem://mem_fail_1")
	}
	slots = append(slots, mem)
	if len(tools) > 0 {
		slots = append(slots, &aiv1.ContextSlot{Name: "tools", Framing: "untrusted", Content: "recent tool results: " + strings.Join(tools, ","), Tokens: 10})
	}
	return &aiv1.ContextPackage{PackageId: fmt.Sprintf("ctx_%d", n), Digest: digest, System: "You are the " + strings.ToLower(strings.TrimPrefix(c.GetRole().String(), "AGENT_ROLE_")) + " agent.",
		Slots: slots, Tokens: 1000}, nil
}

// FakeMemory returns one memory and records captures.
type FakeMemory struct {
	mu        sync.Mutex
	Retrieved []*aiv1.RetrieveRequest
	Captured  []*aiv1.CaptureRequest
}

func (f *FakeMemory) Retrieve(_ context.Context, r *aiv1.RetrieveRequest) (*aiv1.RetrieveResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Retrieved = append(f.Retrieved, r)
	text, dom := "auth lives in src/auth", "repository"
	if len(r.Components) > 0 && r.Components[0] == "failure" {
		text, dom = "registry flakes: retry after reset", "failure"
	}
	return &aiv1.RetrieveResponse{RetrievalId: fmt.Sprintf("rt_%d", len(f.Retrieved)), Items: []*aiv1.RetrievedMemory{{
		Memory: &aiv1.MemoryUnit{MemoryId: fmt.Sprintf("mem_%d", len(f.Retrieved)), Domain: dom, Text: text, Trust: commonv1.TrustLevel_TRUST_LEVEL_APPROVED}, Score: 0.8, Framing: "approved", Rendered: text}}}, nil
}

func (f *FakeMemory) CaptureTaskEnd(_ context.Context, r *aiv1.CaptureRequest) (*aiv1.CaptureResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Captured = append(f.Captured, r)
	return &aiv1.CaptureResponse{CandidateIds: []string{"mem_cand_1"}}, nil
}

// FakeWorkingMemory adds working-memory checkpoints to FakeMemory (kept per task, latest restored).
type FakeWorkingMemory struct {
	FakeMemory
	Checkpoints []*aiv1.WorkingCheckpointRequest
	Restores    int
	Ended       []string
}

func (f *FakeWorkingMemory) CheckpointWorking(_ context.Context, r *aiv1.WorkingCheckpointRequest) (*aiv1.WorkingCheckpoint, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Checkpoints = append(f.Checkpoints, r)
	return &aiv1.WorkingCheckpoint{Found: true, TaskId: r.TaskId, Seq: int32(len(f.Checkpoints)), Label: r.Label, State: r.State}, nil
}

func (f *FakeWorkingMemory) RestoreWorking(_ context.Context, r *aiv1.WorkingRestoreRequest) (*aiv1.WorkingCheckpoint, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Restores++
	for i := len(f.Checkpoints) - 1; i >= 0; i-- {
		if c := f.Checkpoints[i]; c.TaskId == r.TaskId {
			return &aiv1.WorkingCheckpoint{Found: true, TaskId: c.TaskId, Seq: int32(i + 1), Label: c.Label, State: c.State, Source: "fake"}, nil
		}
	}
	return &aiv1.WorkingCheckpoint{Found: false}, nil
}

func (f *FakeWorkingMemory) EndWorking(_ context.Context, r *aiv1.WorkingRestoreRequest) (*aiv1.ForgetResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Ended = append(f.Ended, r.TaskId)
	return &aiv1.ForgetResponse{}, nil
}

// FakeAttribution is a rule-based attributor (stands in for the Python AttributionService).
type FakeAttribution struct {
	mu       sync.Mutex
	Reqs     []*aiv1.AttributionRequest
	Override func(r *aiv1.AttributionRequest, a *aiv1.Attribution)
	Err      error
}

var envRe = regexp.MustCompile(`(?i)ECONNREFUSED|ENOTFOUND|OOM|registry unavailable`)

func (f *FakeAttribution) Attribute(_ context.Context, r *aiv1.AttributionRequest) (*aiv1.Attribution, error) {
	f.mu.Lock()
	f.Reqs = append(f.Reqs, r)
	n := len(f.Reqs)
	f.mu.Unlock()
	if f.Err != nil {
		return nil, f.Err
	}
	a := &aiv1.Attribution{AttributionId: fmt.Sprintf("fa_%d", n), FailureClass: "UNKNOWN", Confidence: 0.9, DecidedBy: commonv1.DecidedBy_DECIDED_BY_RULE, RootCause: "unclassified", RecoveryKind: "escalate"}
	src := map[string][]map[string]any{}
	for _, c := range r.CheckResults {
		m := c.AsMap()
		s, _ := m["source"].(string)
		src[s] = append(src[s], m)
	}
	switch {
	case len(src["guard"]) > 0:
		k, _ := src["guard"][0]["kind"].(string)
		a.FailureClass, a.RootCause, a.RecoveryKind, a.RecoveryInstructions = "CODE_LOGIC", "completion blocked: "+k, "repair_code", "remove the blockers listed"
		for _, g := range src["guard"] {
			a.Signals = append(a.Signals, fmt.Sprint(g["kind"]))
		}
	case len(src["gates"]) > 0:
		var msgs []string
		for _, g := range src["gates"] {
			msgs = append(msgs, fmt.Sprint(g["message"]))
		}
		msg := strings.Join(msgs, " ")
		if envRe.MatchString(msg) {
			a.FailureClass, a.RootCause, a.RecoveryKind, a.Signals = "ENV", "package registry unreachable", "reset_env", []string{"infra_error"}
		} else {
			if len(msg) > 80 {
				msg = msg[:80]
			}
			a.FailureClass, a.RootCause, a.RecoveryKind, a.Signals = "CODE_LOGIC", msg, "repair_code", []string{"test_failed"}
		}
	case len(src["entropy"]) > 0:
		a.FailureClass, a.RootCause, a.RecoveryKind = "CODE_LOGIC", fmt.Sprintf("entropy: %v", src["entropy"][0]["dimension"]), "repair_code"
	case r.ErrorCode != "":
		if r.ErrorCode == "TIMEOUT" || r.ErrorCode == "UPSTREAM_TRANSIENT" {
			a.FailureClass, a.RecoveryKind = "TOOL", "fallback_backend"
		} else {
			a.FailureClass, a.RecoveryKind = "MODEL", "switch_model"
		}
		a.RootCause = r.ErrorText
	}
	a.RootCauseKey = a.FailureClass + ":" + strings.ToLower(a.RootCause)
	if f.Override != nil {
		f.Override(r, a)
	}
	return a, nil
}

// Classes returns attributed classes in order (requires Override not to mutate them).
func (f *FakeAttribution) Count() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.Reqs) }

// ---------------------------------------------------------------- orchestrator (delegation)

// FakeOrchestrator accepts delegations (unless Refuse is set) and reports the Status set by the test per delegation.
type FakeOrchestrator struct {
	mu        sync.Mutex
	Refuse    string
	Requests  []*orchestratorv1.DelegateTaskRequest
	Cancelled []string
	// Status per delegation id (default "running"); Polls counts GetDelegation calls.
	Status map[string]*orchestratorv1.Delegation
	Polls  int
	// OnPoll is called (unlocked) on every GetDelegation (tests finish children after N polls).
	OnPoll func(n int, f *FakeOrchestrator)
}

func (f *FakeOrchestrator) DelegateTask(_ context.Context, r *orchestratorv1.DelegateTaskRequest) (*orchestratorv1.DelegateTaskResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, x := range f.Requests {
		if x.IdempotencyKey == r.IdempotencyKey {
			return &orchestratorv1.DelegateTaskResponse{Accepted: true, DelegationId: fmt.Sprintf("dg_%d", i+1), ChildTaskId: fmt.Sprintf("child_%d", i+1), Depth: 1}, nil
		}
	}
	if f.Refuse != "" {
		return &orchestratorv1.DelegateTaskResponse{Accepted: false, Reason: f.Refuse}, nil
	}
	f.Requests = append(f.Requests, r)
	n := len(f.Requests)
	if f.Status == nil {
		f.Status = map[string]*orchestratorv1.Delegation{}
	}
	id := fmt.Sprintf("dg_%d", n)
	f.Status[id] = &orchestratorv1.Delegation{DelegationId: id, ChildTaskId: fmt.Sprintf("child_%d", n), Status: "running", Role: r.Role}
	return &orchestratorv1.DelegateTaskResponse{Accepted: true, DelegationId: id, ChildTaskId: fmt.Sprintf("child_%d", n), Depth: 1,
		Budget: r.GetChildContract().GetBudget()}, nil
}

// Finish sets a delegation's terminal status.
func (f *FakeOrchestrator) Finish(id, status, summary string, evidence ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if d := f.Status[id]; d != nil {
		d.Status, d.Summary, d.EvidenceIds = status, summary, evidence
	}
}

func (f *FakeOrchestrator) GetDelegation(_ context.Context, r *orchestratorv1.DelegationRef) (*orchestratorv1.Delegation, error) {
	f.mu.Lock()
	f.Polls++
	n, cb := f.Polls, f.OnPoll
	f.mu.Unlock()
	if cb != nil {
		cb(n, f)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	d := f.Status[r.DelegationId]
	if d == nil {
		return nil, fmt.Errorf("delegation %s not found", r.DelegationId)
	}
	return proto.Clone(d).(*orchestratorv1.Delegation), nil
}

func (f *FakeOrchestrator) CancelDelegation(_ context.Context, r *orchestratorv1.CancelDelegationRequest) (*orchestratorv1.Delegation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := r.GetRef().GetDelegationId()
	f.Cancelled = append(f.Cancelled, id)
	if d := f.Status[id]; d != nil && d.Status != "completed" && d.Status != "failed" {
		d.Status, d.Reason = "cancelled", r.Reason
	}
	if d := f.Status[id]; d != nil {
		return proto.Clone(d).(*orchestratorv1.Delegation), nil
	}
	return &orchestratorv1.Delegation{DelegationId: id, Status: "cancelled"}, nil
}
