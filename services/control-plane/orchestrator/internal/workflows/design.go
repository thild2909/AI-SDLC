package workflows

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// Design review (wil-design-review; SDLC stages 3–4). From T2 the output of a design task — the architect's
// interface contract (contract-first) or the designer's UI/UX spec — is held for a human review (tech lead /
// designer / product owner) once its gates passed and BEFORE it completes: builders depend on design tasks, so no
// builder starts on an unreviewed design. Approved ⇒ the task completes; changes requested ⇒ the task goes back to
// needs_fix with the reviewer's comment as guidance for the revised design.
const (
	changeDesignReview  = "wil-design-review"
	versionDesignReview = workflow.Version(1)
	designReviewAction  = "design_review"
)

// isDesignTask: a designer (UI spec) or database (data model) task, or an architect task that produces an output
// contract.
func isDesignTask(pt domain.PlannedTask) bool {
	return pt.Role == "designer" || pt.Role == "database" || (pt.Role == "architect" && pt.OutputContract != "")
}

// isStageDesignTask (wil-stage-gates): the design tasks of stages 3–4 the requester approves — the design tasks above
// plus the threat model (security design, T-threat).
func isStageDesignTask(pt domain.PlannedTask) bool {
	return isDesignTask(pt) || domain.IsThreatModelTask(pt.Role, pt.ID)
}

// isDocumentTask (wil-docs-review): a writer of a documentation-only plan (role docs, node T-<nn>-docs). Its documents
// pass the harness's documentation checks (G3) AND the requester's review before the task completes, at every tier.
func isDocumentTask(pt domain.PlannedTask) bool {
	return pt.Role == "docs" && docsTaskID.MatchString(pt.ID)
}

var docsTaskID = regexp.MustCompile(`^T-\d{2}-docs$`)

// designStage: 4 for the UI/UX design, 3 for the architecture, data model and security design, 5 (development) for
// the documents of a documentation-only work item.
func designStage(pt domain.PlannedTask) int {
	switch {
	case pt.Role == "designer":
		return 4
	case isDocumentTask(pt):
		return 5
	}
	return 3
}

// designKind names what the reviewer is asked to approve.
func designKind(pt domain.PlannedTask) string {
	switch pt.Role {
	case "designer":
		return "UI/UX design"
	case "database":
		return "data model"
	case "security":
		return "security design (threat model)"
	case "docs":
		return "documents"
	}
	return "interface contract"
}

// designChecklist: what the review package asks the reviewer to check explicitly. A data model must say per migration
// whether it is backward compatible; a migration that is not carries rollback steps (the harness rejects a data model
// without them and records the breaking migrations in the task's harness_completion evidence) and the backend builders
// must implement them.
func designChecklist(pt domain.PlannedTask) []string {
	if pt.Role != "database" {
		return nil
	}
	return []string{
		"migration safety: every migration states backward_compatible; check the breaking migrations listed in the harness_completion evidence",
		"every migration that is not backward compatible has ordered rollback steps and a deploy order",
		"tenant-scoped entities keep tenant_id + row-level security; PII fields name retention and deletion",
	}
}

// designReview returns "" when the design may complete (approved, or no review needed), else the requested changes.
func (s *lifecycle) designReview(ctx workflow.Context, t *domain.TaskState, sum domain.GateSummary, evidence []string) (string, error) {
	pt, ok := s.plan.Task(t.ID)
	if !ok {
		return "", nil
	}
	switch {
	case isDocumentTask(pt):
		if workflow.GetVersion(ctx, changeDocsReview, workflow.DefaultVersion, versionDocsReview) < versionDocsReview {
			return "", nil
		}
	case s.stageGates():
		if !isStageDesignTask(pt) {
			return "", nil
		}
	case !isDesignTask(pt) || !s.tier.AtLeast(domain.T2):
		return "", nil
	}
	if workflow.GetVersion(ctx, changeDesignReview, workflow.DefaultVersion, versionDesignReview) < versionDesignReview {
		return "", nil
	}
	kind := designKind(pt)
	payload := map[string]any{
		"tier": string(s.tier), "kind": kind, "task_id": t.PlatformID, "title": pt.Title, "role": pt.Role,
		"output_contract": pt.OutputContract, "acceptance_refs": pt.AcceptanceRefs, "evidence_ids": evidence,
		"gate_summary_hash": sum.SummaryHash, "plan_hash": s.plan.PlanHash,
	}
	if cl := designChecklist(pt); len(cl) > 0 {
		payload["checklist"] = cl
	}
	inbox, err := s.requestApproval(ctx, designReviewAction+":"+t.PlatformID, "SE0", t.PlatformID, s.stagePackage(designStage(pt), payload))
	if err != nil {
		return "", err
	}
	p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "design review "+t.ID)
	if err != nil {
		return "", err
	}
	s.emit(ctx, "design.reviewed", map[string]any{"task_id": t.PlatformID, "kind": kind, "decision": p.Decision(), "by": p.Actor, "comment": p.Str("comment"), "inbox_item_id": inbox})
	if p.Decision() == "approved" {
		return "", nil
	}
	if s.stageGates() {
		s.changeRequest(ctx, designStage(pt), p)
	}
	comment := strings.TrimSpace(p.Str("comment"))
	if comment == "" {
		comment = "changes requested"
	}
	return fmt.Sprintf("design review by %s: %s", p.Actor, comment), nil
}
