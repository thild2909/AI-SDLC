package domain

import "fmt"

// TaskStatus is the orchestrator's mirror of the task execution lifecycle (docs/03 §6.2). The platform owns the
// durable record; the workflow keeps this mirror to schedule, verify and enforce invariants.
type TaskStatus string

const (
	TaskPending    TaskStatus = "pending"
	TaskReady      TaskStatus = "ready"  // re-opened by a human decision after escalation (platform escalated → ready)
	TaskLeased     TaskStatus = "leased" // lease granted to the graph thread; harness may run under the token
	TaskVerifying  TaskStatus = "verifying"
	TaskNeedsFix   TaskStatus = "needs_fix"
	TaskRecovering TaskStatus = "recovering"
	TaskEscalated  TaskStatus = "escalated"
	TaskCompleted  TaskStatus = "completed"
	TaskFailed     TaskStatus = "failed"
	TaskCancelled  TaskStatus = "cancelled"
)

// Terminal reports whether no further transition is expected.
func (s TaskStatus) Terminal() bool {
	return s == TaskCompleted || s == TaskFailed || s == TaskCancelled
}

// HoldsOwnership reports whether a task in this status holds its ownership paths (scheduler conflict checks).
func (s TaskStatus) HoldsOwnership() bool {
	switch s {
	case TaskReady, TaskLeased, TaskVerifying, TaskNeedsFix, TaskRecovering, TaskEscalated:
		return true
	}
	return false
}

// TaskState is the per-task record kept in workflow state.
type TaskState struct {
	ID             string     `json:"id"`
	PlatformID     string     `json:"platform_id"` // platform task id (UpsertPlan mapping), defaults to ID
	Status         TaskStatus `json:"status"`
	Attempt        int        `json:"attempt"` // failed gate evaluations so far
	MaxAttempts    int        `json:"max_attempts"`
	FencingToken   int64      `json:"fencing_token,omitempty"`
	LeaseExpiresAt string     `json:"lease_expires_at,omitempty"`
	GateSummary    string     `json:"gate_summary_hash,omitempty"`
	LastFailure    string     `json:"last_failure,omitempty"`
}

// CanLease is the scheduler check before the orchestrator grants a lease the graph asked for (frontier,
// docs/03 §5.1, ported from computeFrontier/selectRunnable): every predecessor completed (contract-first:
// a dependency on an output-contract node is satisfied only once that node is completed after its gates),
// the task is not terminal/escalated, and its ownership paths do not overlap a task that currently holds them.
func CanLease(p Plan, states map[string]*TaskState, taskID string) (bool, string) {
	t, ok := p.Task(taskID)
	if !ok {
		return false, fmt.Sprintf("task %s is not in the sealed plan", taskID)
	}
	st := states[taskID]
	if st == nil {
		return false, fmt.Sprintf("task %s has no state", taskID)
	}
	switch st.Status {
	case TaskPending, TaskReady, TaskNeedsFix, TaskRecovering:
	case TaskLeased:
		return true, "" // idempotent re-request: renew
	default:
		return false, fmt.Sprintf("task %s is %s", taskID, st.Status)
	}
	if st.Status == TaskNeedsFix && st.Attempt >= st.MaxAttempts {
		return false, fmt.Sprintf("task %s reached its repair limit (%d/%d)", taskID, st.Attempt, st.MaxAttempts)
	}
	for _, d := range t.DependsOn {
		if ds := states[d]; ds == nil || ds.Status != TaskCompleted {
			return false, fmt.Sprintf("dependency %s not completed", d)
		}
	}
	for _, other := range p.Tasks { // plan order → deterministic
		if other.ID == taskID {
			continue
		}
		os := states[other.ID]
		if os == nil || !os.Status.HoldsOwnership() {
			continue
		}
		if c := OwnershipConflict(t.OwnershipPaths, other.OwnershipPaths); c != nil {
			return false, fmt.Sprintf("ownership conflict with %s (%s ~ %s)", other.ID, c[0], c[1])
		}
	}
	return true, ""
}

// AllCompleted reports whether every task of the plan is completed by the orchestrator.
func AllCompleted(p Plan, states map[string]*TaskState) bool {
	for _, t := range p.Tasks {
		if s := states[t.ID]; s == nil || s.Status != TaskCompleted {
			return false
		}
	}
	return len(p.Tasks) > 0
}
