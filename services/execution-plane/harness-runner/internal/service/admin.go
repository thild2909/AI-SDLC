// HarnessAdminService (operator console "Harness", docs/06 §9): tenant-scoped read models over the session registry,
// the hash-chained journal (state), checkpoints, the replay decision trace, the live sandbox manager and the hook
// registry, plus one operator action — ResumeFromCheckpoint — which only records a resume request that the normal
// pause/resume path honours (Service.Resume). Nothing here executes agent work or bypasses attestation.
package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/replay"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/types/known/structpb"
)

// Admin implements HarnessAdminService on top of a Service.
type Admin struct {
	harnessv1.UnimplementedHarnessAdminServiceServer
	S *Service
}

// NewAdmin wraps the service.
func NewAdmin(s *Service) *Admin { return &Admin{S: s} }

// Loop phases (docs/06 §5.1).
const (
	PhIdle      = "idle"
	PhObserve   = "observe"
	PhReason    = "reason"
	PhAct       = "act"
	PhVerify    = "verify"
	PhAttribute = "attribute"
	PhRecover   = "recover"
	PhDone      = "done"
)

const (
	defaultPage = 50
	maxPage     = 200
	maxStrLen   = 2000
)

func ts(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}

// ================================================================ ListSessions

func (a *Admin) ListSessions(ctx context.Context, req *harnessv1.ListSessionsRequest) (*harnessv1.ListSessionsResponse, error) {
	if req.GetTenantId() == "" {
		return nil, gerr(herr.New(herr.BadInput, "tenant_id is required"))
	}
	size := int(req.PageSize)
	if size <= 0 {
		size = defaultPage
	}
	if size > maxPage {
		size = maxPage
	}
	off, err := decodePageToken(req.PageToken)
	if err != nil {
		return nil, gerr(err)
	}
	for _, st := range req.States {
		if !knownState[st] {
			return nil, gerr(herr.New(herr.BadInput, "unknown session state %q", st))
		}
	}
	role, err := roleEnumName(req.AgentRole)
	if err != nil {
		return nil, gerr(err)
	}
	recs, err := a.S.Store.ListSessions(ctx, req.TenantId, state.SessionFilter{States: req.States, TaskID: req.TaskId, WorkItemID: req.WorkItemId, Role: role,
		Adapter: req.Adapter, Limit: size + 1, Offset: off})
	if err != nil {
		return nil, gerr(err)
	}
	out := &harnessv1.ListSessionsResponse{}
	if len(recs) > size {
		recs = recs[:size]
		out.NextPageToken = encodePageToken(off + size)
	}
	for _, sr := range recs {
		out.Sessions = append(out.Sessions, a.summary(ctx, sr, nil))
	}
	return out, nil
}

var knownState = map[string]bool{StQueued: true, StProvisioning: true, StRunning: true, StPausing: true, StPaused: true, StReady: true, StEscalated: true,
	StRefused: true, StFailed: true, StCancelled: true}

func encodePageToken(off int) string {
	return base64.RawURLEncoding.EncodeToString([]byte("o:" + strconv.Itoa(off)))
}

func decodePageToken(tok string) (int, error) {
	if tok == "" {
		return 0, nil
	}
	b, err := base64.RawURLEncoding.DecodeString(tok)
	if err != nil || !strings.HasPrefix(string(b), "o:") {
		return 0, herr.New(herr.BadInput, "invalid page_token")
	}
	n, err := strconv.Atoi(strings.TrimPrefix(string(b), "o:"))
	if err != nil || n < 0 {
		return 0, herr.New(herr.BadInput, "invalid page_token")
	}
	return n, nil
}

// roleEnumName maps "developer" / "AGENT_ROLE_DEVELOPER" to the enum name stored in the contract JSON.
func roleEnumName(r string) (string, error) {
	if r == "" {
		return "", nil
	}
	name := strings.ToUpper(r)
	if !strings.HasPrefix(name, "AGENT_ROLE_") {
		name = "AGENT_ROLE_" + name
	}
	if _, ok := commonv1.AgentRole_value[name]; !ok || name == "AGENT_ROLE_UNSPECIFIED" {
		return "", herr.New(herr.BadInput, "unknown agent role %q", r)
	}
	return name, nil
}

func shortEnum(v, prefix string) string { return strings.ToLower(strings.TrimPrefix(v, prefix)) }

func decodeContract(raw json.RawMessage) *commonv1.TaskContract {
	var c commonv1.TaskContract
	if len(raw) > 0 {
		_ = protojson.Unmarshal(raw, &c)
	}
	return &c
}

// live returns the in-process record of a session of this runner (nil when it is not loaded here).
func (a *Admin) live(tenant, id string) *rec {
	a.S.mu.Lock()
	defer a.S.mu.Unlock()
	r, ok := a.S.sessions[id]
	if !ok || r.tenant != tenant {
		return nil
	}
	return r
}

// summary builds a SessionSummary; journal-derived extras (turn, phase) are filled when a journal is supplied.
func (a *Admin) summary(ctx context.Context, sr state.SessionRecord, tl *timeline) *harnessv1.SessionSummary {
	c := decodeContract(sr.Contract)
	out := &harnessv1.SessionSummary{SessionId: sr.SessionID, TaskId: sr.TaskID, WorkItemId: sr.WorkItemID, ProjectId: c.GetScope().GetProjectId(), State: sr.State,
		Adapter: sr.Adapter, SandboxProfile: sr.SandboxProfile, AgentRole: shortEnum(c.GetRole().String(), "AGENT_ROLE_"), RiskTier: strings.TrimPrefix(c.GetRiskTier().String(), "RISK_TIER_"),
		FencingToken: sr.FencingToken, LastCheckpointId: sr.LastCheckpointID, RunnerId: sr.RunnerID, CreatedAt: ts(sr.CreatedAt), UpdatedAt: ts(sr.UpdatedAt),
		AgentRunId: sr.AgentRunID, Goal: clip(c.GetGoal(), 300), Limit: c.GetBudget()}
	if len(sr.Outcome) > 0 {
		var o harnessv1.TaskOutcome
		if protojson.Unmarshal(sr.Outcome, &o) == nil {
			out.Outcome, out.OutcomeReason, out.Spent = shortEnum(o.Outcome.String(), "OUTCOME_"), clip(o.Reason, 500), o.Usage
			if o.Usage != nil {
				out.RepairLoops = o.Usage.RepairLoops
			}
		}
	}
	if r := a.live(sr.TenantID, sr.SessionID); r != nil {
		r.mu.Lock()
		out.Live = r.running
		out.State, out.FencingToken, out.Turn, out.RepairLoops = r.state, r.token, int32(r.turn), int32(r.attempts)
		if r.lastCP != "" {
			out.LastCheckpointId = r.lastCP
		}
		if r.running || out.Spent == nil {
			u := r.usage
			out.Spent = &commonv1.Budget{Tokens: u.Tokens, Usd: u.USD, WallClockSec: int32(u.WallClockSec), ToolCalls: int32(u.ToolCalls), RepairLoops: int32(r.attempts)}
		}
		r.mu.Unlock()
	}
	switch {
	case tl != nil:
		out.LoopPhase = tl.phaseFor(out.State)
		if tl.lastTurn > int(out.Turn) {
			out.Turn = int32(tl.lastTurn)
		}
	default:
		out.LoopPhase = statePhase(out.State, "")
	}
	return out
}

