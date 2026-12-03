package loop

import (
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// The Context Engine refuses a coding agent's context while its required skills (the Superpowers skills) are not
// active: the task is blocked with that reason — not retried as a transient failure, and the agent never starts.
func TestRequiredSkillsMissingBlocksTheTask(t *testing.T) {
	h := build(t, hopts{turns: []adapters.MockTurn{turn(claim("x"))}})
	h.ctxsvc.Err = status.Error(codes.FailedPrecondition, "required skills of the developer agent are not active: superpowers/test-driven-development")
	r := h.run(t, 1)
	if r.Outcome != Refused || r.ErrorCode != herr.PlatformBlocked || len(h.exec.Started) != 0 || !strings.Contains(r.Reason, "superpowers/test-driven-development") {
		t.Fatalf("%+v", r)
	}
}
