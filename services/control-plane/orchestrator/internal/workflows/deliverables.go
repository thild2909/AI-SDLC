package workflows

import (
	"encoding/json"
	"fmt"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// SDLC deliverables as records (docs/superpowers/plans/2026-12-02-sdlc-deliverables.md). The orchestrator emits
// `deliverable.recorded` with the FULL structured source of a deliverable — discovery brief, spec, plan (work-item
// lifecycle) and PRD (project lifecycle) — at every risk tier; the platform stores it as a versioned record
// (work.deliverables) and derives the catalog deliverables from it. Best effort: an emission failure never fails the
// workflow (EmitEvent runs on bestEffortCtx).
//
// wil-deliverables (WorkItemLifecycle) / prj-deliverables (ProjectLifecycle): new EmitEvent activities, so every call
// site is guarded by workflow.GetVersion (the same change id returns the same version at every call of one run).
const (
	changeDeliverables     = "wil-deliverables"
	versionDeliverables    = workflow.Version(1)
	changePrjDeliverables  = "prj-deliverables"
	versionPrjDeliverables = workflow.Version(1)

	eventDeliverableRecorded = "deliverable.recorded"

	deliverableDiscoveryBrief = "discovery_brief"
	deliverableSpec           = "spec"
	deliverablePlan           = "plan"
	deliverablePRD            = "prd"

	deliverableDraft    = "draft"
	deliverableInReview = "in_review"
	deliverableApproved = "approved"
)

// jsonMap converts a JSON-marshalable value into a plain map[string]any (pure and deterministic: safe in workflow
// code). Payloads travel through the JSON data converter and toStruct (structpb), so only JSON shapes are kept.
func jsonMap(v any) map[string]any {
	m := map[string]any{}
	b, err := json.Marshal(v)
	if err != nil {
		return m
	}
	_ = json.Unmarshal(b, &m)
	return m
}

// deliverablePayload is the `deliverable.recorded` payload (eventVersion 1; the work item is on the envelope).
func deliverablePayload(source string, version int, status, producedBy string, data any) map[string]any {
	return map[string]any{"source": source, "version": version, "status": status, "produced_by": producedBy, "data": jsonMap(data)}
}

// specDeliverable is the spec record: the full model.Spec plus the clarification Q&A it was drafted from and its
// replay (G1) outcome.
type specDeliverable struct {
	model.Spec
	Answered    []model.QA `json:"answered"`
	ReplayScore float64    `json:"replay_score"`
	ReplayGaps  []string   `json:"replay_gaps,omitempty"`
	G1Passed    bool       `json:"g1_passed"`
	Tier        string     `json:"tier,omitempty"`
}

// planDeliverable is the plan record: the full domain.Plan (tasks, consensus) plus the platform plan id.
type planDeliverable struct {
	domain.Plan
	PlanID    string `json:"plan_id,omitempty"`
	PlanRound int    `json:"plan_round"`
	SpecID    string `json:"spec_id,omitempty"`
	SpecVer   int32  `json:"spec_version,omitempty"`
	Tier      string `json:"tier,omitempty"`
}

// briefDeliverable is the discovery record: the full brief object plus readiness.
type briefDeliverable struct {
	model.DiscoverOut
	Round int    `json:"round"`
	Tier  string `json:"tier,omitempty"`
}

// recordDeliverable emits `deliverable.recorded` for this work item (wil-deliverables, best effort).
func (s *lifecycle) recordDeliverable(ctx workflow.Context, source string, version int, status, producedBy string, data any) {
	if workflow.GetVersion(ctx, changeDeliverables, workflow.DefaultVersion, versionDeliverables) < versionDeliverables {
		return
	}
	s.emit(ctx, eventDeliverableRecorded, deliverablePayload(source, version, status, producedBy, data))
}

// reworkBase offsets the per-run brief / plan counters of a rework run (round × 100, as the spec version does), so a
// rework's records never overwrite — or inherit the approval of — the earlier rounds' records of the same work item.
func (s *lifecycle) reworkBase() int {
	if s.in.Rework != nil {
		return s.in.Rework.Round * 100
	}
	return 0
}

func (s *lifecycle) recordBriefDeliverable(ctx workflow.Context, d model.DiscoverOut, status string) {
	s.recordDeliverable(ctx, deliverableDiscoveryBrief, s.reworkBase()+s.discoveryVer, status, "product", briefDeliverable{DiscoverOut: d, Round: s.discoveryVer, Tier: string(s.tier)})
}

func (s *lifecycle) recordSpecDeliverable(ctx workflow.Context, status string, replay model.ReplayOut, g1Passed bool) {
	v := int(s.spec.Version)
	if v == 0 {
		v = int(s.specVer)
	}
	s.recordDeliverable(ctx, deliverableSpec, v, status, "product", specDeliverable{
		Spec: s.spec, Answered: append([]model.QA{}, s.answered...), ReplayScore: replay.Score, ReplayGaps: replay.Gaps, G1Passed: g1Passed, Tier: string(s.tier),
	})
}

func (s *lifecycle) recordPlanDeliverable(ctx workflow.Context, status string) {
	s.recordDeliverable(ctx, deliverablePlan, s.reworkBase()+s.planVer, status, "planner", planDeliverable{
		Plan: s.plan, PlanID: s.planID, PlanRound: s.planRound(), SpecID: s.spec.SpecID, SpecVer: s.spec.Version, Tier: string(s.tier),
	})
}

// prdDeliverable is the epic PRD record of a project run: the full spec (requirements, rules, behaviours, ACs,
// constraints, non-goals, open questions) plus the clarification Q&A and the assumptions taken.
type prdDeliverable struct {
	model.Spec
	Title       string     `json:"title,omitempty"`
	Request     string     `json:"request,omitempty"`
	Mode        string     `json:"mode,omitempty"`
	Answered    []model.QA `json:"answered"`
	Assumptions []string   `json:"assumptions,omitempty"`
}

// recordDeliverable emits `deliverable.recorded` for the epic work item of the project run (prj-deliverables). The
// project emit's idempotency key is per event type, so deliverables get a key per source/version/status.
func (p *project) recordDeliverable(ctx workflow.Context, source string, version int, status, producedBy string, data any) {
	if workflow.GetVersion(ctx, changePrjDeliverables, workflow.DefaultVersion, versionPrjDeliverables) < versionPrjDeliverables {
		return
	}
	key := fmt.Sprintf("%s:%s:%d:%s:%s", eventDeliverableRecorded, source, version, status, p.in.RunID)
	err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.EmitEvent, model.EventIn{TenantID: p.in.Scope.TenantID, ProjectID: p.in.Scope.ProjectID, WorkItemID: p.in.EpicWorkItemID,
		Type: eventDeliverableRecorded, Payload: deliverablePayload(source, version, status, producedBy, data), IdempotencyKey: key, CorrelationID: p.in.RunID}).Get(ctx, nil)
	if err != nil {
		workflow.GetLogger(ctx).Warn("deliverable emission failed (best effort)", "source", source, "error", err)
	}
}
