// Package loop is the Execution Loop Controller (docs/06 §5): Observe → Reason → Act → Verify → Attribute → Recover.
//
// Invariants enforced here (docs/00 §4, docs/06):
//   - no attested sandbox ⇒ no execution (checked at start, resume and before every turn);
//   - every journal/checkpoint/tool/ledger write carries the fencing token; stale tokens are rejected;
//   - every harness-mediated tool call passes hooks (tool.before / file.before_write), guard.AnalyzeShell for shell
//     commands and PolicyService.Evaluate(TOOL_CALL) BEFORE execution; deny ⇒ fed back, never executed, never
//     retried elsewhere; ask ⇒ Inbox approval + pause; policy errors fail closed;
//   - no retry without a failure attribution; repair limit / same root cause ⇒ escalate; never code repair for
//     ENV / TEST_DEFECT / DATA / POLICY / SPEC;
//   - the harness NEVER marks a task completed: the best outcome is READY_FOR_VERIFICATION with evidence ids.
package loop

import (
	"context"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// ToolDescriptor classifies a capability.
type ToolDescriptor struct {
	ToolID          string   `json:"tool_id"`
	Capability      string   `json:"capability"`
	SideEffectClass string   `json:"side_effect_class"` // SE0..SE4
	Effects         []string `json:"effects,omitempty"`
	ProducesChecks  []string `json:"produces_checks,omitempty"`
	Local           bool     `json:"local"` // executed inside the sandbox (vs Tool Gateway)
	// Input is the argument schema validated before the permission pipeline (nil = not validated, e.g. gateway
	// tools whose catalog carries no schema).
	Input *InputSchema `json:"input_schema,omitempty"`
}

// ToolRequest is an approved invocation.
type ToolRequest struct {
	TenantID         string
	ProjectID        string
	TaskID           string
	SessionID        string
	AgentRunID       string
	CallID           string
	Capability       string
	Args             map[string]any
	SideEffectClass  string
	PolicyDecisionID string
	IdempotencyKey   string
	FencingToken     int64
	Role             string
}

// ToolResult is the normalized tool envelope.
type ToolResult struct {
	OK           bool             `json:"ok"`
	Items        []map[string]any `json:"items,omitempty"`
	Trust        string           `json:"trust,omitempty"`
	Backend      string           `json:"backend,omitempty"`
	ToolID       string           `json:"tool_id,omitempty"`
	InvocationID string           `json:"invocation_id,omitempty"`
	ErrorCode    herr.Code        `json:"error_code,omitempty"`
	Message      string           `json:"message,omitempty"`
	ElapsedMs    int              `json:"elapsed_ms,omitempty"`
	Attempts     any              `json:"attempts,omitempty"`
	Wrapped      string           `json:"wrapped,omitempty"`
	// ResultPolicy is the TOOL_RESULT decision applied to sandbox-local output (journaled on tool.completed).
	ResultPolicy map[string]any `json:"result_policy,omitempty"`
}

// ToolInvoker executes approved tool calls (sandbox-local tools + Tool Gateway).
type ToolInvoker interface {
	// Describe classifies a capability; unknown ⇒ false ⇒ the harness denies (fail closed).
	Describe(capability string, args map[string]any) (ToolDescriptor, bool)
	Invoke(ctx context.Context, r ToolRequest) (ToolResult, error)
	// Reconcile looks up a side effect by idempotency key after a crash (nil = unknown).
	Reconcile(ctx context.Context, key string, r ToolRequest) (*ToolResult, error)
}

// Workspace is the task worktree (inside the sandbox).
type Workspace interface {
	Fingerprint(ctx context.Context) (string, error)
	Diff(ctx context.Context) (diff.Diff, error)
	// ResetEnvironment resets caches/build outputs (ENV recovery) — never code.
	ResetEnvironment(ctx context.Context, reason string) error
	// ResetData resets fixtures/seeds (DATA recovery); sandbox.ErrNotSupported when not configured.
	ResetData(ctx context.Context, reason string) error
}

// DirLister is implemented by workspaces that can list the files of a worktree directory (sandbox.Workspace).
type DirLister interface {
	ListFiles(ctx context.Context, dir, suffix string) ([]string, error)
}

// TrackedLister is implemented by workspaces that can list the files tracked at a revision (sandbox.Workspace).
// Protected paths apply only to files that exist at the task's base commit.
type TrackedLister interface {
	TrackedFiles(ctx context.Context, rev string) ([]string, error)
}

// ChecksLedger reports required-check statuses (passed | failed | not_run | skipped | blocked).
type ChecksLedger interface {
	Statuses(ctx context.Context, s *Session, required []string) (map[string]string, error)
}

// Completion is the completion guard port (CompletionGuard in production; recorded outcomes in replay).
type Completion interface {
	Check(ctx context.Context, s *Session, d diff.Diff) GuardResult
}
