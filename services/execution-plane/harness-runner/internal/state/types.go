// Package state is the State Manager (docs/03 §7.1 #9, docs/08 §5): an append-only hash-chained journal,
// checkpoints with workspace fingerprint, fencing tokens validated on every write, a side-effect ledger with
// reconcile-by-idempotency-key, and the harness session registry. Stores: in-memory and PostgreSQL (RLS).
package state

import (
	"context"
	"encoding/json"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
)

// Journal kinds.
const (
	KSessionStarted    = "session.started"
	KSessionResumed    = "session.resumed"
	KExecutorEvent     = "executor.event"
	KTurnCompleted     = "turn.completed"
	KHookDispatched    = "hook.dispatched"
	KPolicyDecided     = "policy.decided"
	KGuardAnalyzed     = "guard.analyzed"
	KToolDenied        = "tool.denied"
	KToolCompleted     = "tool.completed"
	KSideEffectStarted = "side_effect.started"
	KSideEffectCommit  = "side_effect.committed"
	KNativeBreach      = "native.breach"
	KBreakerTripped    = "breaker.tripped"
	KBudgetThreshold   = "budget.threshold"
	KCompletionClaimed = "completion.claimed"
	KCompletionReject  = "completion.rejected"
	KEntropyReported   = "entropy.reported"
	KGatesEvaluated    = "gates.evaluated"
	KEvidenceRecorded  = "evidence.recorded"
	KFailureAttributed = "failure.attributed"
	KRecoveryPlanned   = "recovery.planned"
	KRecoveryApplied   = "recovery.applied"
	KSteerReceived     = "steer.received"
	KSteerSent         = "steer.sent"
	KHumanAsked        = "human.asked"
	KHumanAnswered     = "human.answered"
	KMemoryRetrieved   = "memory.retrieved"
	KMemoryCaptured    = "memory.captured"
	KCheckpointCreated = "checkpoint.created"
	KEscalated         = "escalated"
	KIntervention      = "intervention.recorded"
	KResult            = "result"
	// KPullRequestCreated: a pull request was opened through the SCM path (Tool Gateway scm.pr.create / pr.publish_result).
	KPullRequestCreated = "scm.pull_request.created"
	// KModelFailover: the session switched model; payload carries from/to model and data-handling posture.
	KModelFailover = "model.failover"
)

// GenesisHash is the prev_hash of the first entry.
const GenesisHash = "genesis"

// JournalAppend is a write request.
type JournalAppend struct {
	TenantID       string
	TaskID         string
	AgentRunID     string
	Kind           string
	Payload        any
	IdempotencyKey string
}

// JournalEntry is a stored, hash-chained entry. Payload is canonical JSON.
type JournalEntry struct {
	EntryID        string          `json:"entry_id"`
	TenantID       string          `json:"tenant_id"`
	TaskID         string          `json:"task_id"`
	AgentRunID     string          `json:"agent_run_id"`
	Seq            int64           `json:"seq"`
	Kind           string          `json:"kind"`
	Payload        json.RawMessage `json:"payload"`
	FencingToken   int64           `json:"fencing_token"`
	IdempotencyKey string          `json:"idempotency_key,omitempty"`
	PrevHash       string          `json:"prev_hash"`
	EntryHash      string          `json:"entry_hash"`
	At             time.Time       `json:"at"`
}

// Decode unmarshals the payload.
func (e JournalEntry) Decode(v any) error { return json.Unmarshal(e.Payload, v) }

// Map returns the payload as a map.
func (e JournalEntry) Map() map[string]any {
	var m map[string]any
	_ = json.Unmarshal(e.Payload, &m)
	return m
}

// TimeFormat is the stored timestamp format (microseconds: PostgreSQL timestamptz precision).
const TimeFormat = "2006-01-02T15:04:05.000000Z07:00"

// NormTime truncates to microseconds UTC.
func NormTime(t time.Time) time.Time { return t.UTC().Truncate(time.Microsecond) }

