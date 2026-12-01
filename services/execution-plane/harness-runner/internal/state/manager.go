package state

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// LeaseValidator checks with the orchestrator/platform that token still holds the task lease
// (WorkService.ValidateFencing).
type LeaseValidator interface {
	Validate(ctx context.Context, tenantID, taskID string, token int64) (bool, error)
}

// Manager binds journals to fencing tokens.
type Manager struct {
	Store Store
	Now   func() time.Time
	IDs   func(prefix string) string
	Lease LeaseValidator
	// LeaseCacheTTL bounds how often the remote lease is re-validated (the store fence is checked on every write).
	LeaseCacheTTL time.Duration
}

// Open claims the fence for (tenant, task) with token (stale ⇒ STALE_FENCING_TOKEN) and returns a writer.
func (m *Manager) Open(ctx context.Context, tenantID, taskID, agentRunID string, token int64) (*Journal, error) {
	j := &Journal{m: m, TenantID: tenantID, TaskID: taskID, AgentRunID: agentRunID, Token: token}
	if err := j.validate(ctx, true); err != nil {
		return nil, err
	}
	if _, err := m.Store.ClaimFence(ctx, tenantID, taskID, token); err != nil {
		return nil, err
	}
	return j, nil
}

// OpenResume requires token strictly greater than the current fence (resume / takeover after a crash).
func (m *Manager) OpenResume(ctx context.Context, tenantID, taskID, agentRunID string, token int64) (*Journal, error) {
	j := &Journal{m: m, TenantID: tenantID, TaskID: taskID, AgentRunID: agentRunID, Token: token}
	if err := j.validate(ctx, true); err != nil {
		return nil, err
	}
	if err := m.Store.AdvanceFence(ctx, tenantID, taskID, token); err != nil {
		return nil, err
	}
	return j, nil
}

// Journal is the fenced writer for one task.
type Journal struct {
	m          *Manager
	TenantID   string
	TaskID     string
	AgentRunID string
	Token      int64
	mu         sync.Mutex
	cpSeq      int
	LastSeq    int64
	leaseOK    time.Time
}

func (j *Journal) validate(ctx context.Context, force bool) error {
	if j.m.Lease == nil {
		return nil
	}
	now := j.m.Now()
	if !force && j.m.LeaseCacheTTL > 0 && now.Sub(j.leaseOK) < j.m.LeaseCacheTTL {
		return nil
	}
	ok, err := j.m.Lease.Validate(ctx, j.TenantID, j.TaskID, j.Token)
	if err != nil {
		// cannot prove the lease ⇒ fail closed
		return herr.Wrap(herr.StaleFencingToken, err, "lease validation unavailable for task %s", j.TaskID)
	}
	if !ok {
		return herr.New(herr.StaleFencingToken, "lease for task %s no longer held by fencing token %d", j.TaskID, j.Token)
	}
	j.leaseOK = now
	return nil
}

// Append writes a journal entry (fenced, hash-chained, idempotent by key).
func (j *Journal) Append(ctx context.Context, kind string, payload any, idempotencyKey ...string) (JournalEntry, error) {
	if err := j.validate(ctx, false); err != nil {
		return JournalEntry{}, err
	}
	key := ""
	if len(idempotencyKey) > 0 {
		key = idempotencyKey[0]
	}
	e, err := j.m.Store.AppendJournal(ctx, JournalAppend{TenantID: j.TenantID, TaskID: j.TaskID, AgentRunID: j.AgentRunID, Kind: kind, Payload: payload, IdempotencyKey: key},
		j.Token, j.m.Now(), j.m.IDs("jr"))
	if err != nil {
		return e, err
	}
	j.mu.Lock()
	if e.Seq > j.LastSeq {
		j.LastSeq = e.Seq
	}
	j.mu.Unlock()
	return e, nil
}

// RecordTool upserts the exec.tool_invocations row.
func (j *Journal) RecordTool(ctx context.Context, r ToolInvocation) error {
	if err := j.validate(ctx, false); err != nil {
		return err
	}
	r.TenantID, r.AgentRunID, r.FencingToken = j.TenantID, j.AgentRunID, j.Token
	// tool_call_id is a global primary key; vendor call ids are only unique within a run.
	if !strings.HasPrefix(r.ToolCallID, j.AgentRunID+":") {
		r.ToolCallID = j.AgentRunID + ":" + r.ToolCallID
	}
	if r.CreatedAt.IsZero() {
		r.CreatedAt = j.m.Now()
	}
	r.CreatedAt = NormTime(r.CreatedAt)
	return j.m.Store.RecordToolInvocation(ctx, r, j.TaskID, j.Token)
}

// Checkpoint stores a checkpoint (state + workspace fingerprint) and journals it.
func (j *Journal) Checkpoint(ctx context.Context, kind string, st any, fingerprint string) (Checkpoint, error) {
	if err := j.validate(ctx, false); err != nil {
		return Checkpoint{}, err
	}
	raw, err := canon.Marshal(st)
	if err != nil {
		return Checkpoint{}, err
	}
	j.mu.Lock()
	if j.cpSeq == 0 {
		j.mu.Unlock()
		latest, err := j.m.Store.LatestCheckpoint(ctx, j.TenantID, j.TaskID)
		if err != nil {
			return Checkpoint{}, err
		}
		j.mu.Lock()
		if latest != nil && latest.Sequence > j.cpSeq {
			j.cpSeq = latest.Sequence
		}
	}
	j.cpSeq++
	seq := j.cpSeq
	last := j.LastSeq
	j.mu.Unlock()
	id := j.m.IDs("cp")
	cp := Checkpoint{CheckpointID: id, TenantID: j.TenantID, TaskID: j.TaskID, AgentRunID: j.AgentRunID, Sequence: seq, Kind: kind,
		StateRef: fmt.Sprintf("journal://%s/%s", j.TaskID, id), WorkspaceFingerprint: fingerprint, JournalSeq: last, FencingToken: j.Token,
		State: raw, CreatedAt: NormTime(j.m.Now())}
	if err := j.m.Store.SaveCheckpoint(ctx, cp, j.Token); err != nil {
		return Checkpoint{}, err
	}
	if _, err := j.Append(ctx, KCheckpointCreated, map[string]any{"checkpoint_id": id, "kind": kind, "sequence": seq, "workspace_fingerprint": fingerprint, "journal_seq": last}); err != nil {
		return Checkpoint{}, err
	}
	return cp, nil
}

// LedgerBegin registers a pending side effect (before invoking it).
func (j *Journal) LedgerBegin(ctx context.Context, se SideEffect) (*SideEffect, error) {
	if err := j.validate(ctx, false); err != nil {
		return nil, err
	}
	se.TenantID, se.TaskID, se.AgentRunID, se.StartedAt = j.TenantID, j.TaskID, j.AgentRunID, NormTime(j.m.Now())
	return j.m.Store.LedgerBegin(ctx, se, j.Token)
}

// LedgerFinish commits/fails a side effect.
func (j *Journal) LedgerFinish(ctx context.Context, key, status string, result any) error {
	if err := j.validate(ctx, false); err != nil {
		return err
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	if raw, err = canon.Canonicalize(raw); err != nil {
		return err
	}
	return j.m.Store.LedgerFinish(ctx, j.TenantID, j.TaskID, key, status, raw, j.m.Now(), j.Token)
}
