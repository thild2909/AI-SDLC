// Package model holds the serializable types exchanged between the WorkItemLifecycle workflow, its activities,
// the gRPC facade and tests. They are plain structs (JSON via the Temporal default data converter) so workflow
// histories stay readable and independent of protobuf internals.
package model

import (
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
)

// Workflow / task queue names.
const (
	TaskQueue              = "msn-orchestration"
	WorkItemLifecycleName  = "WorkItemLifecycle"
	LeaseRecoveryName      = "LeaseRecovery"
	LeaseRecoveryID        = "lease-recovery"
	QueryDescribe          = "describe"
	QueryLeases            = "leases"
	OrchestratorActorKind  = "orchestrator"
	OrchestratorPrincipal  = "system:orchestrator"
	GraphLeaseHolderPrefix = "graph:"
)

// Signal names (OrchestratorService.Signal name → workflow signal).
const (
	SignalAnswer          = "answer"
	SignalSpecApproved    = "spec_approved"
	SignalPlanApproved    = "plan_approved"
	SignalApprovalDecided = "approval_decided"
	SignalCancel          = "cancel"
	// SignalLeaseExpired is internal: sent by LeaseRecovery, not accepted from the public facade.
	SignalLeaseExpired = "lease_expired"
)

// PublicSignals are the signal names accepted by OrchestratorService.Signal.
var PublicSignals = []string{SignalAnswer, SignalSpecApproved, SignalPlanApproved, SignalApprovalDecided, SignalCancel}

// WorkflowID is the deterministic, idempotent workflow id of a work item.
func WorkflowID(tenantID, workItemID string) string { return "wi-" + tenantID + "-" + workItemID }

// Scope mirrors msn.common.v1.TenantScope.
type Scope struct {
	TenantID  string `json:"tenant_id"`
	ProjectID string `json:"project_id"`
	Principal string `json:"principal"`
}

// Options tunes timeouts and bounds. Zero values take defaults (WithDefaults). They are part of the workflow input
// so a running workflow keeps the values it started with (determinism).
type Options struct {
	AnswerTimeout     time.Duration `json:"answer_timeout"`
	ApprovalTimeout   time.Duration `json:"approval_timeout"`
	EscalationTimeout time.Duration `json:"escalation_timeout"`
	MaxClarifyRounds  int           `json:"max_clarify_rounds"`
	MaxSpecAttempts   int           `json:"max_spec_attempts"`
	MaxPlanAttempts   int           `json:"max_plan_attempts"`
	MaxGraphRestarts  int           `json:"max_graph_restarts"`
	MaxGraphSteps     int           `json:"max_graph_steps"`
	GraphPollInterval time.Duration `json:"graph_poll_interval"`
	GraphRunTimeout   time.Duration `json:"graph_run_timeout"`
	LeaseTTLSeconds   int32         `json:"lease_ttl_seconds"`
	// RepairLoops overrides the tier's repair limit when > 0 (tests / project policy).
	RepairLoops int `json:"repair_loops"`
	// ReleaseVerifyTimeout bounds the wait at `releasing` for a deployment's `release_verified` signal (T2+).
	ReleaseVerifyTimeout time.Duration `json:"release_verify_timeout,omitempty"`
	// MaxReplans bounds re-planning during execution (wil-replan: SPEC/plan-level failure attribution or a human
	// "replan" escalation decision → PlanWork again with the failure context). 0 → default 1; < 0 disables.
	MaxReplans int `json:"max_replans,omitempty"`
	// MergeMethod of the result pull request merge (wil-merge-result): squash (default) | merge | rebase.
	MergeMethod string `json:"merge_method,omitempty"`
	// QAPollInterval: while GQ only waits for CI (pending) or for the result PR's human approvals (wil-qa-pr-wait),
	// GQ is re-evaluated (CI / reviews refreshed by the platform) at this interval, for at most ApprovalTimeout. 0 → 5m.
	QAPollInterval time.Duration `json:"qa_poll_interval,omitempty"`
	// Delegation enables agent self-delegation for the work item (wil-delegation); nil ⇒ requests are refused.
	Delegation *DelegationOptions `json:"delegation,omitempty"`
}

