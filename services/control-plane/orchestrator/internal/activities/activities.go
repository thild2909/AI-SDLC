// Package activities implements the WorkItemLifecycle activities as gRPC clients of the AI (Python) and platform
// (TypeScript) services. Activities hold no workflow state; every call is idempotent or keyed so a Temporal retry is
// safe. Errors are classified (errors.go) into retryable / non-retryable ApplicationErrors.
package activities

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/deploy"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/activity"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/structpb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// Observer receives activity outcomes (metrics). Optional.
type Observer interface {
	ActivityDone(name string, errType string)
}

// Activities is registered on the worker; methods are the activity functions.
type Activities struct {
	C        Clients
	Now      func() time.Time
	Observer Observer
	// Drivers are the deployment-target drivers (nil ⇒ deploy.Default()).
	Drivers *deploy.Registry
	// Sleep overrides verification waits (tests); nil ⇒ real timers.
	Sleep func(ctx context.Context, d time.Duration) error
}

// New builds the activity set.
func New(c Clients, obs Observer) *Activities { return &Activities{C: c, Now: time.Now, Observer: obs} }

func (a *Activities) done(name string, err error) error {
	if a != nil && a.Observer != nil {
		a.Observer.ActivityDone(name, ErrorType(err))
	}
	return err
}

// AssessRisk → IntelligenceService.AssessRisk; the tier comes from the Decision Plane, the autonomy cap from code.
func (a *Activities) AssessRisk(ctx context.Context, in model.AssessRiskIn) (model.RiskOut, error) {
	req := &aiv1.AssessRiskRequest{Scope: scopePB(in.Scope), Title: in.Title, Description: in.Description, TouchedPaths: in.TouchedPaths}
	req.HumanOverride = a.humanTier(ctx, in)
	r, err := a.C.Intelligence.AssessRisk(ctx, req)
	if err != nil {
		return model.RiskOut{}, a.done("AssessRisk", Classify("AssessRisk", err))
	}
	tier := domain.TierFromProto(r.GetTier())
	out := model.RiskOut{
		Tier: tier, Autonomy: domain.AutonomyCap(tier, domain.AutonomyFromProto(r.GetMaxAutonomy())),
		DecidedBy: r.GetDecidedBy().String(), Reasons: r.GetReasons(),
	}
	if r.GetMaxAutonomy() == commonv1.AutonomyLevel_AUTONOMY_LEVEL_UNSPECIFIED {
		out.Autonomy = domain.Profile(tier).MaxAutonomy
	}
	return out, a.done("AssessRisk", nil)
}

// humanTier: a risk tier a HUMAN set on the platform work item (riskDecidedBy=human) is passed to the Decision Plane
// as `human_override`, so the platform record and the workflow agree on the tier (SubmitWorkItemRequest carries no tier).
// Best effort: platform unreachable / no human decision ⇒ "" (the Decision Plane decides).
func (a *Activities) humanTier(ctx context.Context, in model.AssessRiskIn) string {
	g, ok := a.C.Work.(interface {
		GetWorkItem(ctx context.Context, in *platformv1.WorkItemRef, opts ...grpc.CallOption) (*structpb.Struct, error)
	})
	if !ok || in.WorkItemID == "" {
		return ""
	}
	wi, err := g.GetWorkItem(ctx, &platformv1.WorkItemRef{TenantId: in.Scope.TenantID, WorkItemId: in.WorkItemID})
	if err != nil {
		return ""
	}
	m := wi.AsMap()
	if by, _ := m["riskDecidedBy"].(string); by != "human" {
		return ""
	}
	t, _ := m["riskTier"].(string)
	if len(t) == 2 && t[0] == 'T' && t[1] >= '0' && t[1] <= '4' {
		return t
	}
	return ""
}

// Clarify → IntelligenceService.Clarify (questions + ambiguity score).
func (a *Activities) Clarify(ctx context.Context, in model.ClarifyIn) (model.ClarifyOut, error) {
	r, err := a.C.Intelligence.Clarify(ctx, &aiv1.ClarifyRequest{Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, Request: in.Request, Answered: qaPB(in.Answered), Tier: in.Tier.Proto()})
	if err != nil {
		return model.ClarifyOut{}, a.done("Clarify", Classify("Clarify", err))
	}
	out := model.ClarifyOut{Ambiguity: r.GetAmbiguityScore(), Threshold: r.GetThreshold(), ReadyForSpec: r.GetReadyForSpec()}
	for _, q := range r.GetQuestions() {
		out.Questions = append(out.Questions, questionFromPB(q))
	}
	return out, a.done("Clarify", nil)
}