// EntryHash computes the chain hash.
func EntryHash(prev string, e JournalEntry) (string, error) {
	var idem any
	if e.IdempotencyKey != "" {
		idem = e.IdempotencyKey
	}
	b, err := canon.Marshal(map[string]any{
		"seq": e.Seq, "tenant_id": e.TenantID, "task_id": e.TaskID, "agent_run_id": e.AgentRunID, "kind": e.Kind,
		"payload": json.RawMessage(e.Payload), "fencing_token": e.FencingToken, "idempotency_key": idem,
		"at": NormTime(e.At).Format(TimeFormat),
	})
	if err != nil {
		return "", err
	}
	return canon.SHA256Hex(append([]byte(prev), b...)), nil
}

// VerifyChain checks seq continuity and hashes; returns the first broken seq (0 = ok).
func VerifyChain(entries []JournalEntry) (bool, int64) {
	prev := GenesisHash
	var seq int64
	for _, e := range entries {
		seq++
		h, err := EntryHash(prev, e)
		if e.Seq != seq || e.PrevHash != prev || err != nil || h != e.EntryHash {
			return false, e.Seq
		}
		prev = e.EntryHash
	}
	return true, 0
}

// AgentRun mirrors exec.agent_runs.
type AgentRun struct {
	AgentRunID         string     `json:"agent_run_id"`
	TenantID           string     `json:"tenant_id"`
	TaskID             string     `json:"task_id"`
	Adapter            string     `json:"adapter"`
	AdapterVersion     string     `json:"adapter_version"`
	HarnessVersion     string     `json:"harness_version"`
	Model              string     `json:"model"`
	ModelTier          string     `json:"model_tier"`
	RoutingReasons     []string   `json:"routing_reasons"`
	SandboxAttestation string     `json:"sandbox_attestation"`
	ContextDigest      string     `json:"context_digest,omitempty"`
	ContractHash       string     `json:"contract_hash"`
	Status             string     `json:"status"`
	TokensIn           int64      `json:"tokens_in"`
	TokensOut          int64      `json:"tokens_out"`
	USD                float64    `json:"usd"`
	StartedAt          time.Time  `json:"started_at"`
	EndedAt            *time.Time `json:"ended_at,omitempty"`
}

// ToolInvocation mirrors exec.tool_invocations.
type ToolInvocation struct {
	ToolCallID       string    `json:"tool_call_id"`
	TenantID         string    `json:"tenant_id"`
	AgentRunID       string    `json:"agent_run_id"`
	ToolID           string    `json:"tool_id"`
	Capability       string    `json:"capability"`
	Backend          string    `json:"backend,omitempty"`
	SideEffectClass  string    `json:"side_effect_class"`
	InputHash        string    `json:"input_hash"`
	OutputRef        string    `json:"output_ref,omitempty"`
	Status           string    `json:"status"` // requested | ok | error | denied
	ErrorCode        string    `json:"error_code,omitempty"`
	Retryable        *bool     `json:"retryable,omitempty"`
	Attempts         any       `json:"attempts,omitempty"`
	LatencyMs        int       `json:"latency_ms,omitempty"`
	PolicyDecisionID string    `json:"policy_decision_id,omitempty"`
	FencingToken     int64     `json:"fencing_token"`
	CreatedAt        time.Time `json:"created_at"`
}

// Checkpoint kinds.
const (
	CPPeriodic      = "periodic"
	CPPreCompaction = "pre_compaction"
	CPPause         = "pause"
	CPPreSideEffect = "pre_side_effect"
)

// Checkpoint mirrors exec.checkpoints.
type Checkpoint struct {
	CheckpointID         string          `json:"checkpoint_id"`
	TenantID             string          `json:"tenant_id"`
	TaskID               string          `json:"task_id"`
	AgentRunID           string          `json:"agent_run_id"`
	Sequence             int             `json:"sequence"`
	Kind                 string          `json:"kind"`
	StateRef             string          `json:"state_ref"`
	WorkspaceFingerprint string          `json:"workspace_fingerprint"`
	JournalSeq           int64           `json:"journal_seq"`
	FencingToken         int64           `json:"fencing_token"`
	State                json.RawMessage `json:"state"`
	CreatedAt            time.Time       `json:"created_at"`
}

// Side-effect ledger statuses.
const (
	SEPending    = "pending"
	SECommitted  = "committed"
	SEFailed     = "failed"
	SEReconciled = "reconciled"
)