// statePhase: queued/provisioning ⇒ idle, terminal ⇒ done, otherwise the last journal phase.
func statePhase(st, last string) string {
	switch {
	case st == StQueued || st == StProvisioning:
		return PhIdle
	case terminal[st]:
		return PhDone
	case last == "":
		return PhObserve
	}
	return last
}

// ================================================================ GetSession

func (a *Admin) loadSession(ctx context.Context, ref *harnessv1.SessionRef) (*state.SessionRecord, error) {
	if ref == nil || ref.TenantId == "" || ref.SessionId == "" {
		return nil, herr.New(herr.BadInput, "session ref with tenant_id and session_id is required")
	}
	sr, err := a.S.Store.GetSession(ctx, ref.TenantId, ref.SessionId)
	if err != nil {
		return nil, err
	}
	if sr == nil {
		// a session only known in memory (store write failed) is still tenant-checked
		if r := a.live(ref.TenantId, ref.SessionId); r != nil {
			r.mu.Lock()
			cj, _ := protojson.Marshal(r.contract)
			x := state.SessionRecord{SessionID: r.id, TenantID: r.tenant, TaskID: r.task, WorkItemID: r.workItem, IdempotencyKey: r.idem, FencingToken: r.token, State: r.state,
				Adapter: r.adapter, SandboxProfile: string(r.profile), Contract: cj, ContractHash: r.contract.GetContractHash(), LastCheckpointID: r.lastCP, RunnerID: a.S.O.RunnerID, CreatedAt: r.createdAt}
			r.mu.Unlock()
			return &x, nil
		}
		return nil, herr.New(herr.NotFound, "session %s not found", ref.SessionId)
	}
	if sr.TenantID != ref.TenantId {
		return nil, herr.New(herr.NotFound, "session %s not found", ref.SessionId)
	}
	return sr, nil
}

// GetSession assembles the operator view of one session.
func (a *Admin) GetSession(ctx context.Context, ref *harnessv1.SessionRef) (*harnessv1.SessionDetail, error) {
	sr, err := a.loadSession(ctx, ref)
	if err != nil {
		return nil, gerr(err)
	}
	all, err := a.S.Store.ReadJournal(ctx, sr.TenantID, sr.TaskID, 0)
	if err != nil {
		return nil, gerr(err)
	}
	runs := runsOfSession(all, sr.SessionID)
	if sr.AgentRunID != "" {
		runs[sr.AgentRunID] = true
	}
	var mine []state.JournalEntry
	for _, e := range all {
		if runs[e.AgentRunID] {
			mine = append(mine, e)
		}
	}
	tools := map[string]state.ToolInvocation{}
	for run := range runs {
		inv, err := a.S.Store.ListToolInvocations(ctx, sr.TenantID, run)
		if err != nil {
			return nil, gerr(err)
		}
		for _, t := range inv {
			tools[strings.TrimPrefix(t.ToolCallID, run+":")] = t
		}
	}
	tl := buildTimeline(mine, tools)
	c := decodeContract(sr.Contract)
	d := &harnessv1.SessionDetail{Summary: a.summary(ctx, *sr, tl), Contract: contractSummary(c), Steps: tl.steps, Attributions: tl.attributions, Entropy: tl.entropy,
		Interventions: tl.interventions, Lifecycle: tl.lifecycle, DecisionTrace: replay.DecisionTrace(mine)}
	d.LoopPhase = d.Summary.LoopPhase
	ok, broken := state.VerifyChain(all)
	d.Journal = &harnessv1.JournalIntegrity{Entries: int64(len(all)), ChainValid: ok, BrokenAtSeq: broken}
	if n := len(all); n > 0 {
		d.Journal.HeadHash = all[n-1].EntryHash
	}
	cps, err := a.checkpoints(ctx, sr, runs)
	if err != nil {
		return nil, gerr(err)
	}
	d.Checkpoints = cps
	d.Budget = a.budgetMeter(ctx, sr, c, d.Summary, tl)
	d.Sandbox = a.sandboxInfo(sr, tl)
	rrs, err := a.S.Store.ListResumeRequests(ctx, sr.TenantID, sr.SessionID)
	if err != nil {
		return nil, gerr(err)
	}
	for _, r := range rrs {
		d.ResumeRequests = append(d.ResumeRequests, resumePB(r))
	}
	if len(sr.Outcome) > 0 {
		var o harnessv1.TaskOutcome
		if protojson.Unmarshal(sr.Outcome, &o) == nil {
			d.Outcome = &o
		}
	}
	if r := a.live(sr.TenantID, sr.SessionID); r != nil {
		r.mu.Lock()
		if r.outcome != nil {
			d.Outcome = r.outcome
		}
		r.mu.Unlock()
	}
	return d, nil
}

// runsOfSession = agent runs whose session.started names this session (the task journal is shared by every session
// of the task, e.g. a retry with a new idempotency key).
func runsOfSession(all []state.JournalEntry, sessionID string) map[string]bool {
	runs := map[string]bool{}
	for _, e := range all {
		if e.Kind == state.KSessionStarted {
			if m := e.Map(); m["session_id"] == sessionID {
				runs[e.AgentRunID] = true
			}
		}
	}
	return runs
}

