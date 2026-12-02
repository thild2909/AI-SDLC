package activities

import (
	"encoding/json"
	"fmt"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/protobuf/types/known/structpb"
)

func scopePB(s model.Scope) *commonv1.TenantScope {
	principal := s.Principal
	if principal == "" {
		principal = model.OrchestratorPrincipal
	}
	return &commonv1.TenantScope{TenantId: s.TenantID, ProjectId: s.ProjectID, Principal: principal, Role: commonv1.AgentRole_AGENT_ROLE_ORCHESTRATOR}
}

func qaPB(xs []model.QA) []*aiv1.QA {
	out := make([]*aiv1.QA, 0, len(xs))
	for _, x := range xs {
		out = append(out, &aiv1.QA{QuestionId: x.QuestionID, Question: x.Question, Answer: x.Answer})
	}
	return out
}

func questionFromPB(q *aiv1.Question) model.Question {
	return model.Question{QuestionID: q.GetQuestionId(), Text: q.GetText(), Options: q.GetOptions(), Recommended: q.GetRecommended(), Dimension: q.GetDimension(), Blocking: q.GetBlocking(), Rationale: q.GetRationale()}
}

func questionPB(q model.Question) *aiv1.Question {
	return &aiv1.Question{QuestionId: q.QuestionID, Text: q.Text, Options: q.Options, Recommended: q.Recommended, Dimension: q.Dimension, Blocking: q.Blocking}
}

func acPB(a model.AcceptanceCriterion) *commonv1.AcceptanceCriterion {
	return &commonv1.AcceptanceCriterion{AcId: a.ID, Statement: a.Stmt, Given: a.Given, When: a.When, Then: a.Then, VerificationMethods: a.Methods, MinProofLevel: commonv1.ProofLevel(a.MinProof)}
}

func specFromPB(d *aiv1.SpecDraft, specID string, version int32) model.Spec {
	s := model.Spec{SpecID: specID, Version: version, Goal: d.GetGoal(), NonGoals: d.GetNonGoals(), Behaviors: d.GetBehaviorsEars(), Rules: d.GetRules(), Constraints: d.GetConstraints()}
	for _, a := range d.GetAcceptance() {
		s.Acceptance = append(s.Acceptance, model.AcceptanceCriterion{ID: a.GetAcId(), Stmt: a.GetStatement(), Given: a.GetGiven(), When: a.GetWhen(), Then: a.GetThen(), Methods: a.GetVerificationMethods(), MinProof: int32(a.GetMinProofLevel())})
	}
	for _, q := range d.GetOpenQuestions() {
		s.OpenQuestions = append(s.OpenQuestions, questionFromPB(q))
	}
	for _, r := range d.GetRequirements() {
		s.Requirements = append(s.Requirements, model.Requirement{ID: r.GetId(), Kind: r.GetKind(), Text: r.GetText(), Priority: r.GetPriority(), AcceptanceRefs: r.GetAcceptanceRefs(), Source: r.GetSource()})
	}
	return s
}

func specPB(s model.Spec) *aiv1.SpecDraft {
	d := &aiv1.SpecDraft{Goal: s.Goal, NonGoals: s.NonGoals, BehaviorsEars: s.Behaviors, Rules: s.Rules, Constraints: s.Constraints}
	for _, a := range s.Acceptance {
		d.Acceptance = append(d.Acceptance, acPB(a))
	}
	for _, q := range s.OpenQuestions {
		d.OpenQuestions = append(d.OpenQuestions, questionPB(q))
	}
	for _, r := range s.Requirements {
		d.Requirements = append(d.Requirements, &aiv1.Requirement{Id: r.ID, Kind: r.Kind, Text: r.Text, Priority: r.Priority, AcceptanceRefs: r.AcceptanceRefs, Source: r.Source})
	}
	return d
}

func roleName(r commonv1.AgentRole) string {
	n := r.String()
	const p = "AGENT_ROLE_"
	if len(n) > len(p) {
		return lower(n[len(p):])
	}
	return "unspecified"
}