// WithDefaults fills zero values.
func (o Options) WithDefaults() Options {
	if o.AnswerTimeout <= 0 {
		o.AnswerTimeout = 24 * time.Hour
	}
	if o.ApprovalTimeout <= 0 {
		o.ApprovalTimeout = 48 * time.Hour
	}
	if o.EscalationTimeout <= 0 {
		o.EscalationTimeout = 72 * time.Hour
	}
	if o.MaxClarifyRounds <= 0 {
		o.MaxClarifyRounds = 5
	}
	if o.MaxSpecAttempts <= 0 {
		o.MaxSpecAttempts = 2
	}
	if o.MaxPlanAttempts <= 0 {
		o.MaxPlanAttempts = 2
	}
	if o.MaxGraphRestarts <= 0 {
		o.MaxGraphRestarts = 2
	}
	if o.MaxGraphSteps <= 0 {
		o.MaxGraphSteps = 200
	}
	if o.GraphPollInterval <= 0 {
		o.GraphPollInterval = 5 * time.Second
	}
	if o.GraphRunTimeout <= 0 {
		o.GraphRunTimeout = 4 * time.Hour
	}
	if o.LeaseTTLSeconds <= 0 {
		o.LeaseTTLSeconds = 90
	}
	if o.ReleaseVerifyTimeout <= 0 {
		o.ReleaseVerifyTimeout = 30 * 24 * time.Hour
	}
	if o.MaxReplans == 0 {
		o.MaxReplans = 1
	} else if o.MaxReplans < 0 {
		o.MaxReplans = 0
	}
	return o
}

// WorkItemInput starts WorkItemLifecycle.
type WorkItemInput struct {
	Scope        Scope    `json:"scope"`
	WorkItemID   string   `json:"work_item_id"`
	Title        string   `json:"title"`
	Description  string   `json:"description"`
	RepoRef      string   `json:"repo_ref"`
	BaseCommit   string   `json:"base_commit"`
	TouchedPaths []string `json:"touched_paths,omitempty"`
	Options      Options  `json:"options"`
	// Rework is set for a rework run (the previous run ended with the item in_progress or rolled_back).
	Rework *ReworkInput `json:"rework,omitempty"`
}

// ReworkInput: a rework run re-specifies with the feedback (an answered "change request"), re-plans under a new plan
// round and executes again; it starts from the work item's current status instead of intake.
type ReworkInput struct {
	Round       int    `json:"round"`
	FromStatus  string `json:"from_status"` // in_progress | rolled_back
	Feedback    string `json:"feedback"`
	RequestedBy string `json:"requested_by"`
}

// Workflow terminal statuses.
const (
	StatusRunning          = "running"
	StatusDone             = "done"
	StatusCancelled        = "cancelled"
	StatusRejected         = "rejected"
	StatusFailed           = "failed"
	StatusExpired          = "expired"
	StatusChangesRequested = "changes_requested"
	StatusRolledBack       = "rolled_back"
	// StatusReleasePending: release gates did not pass before ReleaseVerifyTimeout and no deployment was rolled back —
	// nothing was deployed, so nothing is rolled back. The work item stays `releasing`; a later verified deployment
	// finalizes it (platform DeploymentsService.finalizeWorkItems).
	StatusReleasePending = "release_pending"
)

// Phases (work-item lifecycle, docs/03 §6.1, plus wait states).
const (
	PhaseIntake                 = "intake"
	PhaseDiscovery              = "discovery"
	PhaseAwaitDiscoverySignoff  = "awaiting_discovery_signoff"
	PhaseClarifying             = "clarifying"
	PhaseSpecifying             = "specifying"
	PhaseAwaitSpecApproval      = "awaiting_spec_approval"
	PhasePlanning               = "planning"
	PhaseAwaitPlanApproval      = "awaiting_plan_approval"
	PhaseInProgress             = "in_progress"
	PhaseVerifying              = "verifying"
	PhaseAwaitQASignoff         = "awaiting_qa_signoff"
	PhaseAwaitDevelopmentReview = "awaiting_development_review"
	PhaseAwaitReleaseApproval   = "awaiting_approval"
	PhaseReleasing              = "releasing"
	PhaseDone                   = "done"
	PhaseCompensating           = "compensating"
)