func contractSummary(c *commonv1.TaskContract) *harnessv1.ContractSummary {
	out := &harnessv1.ContractSummary{TaskId: c.GetTaskId(), WorkItemId: c.GetWorkItemId(), ProjectId: c.GetScope().GetProjectId(), AgentRole: shortEnum(c.GetRole().String(), "AGENT_ROLE_"),
		Goal: c.GetGoal(), RiskTier: strings.TrimPrefix(c.GetRiskTier().String(), "RISK_TIER_"), Autonomy: strings.TrimPrefix(c.GetAutonomy().String(), "AUTONOMY_LEVEL_"),
		ContractHash: c.GetContractHash(), SpecId: c.GetSpecId(), SpecVersion: c.GetSpecVersion(), RequiredChecks: c.GetRequiredChecks(), OwnershipPaths: c.GetOwnershipPaths(),
		ProtectedPaths: c.GetProtectedPaths(), AllowedCapabilities: c.GetAllowedCapabilities(), ForbiddenActions: c.GetForbiddenActions(), MemoryProfile: c.GetMemoryProfile(),
		ContextProfile: c.GetContextProfile(), RepoRef: c.GetRepoRef(), BaseCommit: c.GetBaseCommit(), EscalationSlaMinutes: c.GetEscalationSlaMinutes(), Budget: c.GetBudget(),
		NonGoals: c.GetNonGoals()}
	for _, ac := range c.GetAcceptance() {
		out.AcceptanceIds = append(out.AcceptanceIds, ac.GetAcId())
	}
	return out
}

// ---------------------------------------------------------------- checkpoints

// ListCheckpoints returns the session's checkpoints, oldest first, marking which one a resume would use.
func (a *Admin) ListCheckpoints(ctx context.Context, ref *harnessv1.SessionRef) (*harnessv1.ListCheckpointsResponse, error) {
	sr, err := a.loadSession(ctx, ref)
	if err != nil {
		return nil, gerr(err)
	}
	all, err := a.S.Store.ReadJournal(ctx, sr.TenantID, sr.TaskID, 0)
	if err != nil {
		return nil, gerr(err)
	}
	runs := runsOfSession(all, sr.SessionID)
	if sr.AgentRunID != "" {
		runs[sr.AgentRunID] = true
	}
	cps, err := a.checkpoints(ctx, sr, runs)
	if err != nil {
		return nil, gerr(err)
	}
	return &harnessv1.ListCheckpointsResponse{Checkpoints: cps}, nil
}

func (a *Admin) sessionState(sr *state.SessionRecord) string {
	if r := a.live(sr.TenantID, sr.SessionID); r != nil {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.state
	}
	return sr.State
}

func (a *Admin) checkpoints(ctx context.Context, sr *state.SessionRecord, runs map[string]bool) ([]*harnessv1.CheckpointInfo, error) {
	list, err := a.S.Store.ListCheckpoints(ctx, sr.TenantID, sr.TaskID)
	if err != nil {
		return nil, err
	}
	latest, err := a.S.Store.LatestCheckpoint(ctx, sr.TenantID, sr.TaskID)
	if err != nil {
		return nil, err
	}
	st := a.sessionState(sr)
	var out []*harnessv1.CheckpointInfo
	for _, cp := range list {
		if !runs[cp.AgentRunID] {
			continue
		}
		ci := &harnessv1.CheckpointInfo{CheckpointId: cp.CheckpointID, Kind: cp.Kind, Sequence: int32(cp.Sequence), JournalSeq: cp.JournalSeq, WorkspaceFingerprint: cp.WorkspaceFingerprint,
			FencingToken: cp.FencingToken, AgentRunId: cp.AgentRunID, CreatedAt: ts(cp.CreatedAt), Latest: latest != nil && latest.CheckpointID == cp.CheckpointID}
		switch {
		case !ci.Latest:
			ci.NotResumableReason = "not the latest checkpoint: resuming from it would replay side effects recorded after it"
		case !resumable[st]:
			ci.NotResumableReason = fmt.Sprintf("session is %s; only paused or escalated sessions can be resumed", st)
		default:
			ci.Resumable = true
		}
		out = append(out, ci)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Sequence < out[j].Sequence })
	return out, nil
}

// ---------------------------------------------------------------- budget

func pctOf(used, limit float64) float64 {
	if limit <= 0 {
		return 0
	}
	return used / limit * 100
}

func dim(name string, used, limit float64, askPct float64) *harnessv1.BudgetDimension {
	d := &harnessv1.BudgetDimension{Name: name, Used: used, Limit: limit, Pct: pctOf(used, limit)}
	switch {
	case limit <= 0:
		d.Status = "unlimited"
	case d.Pct >= 100:
		d.Status = "exhausted"
	case d.Pct >= askPct:
		d.Status = "ask"
	default:
		d.Status = "ok"
	}
	return d
}

// budgetMeter: consumed vs limit per dimension. Limits come from the latest checkpointed budget state (it includes
// approved extensions), else the contract; usage from the live loop, the outcome, or the latest checkpoint.
func (a *Admin) budgetMeter(ctx context.Context, sr *state.SessionRecord, c *commonv1.TaskContract, sum *harnessv1.SessionSummary, tl *timeline) *harnessv1.BudgetMeter {
	cb := c.GetBudget()
	lim := loop.BudgetLimits{Tokens: cb.GetTokens(), USD: cb.GetUsd(), ToolCalls: int64(cb.GetToolCalls()), WallClockSec: int64(cb.GetWallClockSec())}
	var use loop.BudgetUsage
	if cp, err := a.S.Store.LatestCheckpoint(ctx, sr.TenantID, sr.TaskID); err == nil && cp != nil {
		var st loop.LoopState
		if json.Unmarshal(cp.State, &st) == nil {
			if st.Budget.Limits != (loop.BudgetLimits{}) {
				lim = st.Budget.Limits
			}
			use = st.Budget.Usage
		}
	}
	if s := sum.GetSpent(); s != nil && (s.Tokens > 0 || s.Usd > 0 || s.ToolCalls > 0 || s.WallClockSec > 0) {
		use = loop.BudgetUsage{Tokens: s.Tokens, USD: s.Usd, ToolCalls: int64(s.ToolCalls), WallClockSec: int64(s.WallClockSec)}
	}
	if tl != nil && use.Tokens == 0 && tl.tokens > 0 {
		use.Tokens, use.USD = tl.tokens, tl.usd
	}
	maxTurns := a.S.O.Breakers.MaxTurns
	if maxTurns == 0 {
		maxTurns = loop.DefaultBreakers.MaxTurns
	}
	const ask = 80
	return &harnessv1.BudgetMeter{Dimensions: []*harnessv1.BudgetDimension{
		dim("tokens", float64(use.Tokens), float64(lim.Tokens), ask),
		dim("usd", use.USD, lim.USD, ask),
		dim("wall_clock_sec", float64(use.WallClockSec), float64(lim.WallClockSec), ask),
		dim("tool_calls", float64(use.ToolCalls), float64(lim.ToolCalls), ask),
		dim("steps", float64(sum.GetTurn()), float64(maxTurns), ask),
		dim("repair_loops", float64(sum.GetRepairLoops()), float64(cb.GetRepairLoops()), 100),
	}}
}

