package activities

import (
	"context"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
)

// ProjectStep → platform ProjectRunService.Step (ProjectLifecycle, docs/modules/project-orchestrator.md). The platform
// owns the backlog, the intake of the stories, the autonomy policy + decision log and the delivery package; every
// step is idempotent on the platform side (proposals reused, decisions keyed, run patches convergent).
func (a *Activities) ProjectStep(ctx context.Context, in model.ProjectStepIn) (map[string]any, error) {
	if a.C.Projects == nil {
		return nil, a.done("ProjectStep", AppError("ProjectStep", commonv1.ErrorCode_ERROR_CODE_UPSTREAM_TRANSIENT, "project run service not configured", false, nil))
	}
	input, err := toStruct(in.Input)
	if err != nil {
		return nil, a.done("ProjectStep", AppError("ProjectStep", commonv1.ErrorCode_ERROR_CODE_BAD_INPUT, err.Error(), false, err))
	}
	r, err := a.C.Projects.Step(ctx, &platformv1.ProjectStepRequest{Scope: scopePB(in.Scope), RunId: in.RunID, Step: in.Step, Input: input, IdempotencyKey: in.IdempotencyKey})
	if err != nil {
		return nil, a.done("ProjectStep", Classify("ProjectStep:"+in.Step, err))
	}
	out := map[string]any{}
	if r.GetOutput() != nil {
		out = r.GetOutput().AsMap()
	}
	return out, a.done("ProjectStep", nil)
}