func roleFromName(n string) commonv1.AgentRole {
	if v, ok := commonv1.AgentRole_value["AGENT_ROLE_"+upper(n)]; ok {
		return commonv1.AgentRole(v)
	}
	return commonv1.AgentRole_AGENT_ROLE_UNSPECIFIED
}

func planFromPB(p *aiv1.WorkPlan) domain.Plan {
	out := domain.Plan{ConsensusRequired: p.GetConsensusRequired(), ConsensusNotes: p.GetConsensusNotes(), PlanHash: p.GetPlanHash()}
	for _, t := range p.GetTasks() {
		out.Tasks = append(out.Tasks, domain.PlannedTask{
			ID: t.GetId(), Role: roleName(t.GetRole()), Title: t.GetTitle(), DependsOn: t.GetDependsOn(),
			SideEffect: domain.SideEffectFromProto(t.GetSideEffectClass()), AcceptanceRefs: t.GetAcceptanceRefs(),
			OwnershipPaths: t.GetOwnershipPaths(), OutputContract: t.GetOutputContract(), Budget: budgetFromPB(t.GetBudget()), Description: t.GetDescription(),
		})
	}
	return out
}

func planPB(p domain.Plan) *aiv1.WorkPlan {
	out := &aiv1.WorkPlan{ConsensusRequired: p.ConsensusRequired, ConsensusNotes: p.ConsensusNotes, PlanHash: p.PlanHash}
	for _, t := range p.Tasks {
		out.Tasks = append(out.Tasks, &aiv1.PlannedTask{
			Id: t.ID, Role: roleFromName(t.Role), Title: t.Title, DependsOn: t.DependsOn, SideEffectClass: domain.SideEffectProto(t.SideEffect),
			AcceptanceRefs: t.AcceptanceRefs, OwnershipPaths: t.OwnershipPaths, OutputContract: t.OutputContract, Budget: budgetPB(t.Budget), Description: t.Description,
		})
	}
	return out
}

func budgetFromPB(b *commonv1.Budget) *domain.Budget {
	if b == nil {
		return nil
	}
	return &domain.Budget{Tokens: b.GetTokens(), USD: b.GetUsd(), WallClockSec: b.GetWallClockSec(), ToolCalls: b.GetToolCalls(), RepairLoops: b.GetRepairLoops()}
}

func budgetPB(b *domain.Budget) *commonv1.Budget {
	if b == nil {
		return nil
	}
	return &commonv1.Budget{Tokens: b.Tokens, Usd: b.USD, WallClockSec: b.WallClockSec, ToolCalls: b.ToolCalls, RepairLoops: b.RepairLoops}
}

func snapshotFromPB(r *aiv1.GraphRun) model.GraphSnapshot {
	s := model.GraphSnapshot{ThreadID: r.GetThreadId(), Status: r.GetStatus(), InterruptReason: r.GetInterruptReason()}
	for _, n := range r.GetNodes() {
		s.Nodes = append(s.Nodes, model.GraphNode{TaskID: n.GetTaskId(), Status: n.GetStatus(), Outcome: n.GetOutcome(), EvidenceIDs: n.GetEvidenceIds(), SessionID: n.GetSessionId(),
			InboxItemID: n.GetInboxItemId(), InputKind: n.GetInputKind(), HeadCommit: n.GetHeadCommit(), DiffRef: n.GetDiffRef()})
	}
	return s
}

func proofName(p commonv1.ProofLevel) string {
	if p <= commonv1.ProofLevel_PROOF_LEVEL_UNSPECIFIED {
		return ""
	}
	return fmt.Sprintf("P%d", int(p)-1)
}

// toStruct converts any JSON-marshalable value into a structpb.Struct (object at the top level).
func toStruct(v any) (*structpb.Struct, error) {
	if v == nil {
		return &structpb.Struct{}, nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	m := map[string]any{}
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return structpb.NewStruct(m)
}

func lower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 32
		}
	}
	return string(b)
}

func upper(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'a' && c <= 'z' {
			b[i] = c - 32
		}
	}
	return string(b)
}