// ---------------------------------------------------------------- sandbox

func (a *Admin) credentialProxy(p sandbox.Profile) string {
	if p.NetworkMode != "proxy" {
		return "not_required"
	}
	if a.S.O.EgressProxyURL == "" {
		return "missing"
	}
	return "configured"
}

func attestationPB(att *sandbox.Attestation, problems []string) *harnessv1.AttestationInfo {
	if att == nil {
		return nil
	}
	ai := &harnessv1.AttestationInfo{AttestationId: att.AttestationID, Digest: att.Digest, Signed: att.Signature != "", IssuedAt: ts(att.IssuedAt), ExpiresAt: ts(att.ExpiresAt),
		PolicyBundleHash: att.PolicyBundleHash, Kernel: att.Kernel, Verified: len(problems) == 0, Problems: problems, ProfileHash: att.ProfileHash}
	if i := strings.Index(att.Signature, ":"); i > 0 {
		ai.SignatureKeyId = att.Signature[:i]
	}
	return ai
}

func (a *Admin) sandboxInfo(sr *state.SessionRecord, tl *timeline) *harnessv1.SandboxInfo {
	prof := sandbox.Profiles[sandbox.ProfileID(sr.SandboxProfile)]
	img := a.S.O.Images[sandbox.ProfileID(sr.SandboxProfile)]
	out := &harnessv1.SandboxInfo{ProfileId: sr.SandboxProfile, ImageRef: img.Ref, ImageDigest: img.Digest, MinIsolation: string(prof.MinIsolation), NetworkMode: prof.NetworkMode,
		EgressAllow: prof.Egress, CredentialProxy: a.credentialProxy(prof), Cpus: prof.CPUs, MemoryMb: prof.MemoryMB, TtlSec: int64(prof.TTL / time.Second),
		ReadOnlyWorkspace: prof.ReadOnlyWorkspace, SideEffects: prof.SideEffects, Source: "journal", Status: "none"}
	if d := a.S.Sandbox.Driver(); d != nil {
		out.Driver, out.Isolation = d.Name(), string(d.Isolation())
	}
	if r := a.live(sr.TenantID, sr.SessionID); r != nil {
		r.mu.Lock()
		id, att := r.sandboxID, r.att
		r.mu.Unlock()
		if box, ok := a.S.Sandbox.Get(id); ok && id != "" {
			out.SandboxId, out.Driver, out.Isolation, out.EgressAllow = box.SandboxID, box.Driver, string(box.Isolation), box.EgressRules
			out.ImageRef, out.ImageDigest, out.Status, out.Source = box.Image.Ref, box.Image.Digest, string(box.Status), "live"
			out.Live = box.Status != sandbox.StatusDestroyed
			var problems []string
			if err := a.S.Sandbox.Verify(id); err != nil {
				problems = []string{err.Error()}
			}
			if box.Attestation != nil {
				att = box.Attestation
			}
			out.Attestation = attestationPB(att, problems)
			return out
		}
		if att != nil {
			out.Attestation = attestationPB(att, []string{"sandbox no longer live (destroyed after the session ended or paused)"})
			out.Isolation, out.ImageDigest, out.Driver = string(att.Isolation), att.ImageDigest, att.Driver
			out.Status = "destroyed"
			return out
		}
	}
	if tl != nil && tl.attestationDigest != "" {
		out.Attestation = &harnessv1.AttestationInfo{Digest: tl.attestationDigest, Problems: []string{"recorded in the journal; the sandbox is not live on this runner"}}
		out.Status = "destroyed"
	}
	return out
}

// ================================================================ ResumeFromCheckpoint

func resumePB(r state.ResumeRequest) *harnessv1.ResumeRequestRecord {
	out := &harnessv1.ResumeRequestRecord{RequestId: r.RequestID, SessionId: r.SessionID, TaskId: r.TaskID, CheckpointId: r.CheckpointID, RequestedBy: r.RequestedBy,
		Reason: r.Reason, Status: r.Status, HonouredFencingToken: r.HonouredFencingToken, CreatedAt: ts(r.CreatedAt), Note: r.Note}
	if r.ResolvedAt != nil {
		out.ResolvedAt = ts(*r.ResolvedAt)
	}
	return out
}

// ResumeFromCheckpoint records an operator resume request for the session's latest checkpoint. It never executes
// anything itself: the request is honoured by Service.Resume (the lease holder's next resume, which re-provisions and
// re-attests the sandbox), or right away when the caller supplies a strictly higher fencing token.
func (a *Admin) ResumeFromCheckpoint(ctx context.Context, req *harnessv1.ResumeFromCheckpointRequest) (*harnessv1.ResumeRequestRecord, error) {
	s := a.S
	if strings.TrimSpace(req.GetActor()) == "" || strings.TrimSpace(req.GetReason()) == "" {
		return nil, gerr(herr.New(herr.BadInput, "actor and reason are required"))
	}
	if req.GetCheckpointId() == "" {
		return nil, gerr(herr.New(herr.BadInput, "checkpoint_id is required"))
	}
	sr, err := a.loadSession(ctx, req.GetSession())
	if err != nil {
		return nil, gerr(err)
	}
	st := a.sessionState(sr)
	if terminal[st] {
		return nil, gerr(herr.New(herr.Conflict, "session is %s and cannot be resumed", st))
	}
	cp, err := s.Store.GetCheckpoint(ctx, sr.TenantID, req.CheckpointId)
	if err != nil {
		return nil, gerr(err)
	}
	if cp == nil || cp.TaskID != sr.TaskID {
		return nil, gerr(herr.New(herr.NotFound, "checkpoint %s not found for session %s", req.CheckpointId, sr.SessionID))
	}
	latest, err := s.Store.LatestCheckpoint(ctx, sr.TenantID, sr.TaskID)
	if err != nil {
		return nil, gerr(err)
	}
	if latest == nil || latest.CheckpointID != cp.CheckpointID {
		return nil, gerr(herr.New(herr.Conflict, "checkpoint %s is not the latest: resuming from an older checkpoint would replay side effects", cp.CheckpointID))
	}
	// Invariant: no attested sandbox ⇒ no execution. Refuse a request this runner could never honour.
	if err := s.Sandbox.CanProvision(sandbox.ProfileID(sr.SandboxProfile), s.O.Images[sandbox.ProfileID(sr.SandboxProfile)], false); err != nil {
		return nil, gerr(herr.Wrap(herr.SandboxNotAttested, err, "resume refused: no attested sandbox can be provisioned for profile %s", sr.SandboxProfile))
	}
	existing, err := s.Store.ListResumeRequests(ctx, sr.TenantID, sr.SessionID)
	if err != nil {
		return nil, gerr(err)
	}
	now := state.NormTime(s.Now())
	for _, x := range existing {
		if x.Status == state.RRPending {
			// a newer operator request supersedes the pending one (one pending request per session)
			x.Status, x.ResolvedAt, x.Note = state.RRSuperseded, &now, "superseded by a newer resume request from "+req.Actor
			if err := s.Store.SaveResumeRequest(ctx, x); err != nil {
				return nil, gerr(err)
			}
		}
	}
	rr := state.ResumeRequest{RequestID: "rr_" + randHex(8), TenantID: sr.TenantID, SessionID: sr.SessionID, TaskID: sr.TaskID, CheckpointID: cp.CheckpointID,
		RequestedBy: req.Actor, Reason: clip(req.Reason, 2000), Status: state.RRPending, CreatedAt: now}
	if err := s.Store.SaveResumeRequest(ctx, rr); err != nil {
		return nil, gerr(err)
	}
	if r := a.live(sr.TenantID, sr.SessionID); r != nil {
		r.bus.publish("resume.requested", map[string]any{"request_id": rr.RequestID, "checkpoint_id": rr.CheckpointID, "actor": rr.RequestedBy}, s.Now())
	}
	s.Metrics.Interventions.WithLabelValues("resume_request").Inc()
	if req.FencingToken > 0 {
		// the caller holds a fresh lease: honour right away through the normal Resume path
		if _, err := s.Resume(ctx, &harnessv1.ResumeRequest{Session: req.Session, CheckpointId: cp.CheckpointID, FencingToken: req.FencingToken}); err != nil {
			return nil, err
		}
		rs, _ := s.Store.ListResumeRequests(ctx, sr.TenantID, sr.SessionID)
		for _, x := range rs {
			if x.RequestID == rr.RequestID {
				return resumePB(x), nil
			}
		}
	}
	return resumePB(rr), nil
}