// Discover → IntelligenceService.Discover (product discovery brief; the G0 sign-off package).
func (a *Activities) Discover(ctx context.Context, in model.ClarifyIn) (model.DiscoverOut, error) {
	r, err := a.C.Intelligence.Discover(ctx, &aiv1.DiscoverRequest{Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, Request: in.Request, Answered: qaPB(in.Answered), Tier: in.Tier.Proto()})
	if err != nil {
		return model.DiscoverOut{}, a.done("Discover", Classify("Discover", err))
	}
	out := model.DiscoverOut{Ready: r.GetReady(), Phase: r.GetPhase(), Gaps: r.GetGaps(), RequiredTopics: r.GetRequiredTopics()}
	if r.GetBrief() != nil {
		out.Brief = r.GetBrief().AsMap()
	}
	return out, a.done("Discover", nil)
}

// AskQuestions → InboxService.Ask, one inbox item per question. AskRequest has no work_item_id: the work item id
// is carried in task_id with the "wi:" prefix for work-item level questions (contract gap, see README).
func (a *Activities) AskQuestions(ctx context.Context, in model.AskIn) ([]model.AskedQuestion, error) {
	target := in.TaskID
	if target == "" {
		target = "wi:" + in.WorkItemID
	}
	out := make([]model.AskedQuestion, 0, len(in.Questions))
	for _, q := range in.Questions {
		ref, err := a.C.Inbox.Ask(ctx, &platformv1.AskRequest{Scope: scopePB(in.Scope), TaskId: target, Question: q.Text, Options: q.Options, Recommended: q.Recommended, SlaMinutes: in.SLAMinutes, Context: questionContext(q)})
		if err != nil {
			return nil, a.done("AskQuestions", Classify("AskQuestions", err))
		}
		out = append(out, model.AskedQuestion{Question: q, InboxItemID: ref.GetInboxItemId()})
	}
	return out, a.done("AskQuestions", nil)
}

// DraftSpec → IntelligenceService.DraftSpec.
func (a *Activities) DraftSpec(ctx context.Context, in model.DraftSpecIn) (model.Spec, error) {
	r, err := a.C.Intelligence.DraftSpec(ctx, &aiv1.DraftSpecRequest{Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, Request: in.Request, Answered: qaPB(in.Answered), Tier: in.Tier.Proto()})
	if err != nil {
		return model.Spec{}, a.done("DraftSpec", Classify("DraftSpec", err))
	}
	return specFromPB(r, in.SpecID, in.Version), a.done("DraftSpec", nil)
}

// ReplaySpec → IntelligenceService.ReplaySpec (fresh-session replay test, G1 input).
func (a *Activities) ReplaySpec(ctx context.Context, in model.ReplayIn) (model.ReplayOut, error) {
	// work_item_id lets the intelligence service load the work item's context (requirement documents, parent goals)
	wi := in.WorkItemID
	if wi == "" {
		wi = strings.TrimPrefix(in.Spec.SpecID, "SPEC-")
		if wi == in.Spec.SpecID {
			wi = ""
		}
	}
	r, err := a.C.Intelligence.ReplaySpec(ctx, &aiv1.ReplaySpecRequest{Scope: scopePB(in.Scope), Spec: specPB(in.Spec), WorkItemId: wi})
	if err != nil {
		return model.ReplayOut{}, a.done("ReplaySpec", Classify("ReplaySpec", err))
	}
	return model.ReplayOut{Score: r.GetScore(), Gaps: r.GetGaps()}, a.done("ReplaySpec", nil)
}