// WorkItemResult is the workflow result.
type WorkItemResult struct {
	Status     string                       `json:"status"`
	Phase      string                       `json:"phase"`
	Reason     string                       `json:"reason,omitempty"`
	Tier       domain.Tier                  `json:"tier"`
	Tasks      map[string]*domain.TaskState `json:"tasks,omitempty"`
	ThreadID   string                       `json:"thread_id,omitempty"`
	PlanHash   string                       `json:"plan_hash,omitempty"`
	ReleaseSum string                       `json:"release_gate_summary_hash,omitempty"`
}

// SignalPayload is the body of every public signal.
type SignalPayload struct {
	Actor string         `json:"actor"`
	Data  map[string]any `json:"data,omitempty"`
}

// Str returns a string field.
func (p SignalPayload) Str(k string) string {
	if v, ok := p.Data[k].(string); ok {
		return v
	}
	return ""
}

// Bool returns a bool field.
func (p SignalPayload) Bool(k string) (bool, bool) {
	v, ok := p.Data[k].(bool)
	return v, ok
}

// Decision normalises approval-like payloads: "approved" | "rejected" | "changes_requested" | "retry" | "cancel" | "".
func (p SignalPayload) Decision() string {
	switch d := p.Str("decision"); d {
	case "approve", "approved":
		return "approved"
	case "reject", "rejected", "deny", "denied":
		return "rejected"
	case "changes_requested", "retry", "cancel":
		return d
	}
	if b, ok := p.Bool("approved"); ok {
		if b {
			return "approved"
		}
		return "rejected"
	}
	return ""
}

// LeaseExpiredSignal is sent by LeaseRecovery.
type LeaseExpiredSignal struct {
	TaskID       string `json:"task_id"`
	FencingToken int64  `json:"fencing_token"`
}

// DescribeState is returned by the `describe` query (OrchestratorService.Describe).
type DescribeState struct {
	Phase          string              `json:"phase"`
	Status         string              `json:"status"`
	PendingSignals []string            `json:"pending_signals"`
	Tier           domain.Tier         `json:"tier,omitempty"`
	Autonomy       domain.Autonomy     `json:"autonomy,omitempty"`
	Ambiguity      float64             `json:"ambiguity"`
	Threshold      float64             `json:"threshold"`
	ClarifyRounds  int                 `json:"clarify_rounds"`
	SpecID         string              `json:"spec_id,omitempty"`
	SpecVersion    int32               `json:"spec_version,omitempty"`
	PlanHash       string              `json:"plan_hash,omitempty"`
	ThreadID       string              `json:"thread_id,omitempty"`
	Tasks          []domain.TaskState  `json:"tasks,omitempty"`
	OpenInboxItems []string            `json:"open_inbox_items,omitempty"`
	Reason         string              `json:"reason,omitempty"`
	Ignored        []IgnoredSignalNote `json:"ignored_signals,omitempty"`
	Replans        int                 `json:"replans,omitempty"`
}

// IgnoredSignalNote records a signal the workflow refused (e.g. an approval sent by an agent).
type IgnoredSignalNote struct {
	Name   string `json:"name"`
	Actor  string `json:"actor"`
	Reason string `json:"reason"`
}

// LeaseView is returned by the `leases` query (LeaseRecovery).
type LeaseView struct {
	TenantID     string `json:"tenant_id"`
	TaskID       string `json:"task_id"`
	PlatformID   string `json:"platform_id"`
	FencingToken int64  `json:"fencing_token"`
	ExpiresAt    string `json:"expires_at"`
}