// honourResumeRequest is called by Service.Resume: a pending operator request for this session is honoured when the
// resume targets its checkpoint (or "latest"); otherwise it is superseded. Returns the checkpoint to resume from.
func (s *Service) honourResumeRequest(ctx context.Context, r *rec, checkpointID string, token int64) string {
	reqs, err := s.Store.ListResumeRequests(ctx, r.tenant, r.id)
	if err != nil {
		s.Log.Warn("resume requests unavailable", "err", err, "session", r.id)
		return checkpointID
	}
	now := state.NormTime(s.Now())
	for _, x := range reqs {
		if x.Status != state.RRPending {
			continue
		}
		latest, _ := s.Store.LatestCheckpoint(ctx, r.tenant, r.task)
		switch {
		case latest == nil || latest.CheckpointID != x.CheckpointID:
			x.Status, x.Note = state.RRSuperseded, "a newer checkpoint exists; resumed from the latest instead"
		case checkpointID != "" && checkpointID != x.CheckpointID:
			x.Status, x.Note = state.RRSuperseded, "resume targeted checkpoint "+checkpointID
		default:
			x.Status, x.HonouredFencingToken, x.Note = state.RRHonoured, token, "honoured by Resume"
			checkpointID = x.CheckpointID
		}
		x.ResolvedAt = &now
		if err := s.Store.SaveResumeRequest(ctx, x); err != nil {
			s.Log.Warn("resume request update failed", "err", err, "request", x.RequestID)
		}
		r.bus.publish("resume."+x.Status, map[string]any{"request_id": x.RequestID, "checkpoint_id": x.CheckpointID, "fencing_token": token}, s.Now())
	}
	return checkpointID
}

// ================================================================ GetRunnerHealth

func (a *Admin) GetRunnerHealth(ctx context.Context, req *harnessv1.RunnerHealthRequest) (*harnessv1.RunnerHealth, error) {
	if req.GetTenantId() == "" {
		return nil, gerr(herr.New(herr.BadInput, "tenant_id is required"))
	}
	s := a.S
	out := &harnessv1.RunnerHealth{RunnerId: s.O.RunnerID, HarnessVersion: s.O.HarnessVersion, Draining: s.draining.Load(), MaxSessions: int32(s.O.MaxSessions),
		Backlog: s.Backlog(), TenantSessionsByState: map[string]int32{}, DefaultAdapter: s.O.DefaultAdapter, PolicyBundleHash: s.O.PolicyBundleHash,
		StartedAt: ts(s.started), UptimeSec: int64(s.Now().Sub(s.started) / time.Second), Store: storeKind(s.Store)}
	out.Adapters = []string{"claude-code", "codex"}
	if s.O.AllowMock {
		out.Adapters = append(out.Adapters, "mock")
	}
	out.ActiveSessions = int32(len(s.slots))
	out.FreeSlots = int32(s.O.MaxSessions) - out.ActiveSessions
	s.mu.Lock()
	for _, r := range s.sessions {
		r.mu.Lock()
		if r.tenant == req.TenantId { // other tenants' sessions only count towards capacity, never listed
			out.TenantSessionsByState[r.state]++
		}
		r.mu.Unlock()
	}
	s.mu.Unlock()
	if d := s.Sandbox.Driver(); d != nil {
		kctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		kernel := d.Kernel(kctx)
		cancel()
		di := &harnessv1.DriverInfo{Name: d.Name(), Isolation: string(d.Isolation()), Kernel: kernel, Healthy: kernel != "" && !s.draining.Load()}
		for _, i := range s.Sandbox.AllowedIsolation() {
			di.AllowedIsolation = append(di.AllowedIsolation, string(i))
		}
		switch {
		case strings.HasPrefix(d.Name(), "k8s-job"):
			di.Healthy, di.Detail = false, "Kubernetes Job driver is a documented stub: it fails closed (PLATFORM_BLOCKED)"
		case d.Isolation() == sandbox.IsolationNone:
			di.Detail = "unisolated local driver (dev only)"
		case s.Sandbox.WeakerIsolationAllowed():
			di.Detail = "weaker isolation than a profile's minimum is accepted (dev flag)"
		}
		if s.draining.Load() {
			di.Detail = strings.TrimPrefix(di.Detail+"; runner is draining", "; ")
		}
		out.Drivers = append(out.Drivers, di)
	}
	ids := make([]string, 0, len(sandbox.Profiles))
	for id := range sandbox.Profiles {
		ids = append(ids, string(id))
	}
	sort.Strings(ids)
	for _, id := range ids {
		p := sandbox.Profiles[sandbox.ProfileID(id)]
		img, pinned := s.O.Images[p.ID]
		pi := &harnessv1.SandboxProfileInfo{ProfileId: id, ImagePinned: pinned && sandbox.ImageDigestRe.MatchString(img.Digest), ImageDigest: img.Digest,
			MinIsolation: string(p.MinIsolation), NetworkMode: p.NetworkMode}
		if err := s.Sandbox.CanProvision(p.ID, img, p.RequiresApprovalToken); err != nil {
			pi.Detail = err.Error()
		} else {
			pi.Attestable = true
			if p.RequiresApprovalToken {
				pi.Detail = "requires a verified deploy approval token per session"
			}
		}
		out.Profiles = append(out.Profiles, pi)
	}
	if s.Hooks != nil && s.Hooks.Registry != nil {
		regs, digest := s.Hooks.Registry.Manifest()
		out.HooksManifestDigest, out.HookProfile = digest, string(s.Hooks.Profile)
		for _, h := range regs {
			hi := &harnessv1.HookInfo{Id: h.ID, Version: h.Version, FailMode: string(h.FailMode), Profile: string(h.Profile), Protected: h.Protected, Owner: h.Owner,
				Disabled: s.Hooks.Disabled[h.ID] && !h.Protected}
			for _, e := range h.Events {
				hi.Events = append(hi.Events, string(e))
			}
			out.Hooks = append(out.Hooks, hi)
		}
	}
	return out, nil
}