// SideEffect mirrors exec.side_effects.
type SideEffect struct {
	TenantID         string          `json:"tenant_id"`
	TaskID           string          `json:"task_id"`
	IdempotencyKey   string          `json:"idempotency_key"`
	AgentRunID       string          `json:"agent_run_id"`
	CallID           string          `json:"call_id"`
	Capability       string          `json:"capability"`
	SideEffectClass  string          `json:"side_effect_class"`
	ArgsHash         string          `json:"args_hash"`
	PolicyDecisionID string          `json:"policy_decision_id,omitempty"`
	Status           string          `json:"status"`
	Result           json.RawMessage `json:"result,omitempty"`
	FencingToken     int64           `json:"fencing_token"`
	StartedAt        time.Time       `json:"started_at"`
	CommittedAt      *time.Time      `json:"committed_at,omitempty"`
}

// SessionRecord mirrors exec.harness_sessions.
type SessionRecord struct {
	SessionID        string          `json:"session_id"`
	TenantID         string          `json:"tenant_id"`
	TaskID           string          `json:"task_id"`
	WorkItemID       string          `json:"work_item_id"`
	IdempotencyKey   string          `json:"idempotency_key"`
	FencingToken     int64           `json:"fencing_token"`
	State            string          `json:"state"`
	Adapter          string          `json:"adapter"`
	SandboxProfile   string          `json:"sandbox_profile"`
	Contract         json.RawMessage `json:"contract"`
	ContractHash     string          `json:"contract_hash"`
	AgentRunID       string          `json:"agent_run_id,omitempty"`
	LastCheckpointID string          `json:"last_checkpoint_id,omitempty"`
	Outcome          json.RawMessage `json:"outcome,omitempty"`
	RunnerID         string          `json:"runner_id,omitempty"`
	CreatedAt        time.Time       `json:"created_at"`
	UpdatedAt        time.Time       `json:"updated_at"`
}

// Store persists harness state. Every write carrying a token is fenced: token < current ⇒ STALE_FENCING_TOKEN.
type Store interface {
	// ClaimFence registers token (≥ current) and returns the current token.
	ClaimFence(ctx context.Context, tenantID, taskID string, token int64) (int64, error)
	// AdvanceFence requires token strictly greater than the current one (resume / takeover).
	AdvanceFence(ctx context.Context, tenantID, taskID string, token int64) error
	CurrentFence(ctx context.Context, tenantID, taskID string) (int64, error)

	AppendJournal(ctx context.Context, a JournalAppend, token int64, at time.Time, entryID string) (JournalEntry, error)
	ReadJournal(ctx context.Context, tenantID, taskID string, afterSeq int64) ([]JournalEntry, error)

	UpsertRun(ctx context.Context, r AgentRun) error
	GetRun(ctx context.Context, tenantID, agentRunID string) (*AgentRun, error)
	RecordToolInvocation(ctx context.Context, r ToolInvocation, taskID string, token int64) error
	ListToolInvocations(ctx context.Context, tenantID, agentRunID string) ([]ToolInvocation, error)

	SaveCheckpoint(ctx context.Context, cp Checkpoint, token int64) error
	LatestCheckpoint(ctx context.Context, tenantID, taskID string) (*Checkpoint, error)
	GetCheckpoint(ctx context.Context, tenantID, checkpointID string) (*Checkpoint, error)
	ListCheckpoints(ctx context.Context, tenantID, taskID string) ([]Checkpoint, error)

	LedgerBegin(ctx context.Context, se SideEffect, token int64) (*SideEffect, error) // returns existing row if the key exists
	LedgerFinish(ctx context.Context, tenantID, taskID, key, status string, result json.RawMessage, at time.Time, token int64) error
	LedgerGet(ctx context.Context, tenantID, taskID, key string) (*SideEffect, error)
	LedgerPending(ctx context.Context, tenantID, taskID string) ([]SideEffect, error)

	UpsertSession(ctx context.Context, s SessionRecord) error
	GetSession(ctx context.Context, tenantID, sessionID string) (*SessionRecord, error)
	FindSessionByIdempotency(ctx context.Context, tenantID, key string) (*SessionRecord, error)

	// Operator read models + resume requests (admin.go, migration 0020).
	AdminStore
}
