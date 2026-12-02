package model

import (
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
)

// Agent self-delegation (wil-delegation): OrchestratorService.DelegateTask → `delegate_task` signal → the lifecycle
// validates (domain.ValidateDelegation), registers the child task on the platform and runs it (lease → harness
// session → task gates) in a workflow coroutine; GetDelegation reads the `delegations` query.
const (
	SignalDelegateTask     = "delegate_task"
	SignalCancelDelegation = "cancel_delegation"
	QueryDelegations       = "delegations"
)

// DelegationOptions enable delegation for a work item (nil ⇒ every request is refused).
type DelegationOptions struct {
	Enabled bool                    `json:"enabled"`
	Limits  domain.DelegationLimits `json:"limits"`
	// RunTimeout bounds one child harness session (default 2h); AdapterHint / SandboxProfile are passed to StartTask.
	RunTimeout     time.Duration `json:"run_timeout,omitempty"`
	AdapterHint    string        `json:"adapter_hint,omitempty"`
	SandboxProfile string        `json:"sandbox_profile,omitempty"`
}

// DelegationRequest is the `delegate_task` signal body (built by the server from DelegateTaskRequest).
type DelegationRequest struct {
	TenantID           string            `json:"tenant_id"`
	WorkItemID         string            `json:"work_item_id"`
	ParentTaskID       string            `json:"parent_task_id"` // platform task id of the requesting session
	ParentFencingToken int64             `json:"parent_fencing_token"`
	IdempotencyKey     string            `json:"idempotency_key"`
	Role               string            `json:"role"`
	Goal               string            `json:"goal"`
	OwnershipPaths     []string          `json:"ownership_paths,omitempty"`
	SideEffect         domain.SideEffect `json:"side_effect_class"`
	Budget             domain.Budget     `json:"budget"`
	ContractJSON       string            `json:"contract_json"` // protojson TaskContract draft (unsealed)
	RequestedBy        string            `json:"requested_by"`
	Reason             string            `json:"reason,omitempty"`
}

// DelegationCancel is the `cancel_delegation` signal body (by id, or by idempotency key).
type DelegationCancel struct {
	DelegationID   string `json:"delegation_id,omitempty"`
	IdempotencyKey string `json:"idempotency_key,omitempty"`
	Actor          string `json:"actor"`
	Reason         string `json:"reason,omitempty"`
}

// DelegationState is one delegation (accepted or rejected) of the work item.
type DelegationState struct {
	ID             string            `json:"delegation_id"`
	IdempotencyKey string            `json:"idempotency_key"`
	ParentTaskID   string            `json:"parent_task_id"`
	RootTaskID     string            `json:"root_task_id,omitempty"`
	ChildTaskID    string            `json:"child_task_id,omitempty"`
	Role           string            `json:"role"`
	Goal           string            `json:"goal"`
	OwnershipPaths []string          `json:"ownership_paths,omitempty"`
	SideEffect     domain.SideEffect `json:"side_effect_class"`
	Depth          int               `json:"depth"`
	Budget         domain.Budget     `json:"budget"`
	Status         string            `json:"status"`
	Reason         string            `json:"reason,omitempty"`
	Summary        string            `json:"summary,omitempty"`
	EvidenceIDs    []string          `json:"evidence_ids,omitempty"`
	HeadCommit     string            `json:"head_commit,omitempty"`
	OutputJSON     string            `json:"output_json,omitempty"`
	SessionID      string            `json:"session_id,omitempty"`
	FencingToken   int64             `json:"fencing_token,omitempty"`
	GateSummary    string            `json:"gate_summary_hash,omitempty"`
	RequestedBy    string            `json:"requested_by,omitempty"`
}

// DelegatedTaskIn registers a child task on the platform (status ready, parent link, no plan change).
type DelegatedTaskIn struct {
	Scope          Scope             `json:"scope"`
	WorkItemID     string            `json:"work_item_id"`
	ParentTaskID   string            `json:"parent_task_id"`
	DelegationID   string            `json:"delegation_id"`
	Role           string            `json:"role"`
	Title          string            `json:"title"`
	OwnershipPaths []string          `json:"ownership_paths,omitempty"`
	SideEffect     domain.SideEffect `json:"side_effect_class"`
	Depth          int               `json:"depth"`
	Budget         domain.Budget     `json:"budget"`
	IdempotencyKey string            `json:"idempotency_key"`
	RequestedBy    string            `json:"requested_by"`
}

// DelegatedTaskOut is the platform task id of the child.
type DelegatedTaskOut struct {
	TaskID string `json:"task_id"`
}

// RunDelegatedIn runs the child harness session under the orchestrator-issued lease (renewed while it runs).
type RunDelegatedIn struct {
	Scope          Scope         `json:"scope"`
	WorkItemID     string        `json:"work_item_id"`
	TaskID         string        `json:"task_id"`
	Holder         string        `json:"holder"`
	FencingToken   int64         `json:"fencing_token"`
	TTLSec         int32         `json:"ttl_sec"`
	ContractJSON   string        `json:"contract_json"`
	OwnershipPaths []string      `json:"ownership_paths,omitempty"`
	Budget         domain.Budget `json:"budget"`
	IdempotencyKey string        `json:"idempotency_key"`
	AdapterHint    string        `json:"adapter_hint,omitempty"`
	SandboxProfile string        `json:"sandbox_profile,omitempty"`
	PollInterval   time.Duration `json:"poll_interval,omitempty"`
}

// RunDelegatedOut is the child session outcome. Outcome: ready_for_verification | escalated | paused | refused |
// failed | cancelled | lease_lost.
type RunDelegatedOut struct {
	SessionID   string   `json:"session_id"`
	Outcome     string   `json:"outcome"`
	Reason      string   `json:"reason,omitempty"`
	EvidenceIDs []string `json:"evidence_ids,omitempty"`
	HeadCommit  string   `json:"head_commit,omitempty"`
	OutputJSON  string   `json:"output_json,omitempty"`
}