func storeKind(st state.Store) string {
	switch st.(type) {
	case *state.PgStore:
		return "postgres"
	case *state.MemStore:
		return "memory"
	}
	return "custom"
}


// ================================================================ timeline (journal → loop steps)

type timeline struct {
	steps             []*harnessv1.LoopStep
	lifecycle         []*harnessv1.StepEvent
	attributions      []*harnessv1.FailureAttribution
	entropy           []*harnessv1.EntropyAudit
	interventions     []*harnessv1.InterventionEntry
	lastPhase         string
	lastTurn          int
	tokens            int64
	usd               float64
	attestationDigest string
}

func (t *timeline) phaseFor(st string) string { return statePhase(st, t.lastPhase) }

// PhaseOf maps a journal entry to its loop phase (docs/06 §5.1); "" = no phase change.
func PhaseOf(kind string, p map[string]any) string {
	switch kind {
	case state.KSessionStarted, state.KSessionResumed, state.KMemoryRetrieved, state.KCheckpointCreated, state.KTurnCompleted, state.KHumanAnswered, state.KSteerReceived:
		return PhObserve
	case state.KExecutorEvent:
		ev, _ := p["event"].(map[string]any)
		switch ev["type"] {
		case "tool_call_request", "tool_call_complete", "file_write":
			return PhAct
		}
		return PhReason
	case state.KSteerSent:
		if p["source"] == "recovery" {
			return PhRecover
		}
		return PhObserve
	case state.KHookDispatched, state.KGuardAnalyzed, state.KToolDenied, state.KToolCompleted, state.KSideEffectStarted, state.KSideEffectCommit, state.KNativeBreach:
		return PhAct
	case state.KPolicyDecided:
		if p["phase"] == "REQUEST" {
			return PhRecover
		}
		return PhAct
	case state.KHumanAsked:
		if p["kind"] == "budget_extension" {
			return PhRecover
		}
		return PhAct
	case state.KCompletionClaimed, state.KCompletionReject, state.KEntropyReported, state.KGatesEvaluated, state.KEvidenceRecorded:
		return PhVerify
	case state.KFailureAttributed:
		return PhAttribute
	case state.KRecoveryPlanned, state.KRecoveryApplied, state.KBreakerTripped, state.KBudgetThreshold, state.KEscalated:
		return PhRecover
	case state.KResult:
		return PhDone
	}
	return ""
}

func astr(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case nil:
		return ""
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(x)
	}
	b, _ := json.Marshal(v)
	return string(b)
}

func num(v any) float64 { f, _ := v.(float64); return f }

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…[truncated]"
}

// clipAny bounds strings (tool args/results are untrusted data shown as text; never instructions).
func clipAny(v any, depth int) any {
	switch x := v.(type) {
	case string:
		return clip(x, maxStrLen)
	case map[string]any:
		if depth > 6 {
			return "…"
		}
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = clipAny(e, depth+1)
		}
		return out
	case []any:
		if depth > 6 {
			return "…"
		}
		n := len(x)
		if n > 50 {
			n = 50
		}
		out := make([]any, 0, n)
		for _, e := range x[:n] {
			out = append(out, clipAny(e, depth+1))
		}
		return out
	}
	return v
}

func toPB(v any) *structpb.Struct {
	if v == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(b, &m) != nil {
		// non-object values are wrapped
		var x any
		if json.Unmarshal(b, &x) != nil {
			return nil
		}
		m = map[string]any{"value": x}
	}
	st, err := structpb.NewStruct(clipAny(m, 0).(map[string]any))
	if err != nil {
		return nil
	}
	return st
}