// EvaluateSpecGate records the spec draft + replay result as evidence (EvidenceService.Record, bound by the platform
// to the work item) and asks the platform for the authoritative G1 verdict (EvidenceService.EvaluateGates).
func (a *Activities) EvaluateSpecGate(ctx context.Context, in model.SpecGateIn) (domain.GateSummary, error) {
	ev, err := toStruct(map[string]any{
		"kind": "spec_replay", "work_item_id": in.WorkItemID, "spec_id": in.Spec.SpecID, "spec_version": in.Spec.Version,
		"tier": string(in.Tier), "ambiguity_score": in.Ambiguity, "replay_score": in.Replay.Score, "replay_gaps": in.Replay.Gaps,
		"blocking_open_questions": len(in.Spec.BlockingOpenQuestions()), "acceptance": in.Spec.ACIDs(),
		"idempotency_key": fmt.Sprintf("spec_replay:%s:%s:%d", in.WorkItemID, in.Spec.SpecID, in.Spec.Version),
	})
	if err != nil {
		return domain.GateSummary{}, a.done("EvaluateSpecGate", AppError("EvaluateSpecGate", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	if _, err := a.C.Evidence.Record(ctx, &platformv1.RecordEvidenceRequest{Scope: scopePB(in.Scope), Evidence: ev}); err != nil {
		return domain.GateSummary{}, a.done("EvaluateSpecGate", Classify("EvaluateSpecGate.Record", err))
	}
	sum, err := a.evaluate(ctx, model.GatesIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Tier: in.Tier, Gates: []string{"G1"}})
	return sum, a.done("EvaluateSpecGate", err)
}

// RecordDiscoveryBrief records the discovery brief as `discovery_brief` evidence (EvidenceService.Record; the platform
// binds it to the work item as verification): gate G0 requires a recorded, ready brief (no open gaps on the tier's
// required topics) besides the human `discovery_signoff` approval (wil-g0-evaluation). Returns the evidence id.
func (a *Activities) RecordDiscoveryBrief(ctx context.Context, in model.DiscoveryEvidenceIn) (string, error) {
	gaps := in.Brief.Gaps
	if gaps == nil {
		gaps = []string{}
	}
	topics := in.Brief.RequiredTopics
	if topics == nil {
		topics = []string{}
	}
	ev, err := toStruct(map[string]any{
		"kind": "discovery_brief", "work_item_id": in.WorkItemID, "tier": string(in.Tier), "round": in.Round,
		"ready": in.Brief.Ready, "phase": in.Brief.Phase, "gaps": toAnySlice(gaps), "required_topics": toAnySlice(topics),
		"brief_topics":    toAnySlice(briefTopics(in.Brief.Brief)),
		"idempotency_key": fmt.Sprintf("discovery_brief:%s:%d", in.WorkItemID, in.Round),
	})
	if err != nil {
		return "", a.done("RecordDiscoveryBrief", AppError("RecordDiscoveryBrief", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	ref, err := a.C.Evidence.Record(ctx, &platformv1.RecordEvidenceRequest{Scope: scopePB(in.Scope), Evidence: ev})
	if err != nil {
		return "", a.done("RecordDiscoveryBrief", Classify("RecordDiscoveryBrief", err))
	}
	return ref.GetEvidenceId(), a.done("RecordDiscoveryBrief", nil)
}

func toAnySlice(xs []string) []any {
	out := make([]any, 0, len(xs))
	for _, x := range xs {
		out = append(out, x)
	}
	return out
}

// briefTopics lists the brief sections that carry content (sorted; the brief itself stays in the sign-off package).
func briefTopics(brief map[string]any) []string {
	out := make([]string, 0, len(brief))
	for k, v := range brief {
		switch x := v.(type) {
		case nil:
			continue
		case string:
			if strings.TrimSpace(x) == "" {
				continue
			}
		case []any:
			if len(x) == 0 {
				continue
			}
		case map[string]any:
			if len(x) == 0 {
				continue
			}
		}
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// RequestApproval → InboxService.RequestApproval (2-person rule for SE4 is enforced by the platform).
func (a *Activities) RequestApproval(ctx context.Context, in model.ApprovalIn) (string, error) {
	pkgMap := in.Package
	if _, ok := pkgMap["summary"]; !ok { // the approver reads a sentence, not the action id ("plan:wi-…")
		pkgMap = make(map[string]any, len(in.Package)+1)
		for k, v := range in.Package {
			pkgMap[k] = v
		}
		pkgMap["summary"] = approvalSummary(in.Action, string(in.SideEffect), in.Package)
	}
	pkg, err := toStruct(pkgMap)
	if err != nil {
		return "", a.done("RequestApproval", AppError("RequestApproval", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	ref, err := a.C.Inbox.RequestApproval(ctx, &platformv1.ApprovalRequest{
		Scope: scopePB(in.Scope), TaskId: in.TaskID, WorkItemId: in.WorkItemID, Action: in.Action,
		SideEffectClass: domain.SideEffectProto(in.SideEffect), Package: pkg, SlaMinutes: in.SLAMinutes,
	})
	if err != nil {
		return "", a.done("RequestApproval", Classify("RequestApproval", err))
	}
	return ref.GetInboxItemId(), a.done("RequestApproval", nil)
}

// Escalate → InboxService.Escalate.
// PublishResult → ResultPublisher (harness): merge the task heads into refs/heads/wi/<work item>, record the
// work-item workspace_diff evidence + change set. Not configured / nothing to publish ⇒ Published=false with a reason
// (never an error: result publishing must not block the lifecycle).
func (a *Activities) PublishResult(ctx context.Context, in model.PublishResultIn) (model.PublishResultOut, error) {
	if len(in.Heads) == 0 {
		return model.PublishResultOut{Reason: "no task produced a commit"}, a.done("PublishResult", nil)
	}
	if a.C.Results == nil {
		return model.PublishResultOut{Reason: "result publisher not configured (HarnessService.PublishResult)", NotConfigured: true}, a.done("PublishResult", nil)
	}
	out, err := a.C.Results.PublishResult(ctx, in)
	if err != nil {
		return model.PublishResultOut{}, a.done("PublishResult", Classify("PublishResult", err))
	}
	return out, a.done("PublishResult", nil)
}

func (a *Activities) Escalate(ctx context.Context, in model.EscalateIn) (string, error) {
	diag, err := toStruct(in.Diagnosis)
	if err != nil {
		return "", a.done("Escalate", AppError("Escalate", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	ref, err := a.C.Inbox.Escalate(ctx, &platformv1.EscalateRequest{Scope: scopePB(in.Scope), TaskId: in.TaskID, Reason: in.Reason, Diagnosis: diag})
	if err != nil {
		return "", a.done("Escalate", Classify("Escalate", err))
	}
	return ref.GetInboxItemId(), a.done("Escalate", nil)
}

// ReplanNotePrefix marks a spec constraint that carries re-planning context (PlanWorkIn.Notes).
const ReplanNotePrefix = "REPLAN CONTEXT: "

// PlanWork → IntelligenceService.PlanWork (contract-first task DAG; consensus for T3+).
func (a *Activities) PlanWork(ctx context.Context, in model.PlanWorkIn) (domain.Plan, error) {
	spec := specPB(in.Spec)
	if len(in.Notes) > 0 {
		spec.Constraints = append([]string{}, spec.Constraints...) // never alias the caller's slice
	}
	for _, n := range in.Notes { // re-planning context rides on the spec constraints (no notes field in PlanWorkRequest)
		spec.Constraints = append(spec.Constraints, ReplanNotePrefix+n)
	}
	r, err := a.C.Intelligence.PlanWork(ctx, &aiv1.PlanWorkRequest{Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, SpecId: in.Spec.SpecID, SpecVersion: in.Spec.Version, Spec: spec, Tier: in.Tier.Proto()})
	if err != nil {
		return domain.Plan{}, a.done("PlanWork", Classify("PlanWork", err))
	}
	return planFromPB(r), a.done("PlanWork", nil)
}

// UpsertPlan → WorkService.UpsertPlan. The descriptor is sealed by plan_hash; the platform may answer with a
// planned-id → task-id mapping (`task_ids`) and the plan id (`plan_id`).
func (a *Activities) UpsertPlan(ctx context.Context, in model.UpsertPlanIn) (model.UpsertPlanOut, error) {
	desc, err := toStruct(map[string]any{
		"work_item_id": in.WorkItemID, "tier": string(in.Tier), "spec_id": in.SpecID, "spec_version": in.SpecVer,
		"plan_hash": in.Plan.PlanHash, "consensus_required": in.Plan.ConsensusRequired, "consensus_notes": in.Plan.ConsensusNotes,
		"tasks": in.Plan.Tasks, "critic_findings": in.Findings, "temporal_workflow_id": activity.GetInfo(ctx).WorkflowExecution.ID, "plan_round": in.PlanRound,
	})
	if err != nil {
		return model.UpsertPlanOut{}, a.done("UpsertPlan", AppError("UpsertPlan", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	r, err := a.C.Work.UpsertPlan(ctx, &platformv1.UpsertPlanRequest{Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, Descriptor_: desc})
	if err != nil {
		return model.UpsertPlanOut{}, a.done("UpsertPlan", Classify("UpsertPlan", err))
	}
	out := model.UpsertPlanOut{TaskIDs: map[string]string{}}
	if v, ok := r.GetFields()["plan_id"]; ok {
		out.PlanID = v.GetStringValue()
	}
	if v, ok := r.GetFields()["task_ids"]; ok && v.GetStructValue() != nil {
		for k, x := range v.GetStructValue().GetFields() {
			if s := x.GetStringValue(); s != "" {
				out.TaskIDs[k] = s
			}
		}
	}
	return out, a.done("UpsertPlan", nil)
}

// TransitionWorkItem → WorkService.TransitionWorkItem (actor_kind=orchestrator).
func (a *Activities) TransitionWorkItem(ctx context.Context, in model.WorkItemTransitionIn) error {
	r, err := a.C.Work.TransitionWorkItem(ctx, &platformv1.WorkItemTransition{Ref: &platformv1.WorkItemRef{TenantId: in.TenantID, WorkItemId: in.WorkItemID}, To: in.To, ActorKind: model.OrchestratorActorKind, Reason: in.Reason})
	if err != nil {
		return a.done("TransitionWorkItem", Classify("TransitionWorkItem", err))
	}
	return a.done("TransitionWorkItem", FromResult("TransitionWorkItem", r))
}

// TransitionTask → WorkService.TransitionTask (actor_kind=orchestrator). Defense in depth for invariant 2:
// `completed` is refused locally without a gate summary hash, before any RPC.
func (a *Activities) TransitionTask(ctx context.Context, in model.TaskTransitionIn) error {
	if in.To == string(domain.TaskCompleted) && in.GateSummaryHash == "" {
		return a.done("TransitionTask", AppError("TransitionTask", commonv1.ErrorCode_ERROR_CODE_POLICY_DENY, "completed requires a passing gate summary hash", false, nil))
	}
	r, err := a.C.Work.TransitionTask(ctx, &platformv1.TaskTransition{
		TenantId: in.TenantID, TaskId: in.TaskID, To: in.To, ActorKind: model.OrchestratorActorKind, Reason: in.Reason,
		FencingToken: in.FencingToken, GateSummaryHash: in.GateSummaryHash,
	})
	if err != nil {
		return a.done("TransitionTask", Classify("TransitionTask", err))
	}
	return a.done("TransitionTask", FromResult("TransitionTask", r))
}

// ClaimTask → WorkService.ClaimTask (lease + fencing token).
func (a *Activities) ClaimTask(ctx context.Context, in model.ClaimIn) (model.Lease, error) {
	r, err := a.C.Work.ClaimTask(ctx, &platformv1.ClaimTaskRequest{TenantId: in.TenantID, TaskId: in.TaskID, Holder: in.Holder, TtlSec: in.TTLSec})
	if err != nil {
		return model.Lease{}, a.done("ClaimTask", Classify("ClaimTask", err))
	}
	return model.Lease{TaskID: in.TaskID, Granted: r.GetGranted(), FencingToken: r.GetFencingToken(), ExpiresAt: r.GetExpiresAt()}, a.done("ClaimTask", nil)
}

// EvaluateGates → EvidenceService.EvaluateGates; returns the summary for the workflow's independent check.
func (a *Activities) EvaluateGates(ctx context.Context, in model.GatesIn) (domain.GateSummary, error) {
	s, err := a.evaluate(ctx, in)
	return s, a.done("EvaluateGates", err)
}

func (a *Activities) evaluate(ctx context.Context, in model.GatesIn) (domain.GateSummary, error) {
	r, err := a.C.Evidence.EvaluateGates(ctx, &platformv1.GatesRequest{Scope: scopePB(in.Scope), TaskId: in.TaskID, WorkItemId: in.WorkItemID, Tier: in.Tier.Proto(), Gates: in.Gates})
	if err != nil {
		return domain.GateSummary{}, Classify("EvaluateGates", err)
	}
	out := domain.GateSummary{Required: in.Gates, AllPassed: r.GetAllPassed(), SummaryHash: r.GetSummaryHash()}
	for _, g := range r.GetGates() {
		out.Results = append(out.Results, domain.GateOutcome{Gate: g.GetGate(), Status: g.GetStatus(), ProofLevel: proofName(g.GetProofLevel()), Reasons: g.GetReasons(), EvidenceIDs: g.GetEvidenceIds()})
	}
	return out, nil
}

// StartGraph → AgentGraphService.RunFeatureGraph (starts or resumes the LangGraph thread of the work item).
func (a *Activities) StartGraph(ctx context.Context, in model.StartGraphIn) (model.GraphSnapshot, error) {
	acs := make([]*commonv1.AcceptanceCriterion, 0, len(in.Spec.Acceptance))
	for _, x := range in.Spec.Acceptance {
		acs = append(acs, acPB(x))
	}
	r, err := a.C.Graph.RunFeatureGraph(ctx, &aiv1.RunGraphRequest{
		Scope: scopePB(in.Scope), WorkItemId: in.WorkItemID, Plan: planPB(in.Plan), SpecId: in.Spec.SpecID, SpecVersion: in.Spec.Version,
		Acceptance: acs, RepoRef: in.RepoRef, BaseCommit: in.BaseCommit,
	})
	if err != nil {
		return model.GraphSnapshot{}, a.done("StartGraph", Classify("StartGraph", err))
	}
	return snapshotFromPB(r), a.done("StartGraph", nil)
}

// ResumeGraph → AgentGraphService.ResumeGraph with the orchestrator's decisions (leases, verdicts, answers, command).
func (a *Activities) ResumeGraph(ctx context.Context, in model.ResumeGraphIn) (model.GraphSnapshot, error) {
	input, err := toStruct(in.Input)
	if err != nil {
		return model.GraphSnapshot{}, a.done("ResumeGraph", AppError("ResumeGraph", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	r, err := a.C.Graph.ResumeGraph(ctx, &aiv1.ResumeGraphRequest{Ref: &aiv1.GraphRunRef{TenantId: in.TenantID, ThreadId: in.ThreadID}, Input: input})
	if err != nil {
		return model.GraphSnapshot{}, a.done("ResumeGraph", Classify("ResumeGraph", err))
	}
	return snapshotFromPB(r), a.done("ResumeGraph", nil)
}

// Consolidate → MemoryService.Consolidate (incremental consolidation after Done).
func (a *Activities) Consolidate(ctx context.Context, in model.ConsolidateIn) (model.ConsolidateOut, error) {
	r, err := a.C.Memory.Consolidate(ctx, &aiv1.ConsolidateRequest{Scope: scopePB(in.Scope), Mode: in.Mode})
	if err != nil {
		return model.ConsolidateOut{}, a.done("Consolidate", Classify("Consolidate", err))
	}
	return model.ConsolidateOut{JobID: r.GetJobId(), Patterns: r.GetPatterns(), SkillProposals: r.GetSkillProposals()}, a.done("Consolidate", nil)
}

// EmitEvent → EventService.Append (hash-chained event log + outbox → NATS). Idempotent by idempotency_key.
func (a *Activities) EmitEvent(ctx context.Context, in model.EventIn) error {
	payload, err := toStruct(in.Payload)
	if err != nil {
		return a.done("EmitEvent", AppError("EmitEvent", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	_, err = a.C.Events.Append(ctx, &commonv1.EventEnvelope{
		EventType: in.Type, EventVersion: 1, TenantId: in.TenantID, ProjectId: in.ProjectID, WorkItemId: in.WorkItemID, TaskId: in.TaskID,
		Actor: model.OrchestratorPrincipal, OccurredAt: timestamppb.New(a.now()), CorrelationId: in.CorrelationID, IdempotencyKey: in.IdempotencyKey, Payload: payload,
	})
	return a.done("EmitEvent", Classify("EmitEvent", err))
}

func (a *Activities) now() time.Time {
	if a.Now != nil {
		return a.Now()
	}
	return time.Now()
}