func summarize(kind string, p map[string]any) string {
	switch kind {
	case state.KSessionStarted:
		return fmt.Sprintf("session started · adapter %s · model %s", astr(p["adapter"]), astr(p["model"]))
	case state.KSessionResumed:
		return fmt.Sprintf("resumed from %s checkpoint %s (token %s)", astr(p["checkpoint_kind"]), astr(p["checkpoint_id"]), astr(p["fencing_token"]))
	case state.KCheckpointCreated:
		return fmt.Sprintf("%s checkpoint %s", astr(p["kind"]), astr(p["checkpoint_id"]))
	case state.KTurnCompleted:
		return fmt.Sprintf("turn %s completed · %s tool results", astr(p["turn"]), astr(p["tool_results"]))
	case state.KMemoryRetrieved:
		if p["error"] != nil {
			return "memory retrieval failed: " + astr(p["error"])
		}
		return fmt.Sprintf("memory retrieved at %s", astr(p["at"]))
	case state.KCompletionClaimed:
		return "completion claimed: " + clip(astr(p["summary"]), 200)
	case state.KCompletionReject:
		return "completion rejected: " + clip(astr(p["blockers"]), 300)
	case state.KEntropyReported:
		return fmt.Sprintf("entropy score %s · blocking %s · within thresholds %s", astr(p["score"]), astr(p["blocking"]), astr(p["within_thresholds"]))
	case state.KGatesEvaluated:
		return fmt.Sprintf("gates passed=%s", astr(p["passed"]))
	case state.KEvidenceRecorded:
		return fmt.Sprintf("evidence %s recorded (%s)", astr(p["evidence_id"]), astr(p["kind"]))
	case state.KFailureAttributed:
		if p["error"] != nil {
			return "attribution unavailable: " + astr(p["error"])
		}
		return fmt.Sprintf("%s (confidence %s): %s", astr(p["class"]), astr(p["confidence"]), clip(astr(p["root_cause"]), 200))
	case state.KRecoveryPlanned:
		return fmt.Sprintf("recovery planned: %s%s", astr(p["kind"]), map[bool]string{true: " → escalate", false: ""}[p["escalate"] == true])
	case state.KRecoveryApplied:
		return "recovery applied: " + astr(p["kind"])
	case state.KBreakerTripped:
		return fmt.Sprintf("breaker %s: %s", astr(p["kind"]), astr(p["reason"]))
	case state.KBudgetThreshold:
		return fmt.Sprintf("budget %s on %s", astr(p["kind"]), astr(p["dimension"]))
	case state.KEscalated:
		return fmt.Sprintf("escalated (%s): %s", astr(p["kind"]), clip(astr(p["reason"]), 200))
	case state.KResult:
		return fmt.Sprintf("result %s: %s", astr(p["outcome"]), clip(astr(p["reason"]), 200))
	case state.KHumanAsked:
		return fmt.Sprintf("human asked (%s) · inbox %s", astr(p["kind"]), astr(p["inbox_item_id"]))
	case state.KHumanAnswered:
		return fmt.Sprintf("human answered (%s): %s", astr(p["kind"]), astr(p["status"]))
	case state.KSteerSent:
		return "steering delivered (" + astr(p["source"]) + ")"
	case state.KIntervention:
		return fmt.Sprintf("intervention %s by %s (%s)", astr(p["type"]), astr(p["actor"]), astr(p["reason_code"]))
	case state.KPolicyDecided:
		d, _ := p["decision"].(map[string]any)
		return fmt.Sprintf("policy %s %s: %s", astr(p["phase"]), astr(d["verdict"]), clip(astr(d["reason"]), 200))
	case state.KHookDispatched:
		return fmt.Sprintf("hook %s → %s", astr(p["event"]), astr(p["verdict"]))
	case state.KNativeBreach:
		return "hook coverage breach: " + astr(p["reason"])
	case state.KExecutorEvent:
		ev, _ := p["event"].(map[string]any)
		t := astr(ev["type"])
		switch t {
		case "text", "reasoning":
			return t + ": " + clip(astr(ev["delta"]), 200)
		case "error":
			return fmt.Sprintf("executor error %s: %s", astr(ev["code"]), clip(astr(ev["message"]), 200))
		case "usage":
			return fmt.Sprintf("usage in %s out %s usd %s", astr(ev["tokens_in"]), astr(ev["tokens_out"]), astr(ev["usd"]))
		case "needs_input":
			return "needs input: " + clip(astr(ev["question"]), 200)
		}
		return t
	}
	return kind
}

// lifecycleKinds always go to the lifecycle list (not to a turn).
var lifecycleKinds = map[string]bool{state.KSessionStarted: true, state.KSessionResumed: true, state.KResult: true}

// buildTimeline groups journal entries into loop steps (one per turn) with their tool calls; the harness acts on the
// calls of a turn in request order, so decision entries without a call id (hooks) belong to the next call completed.
func buildTimeline(entries []state.JournalEntry, invocations map[string]state.ToolInvocation) *timeline {
	tl := &timeline{}
	byTurn := map[int]*harnessv1.LoopStep{}
	type callState struct {
		step  *harnessv1.ToolCallStep
		first time.Time
	}
	calls := map[string]*callState{}
	var queue []string // requested, not yet completed (act order)
	var hookBuf []string
	cur, seen := 0, false // cur = raw executor turn index (0-based); steps show it 1-based
	var lastAttr *harnessv1.FailureAttribution
	stepOf := func(turn int, at time.Time) *harnessv1.LoopStep {
		s, ok := byTurn[turn]
		if !ok {
			s = &harnessv1.LoopStep{Turn: int32(turn + 1), StartedAt: ts(at)}
			byTurn[turn] = s
			tl.steps = append(tl.steps, s)
		}
		return s
	}
	callFor := func(id string) *callState {
		id = strings.TrimPrefix(id, "native:")
		if id == "" && len(queue) > 0 {
			id = queue[0]
		}
		return calls[id]
	}
	touch := func(cs *callState, at time.Time) {
		if cs != nil && cs.first.IsZero() {
			cs.first = at
		}
		if cs != nil && len(hookBuf) > 0 {
			cs.step.HookReasons = append(cs.step.HookReasons, hookBuf...)
			hookBuf = nil
		}
	}
	for _, e := range entries {
		p := e.Map()
		if ph := PhaseOf(e.Kind, p); ph != "" {
			tl.lastPhase = ph
		}
		ev := &harnessv1.StepEvent{Seq: e.Seq, Kind: e.Kind, Phase: PhaseOf(e.Kind, p), At: ts(e.At), Summary: summarize(e.Kind, p)}
		switch e.Kind {
		case state.KSessionStarted:
			if d := astr(p["attestation_digest"]); d != "" {
				tl.attestationDigest = d
			}
		case state.KSessionResumed:
			if d := astr(p["attestation_digest"]); d != "" {
				tl.attestationDigest = d
			}
		case state.KExecutorEvent:
			cur, seen = int(num(p["turn"])), true
			if cur+1 > tl.lastTurn {
				tl.lastTurn = cur + 1
			}
			st := stepOf(cur, e.At)
			xe, _ := p["event"].(map[string]any)
			switch astr(xe["type"]) {
			case "tool_call_request":
				id := astr(xe["call_id"])
				tc := &harnessv1.ToolCallStep{CallId: id, Capability: astr(xe["capability"]), Status: "pending", RequestedAt: ts(e.At), Args: toPB(xe["args"])}
				calls[id] = &callState{step: tc}
				queue = append(queue, id)
				st.ToolCalls = append(st.ToolCalls, tc)
				continue
			case "tool_call_complete":
				if cs := calls[astr(xe["call_id"])]; cs != nil {
					cs.step.Native = true
					if cs.step.Status == "pending" {
						cs.step.Status = firstNonEmpty(astr(xe["status"]), "ok")
						cs.step.Result = toPB(xe["output"])
						cs.step.CompletedAt = ts(e.At)
					}
				}
				continue
			case "usage":
				st.TokensIn += int64(num(xe["tokens_in"]))
				st.TokensOut += int64(num(xe["tokens_out"]))
				st.Usd += num(xe["usd"])
				tl.tokens += int64(num(xe["tokens_in"]) + num(xe["tokens_out"]))
				tl.usd += num(xe["usd"])
				continue
			case "text":
				if len(st.Text) < maxStrLen {
					st.Text = clip(st.Text+astr(xe["delta"]), maxStrLen)
				}
				continue
			case "turn_complete", "reasoning":
				continue
			}
			st.Events = append(st.Events, ev)
			continue
		case state.KHookDispatched:
			if len(queue) > 0 && (p["event"] == "tool.before" || p["event"] == "file.before_write") {
				if rs, ok := p["reasons"].([]any); ok {
					for _, r := range rs {
						hookBuf = append(hookBuf, astr(r))
					}
				}
				if p["blocked_by"] != nil && astr(p["blocked_by"]) != "" {
					hookBuf = append(hookBuf, "blocked by "+astr(p["blocked_by"]))
				}
				continue
			}
		case state.KGuardAnalyzed:
			if cs := callFor(astr(p["approval_key"])); cs != nil {
				touch(cs, e.At)
				cs.step.GuardVerdict = astr(p["verdict"])
				if se := astr(p["side_effect_class"]); se != "" {
					cs.step.SideEffectClass = se
				}
				continue
			}
		case state.KPolicyDecided:
			if p["phase"] == "TOOL_CALL" {
				key := astr(p["approval_key"])
				if key == "" {
					key = astr(p["call_id"])
				}
				if cs := callFor(key); cs != nil {
					touch(cs, e.At)
					if d, ok := p["decision"].(map[string]any); ok {
						cs.step.Verdict, cs.step.PolicyReason, cs.step.PolicyDecisionId = astr(d["verdict"]), clip(astr(d["reason"]), 500), astr(d["decision_id"])
						if dp, ok := d["deciding_policies"].([]any); ok {
							for _, x := range dp {
								cs.step.DecidingPolicies = append(cs.step.DecidingPolicies, astr(x))
							}
						}
					} else {
						cs.step.Verdict, cs.step.PolicyReason = astr(p["verdict"]), clip(astr(p["reason"]), 500)
					}
					if p["native"] == true {
						cs.step.Native = true
					}
					continue
				}
			}
		case state.KSideEffectStarted:
			if cs := calls[astr(p["call_id"])]; cs != nil {
				touch(cs, e.At)
				cs.step.SideEffect, cs.step.IdempotencyKey = true, astr(p["idempotency_key"])
				continue
			}
		case state.KToolCompleted, state.KToolDenied, state.KSideEffectCommit:
			id := astr(p["call_id"])
			if cs := calls[id]; cs != nil {
				touch(cs, e.At)
				tc := cs.step
				tc.ToolId, tc.Backend = astr(p["tool_id"]), astr(p["backend"])
				if se := astr(p["side_effect_class"]); se != "" {
					tc.SideEffectClass = se
				}
				if k := astr(p["idempotency_key"]); k != "" {
					tc.IdempotencyKey = k
				}
				if e.Kind == state.KSideEffectCommit {
					tc.SideEffect = true
				}
				if pid := astr(p["policy_decision_id"]); pid != "" {
					tc.PolicyDecisionId = pid
				}
				res, _ := p["result"].(map[string]any)
				tc.Status = firstNonEmpty(astr(res["status"]), map[bool]string{true: "denied", false: "ok"}[e.Kind == state.KToolDenied])
				tc.ErrorCode, tc.Message = firstNonEmpty(astr(res["error_code"]), astr(p["code"])), clip(firstNonEmpty(astr(res["message"]), astr(p["reason"])), 500)
				tc.Result = toPB(res["output"])
				tc.CompletedAt = ts(e.At)
				start := cs.first
				if start.IsZero() {
					start = e.At
				}
				if rq, err := time.Parse(time.RFC3339Nano, tc.RequestedAt); err == nil && rq.Before(start) {
					start = rq
				}
				tc.DurationMs = e.At.Sub(start).Milliseconds()
				if inv, ok := invocations[id]; ok {
					tc.LatencyMs = int64(inv.LatencyMs)
					if tc.PolicyDecisionId == "" {
						tc.PolicyDecisionId = inv.PolicyDecisionID
					}
					if tc.ToolId == "" {
						tc.ToolId = inv.ToolID
					}
				}
				for i, q := range queue {
					if q == id {
						queue = append(queue[:i], queue[i+1:]...)
						break
					}
				}
				continue
			}
		case state.KTurnCompleted:
			if st, ok := byTurn[int(num(p["turn"]))]; ok {
				st.EndedAt, st.WorkspaceFingerprint = ts(e.At), astr(p["fingerprint"])
				if s0, err := time.Parse(time.RFC3339Nano, st.StartedAt); err == nil {
					st.DurationMs = e.At.Sub(s0).Milliseconds()
				}
			}
			queue, hookBuf = nil, nil
		case state.KFailureAttributed:
			a := &harnessv1.FailureAttribution{AttributionId: astr(p["attribution_id"]), FailureClass: astr(p["class"]), Confidence: num(p["confidence"]), RootCause: clip(astr(p["root_cause"]), 1000),
				RootCauseKey: astr(p["root_cause_key"]), RecoveryKind: astr(p["recovery_kind"]), At: ts(e.At), Seq: e.Seq, Error: astr(p["error"])}
			tl.attributions = append(tl.attributions, a)
			lastAttr = a
		case state.KRecoveryPlanned:
			if lastAttr != nil && lastAttr.RecoveryPlanned == "" {
				lastAttr.RecoveryPlanned, lastAttr.Escalated = astr(p["kind"]), p["escalate"] == true
			}
		case state.KEntropyReported:
			tl.entropy = append(tl.entropy, &harnessv1.EntropyAudit{EvidenceId: astr(p["evidence_id"]), Score: num(p["score"]), Blocking: int32(num(p["blocking"])),
				Warnings: int32(num(p["warnings"])), WithinThresholds: p["within_thresholds"] == true, At: ts(e.At), Seq: e.Seq})
		case state.KIntervention:
			tl.interventions = append(tl.interventions, &harnessv1.InterventionEntry{Type: astr(p["type"]), Actor: astr(p["actor"]), ReasonCode: astr(p["reason_code"]), At: ts(e.At), Seq: e.Seq})
		}
		ev.Data = toPB(p)
		if !seen || lifecycleKinds[e.Kind] {
			tl.lifecycle = append(tl.lifecycle, ev)
		} else {
			st := stepOf(cur, e.At)
			st.Events = append(st.Events, ev)
		}
	}
	sort.SliceStable(tl.steps, func(i, j int) bool { return tl.steps[i].Turn < tl.steps[j].Turn })
	return tl
}
