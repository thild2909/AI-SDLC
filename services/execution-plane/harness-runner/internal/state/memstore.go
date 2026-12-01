package state

import (
	"context"
	"encoding/json"
	"sort"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

func k2(a, b string) string { return a + "\x00" + b }

// MemStore is an in-memory Store with the same semantics as PgStore (tests, local dev).
type MemStore struct {
	mu          sync.Mutex
	fences      map[string]int64
	journals    map[string][]JournalEntry
	runs        map[string]AgentRun
	tools       map[string]ToolInvocation
	checkpoints map[string][]Checkpoint
	ledger      map[string]SideEffect
	sessions    map[string]SessionRecord
	resumeReqs  map[string]ResumeRequest
	// AfterAppend is a test hook called after a successful append; a returned error simulates a crash.
	AfterAppend func(JournalEntry) error
}

// NewMemStore creates an empty store.
func NewMemStore() *MemStore {
	return &MemStore{fences: map[string]int64{}, journals: map[string][]JournalEntry{}, runs: map[string]AgentRun{},
		tools: map[string]ToolInvocation{}, checkpoints: map[string][]Checkpoint{}, ledger: map[string]SideEffect{}, sessions: map[string]SessionRecord{}}
}

func staleErr(token, cur int64, task string) error {
	return herr.New(herr.StaleFencingToken, "fencing token %d is stale (current %d) for task %s", token, cur, task)
}

func (m *MemStore) fenceLocked(tenant, task string, token int64) (int64, error) {
	k := k2(tenant, task)
	cur, ok := m.fences[k]
	if ok && token < cur {
		return cur, staleErr(token, cur, task)
	}
	if !ok || token > cur {
		m.fences[k] = token
		return token, nil
	}
	return cur, nil
}

func (m *MemStore) ClaimFence(_ context.Context, tenant, task string, token int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.fenceLocked(tenant, task, token)
}

func (m *MemStore) AdvanceFence(_ context.Context, tenant, task string, token int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	k := k2(tenant, task)
	if cur, ok := m.fences[k]; ok && token <= cur {
		return herr.New(herr.StaleFencingToken, "resume requires a fencing token greater than %d (got %d)", cur, token)
	}
	m.fences[k] = token
	return nil
}

func (m *MemStore) CurrentFence(_ context.Context, tenant, task string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.fences[k2(tenant, task)], nil
}

func (m *MemStore) AppendJournal(_ context.Context, a JournalAppend, token int64, at time.Time, entryID string) (JournalEntry, error) {
	payload, err := canon.Marshal(a.Payload)
	if err != nil {
		return JournalEntry{}, herr.Wrap(herr.BadInput, err, "journal payload")
	}
	m.mu.Lock()
	if _, err := m.fenceLocked(a.TenantID, a.TaskID, token); err != nil {
		m.mu.Unlock()
		return JournalEntry{}, err
	}
	k := k2(a.TenantID, a.TaskID)
	list := m.journals[k]
	if a.IdempotencyKey != "" {
		for _, e := range list {
			if e.IdempotencyKey == a.IdempotencyKey {
				m.mu.Unlock()
				return e, nil
			}
		}
	}
	prev := GenesisHash
	var seq int64 = 1
	if n := len(list); n > 0 {
		prev = list[n-1].EntryHash
		seq = list[n-1].Seq + 1
	}
	e := JournalEntry{EntryID: entryID, TenantID: a.TenantID, TaskID: a.TaskID, AgentRunID: a.AgentRunID, Seq: seq, Kind: a.Kind,
		Payload: payload, FencingToken: token, IdempotencyKey: a.IdempotencyKey, PrevHash: prev, At: NormTime(at)}
	if e.EntryHash, err = EntryHash(prev, e); err != nil {
		m.mu.Unlock()
		return JournalEntry{}, err
	}
	m.journals[k] = append(list, e)
	hook := m.AfterAppend
	m.mu.Unlock()
	if hook != nil {
		if err := hook(e); err != nil {
			return e, err
		}
	}
	return e, nil
}

func (m *MemStore) ReadJournal(_ context.Context, tenant, task string, after int64) ([]JournalEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []JournalEntry
	for _, e := range m.journals[k2(tenant, task)] {
		if e.Seq > after {
			out = append(out, e)
		}
	}
	return out, nil
}

func (m *MemStore) UpsertRun(_ context.Context, r AgentRun) error {
	if r.SandboxAttestation == "" {
		return herr.New(herr.SandboxNotAttested, "agent run without sandbox attestation")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.runs[k2(r.TenantID, r.AgentRunID)] = r
	return nil
}

func (m *MemStore) GetRun(_ context.Context, tenant, id string) (*AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[k2(tenant, id)]
	if !ok {
		return nil, nil
	}
	return &r, nil
}

func (m *MemStore) RecordToolInvocation(_ context.Context, r ToolInvocation, task string, token int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.fenceLocked(r.TenantID, task, token); err != nil {
		return err
	}
	r.FencingToken = token
	m.tools[k2(r.TenantID, r.ToolCallID)] = r
	return nil
}

func (m *MemStore) ListToolInvocations(_ context.Context, tenant, run string) ([]ToolInvocation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []ToolInvocation
	for _, t := range m.tools {
		if t.TenantID == tenant && t.AgentRunID == run {
			out = append(out, t)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ToolCallID < out[j].ToolCallID
	})
	return out, nil
}

func (m *MemStore) SaveCheckpoint(_ context.Context, cp Checkpoint, token int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.fenceLocked(cp.TenantID, cp.TaskID, token); err != nil {
		return err
	}
	k := k2(cp.TenantID, cp.TaskID)
	for _, c := range m.checkpoints[k] {
		if c.Sequence == cp.Sequence {
			return herr.New(herr.Conflict, "checkpoint sequence %d already exists", cp.Sequence)
		}
	}
	cp.FencingToken = token
	m.checkpoints[k] = append(m.checkpoints[k], cp)
	return nil
}

func (m *MemStore) LatestCheckpoint(_ context.Context, tenant, task string) (*Checkpoint, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var best *Checkpoint
	for _, c := range m.checkpoints[k2(tenant, task)] {
		c := c
		if best == nil || c.Sequence > best.Sequence {
			best = &c
		}
	}
	return best, nil
}

func (m *MemStore) GetCheckpoint(_ context.Context, tenant, id string) (*Checkpoint, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, l := range m.checkpoints {
		for _, c := range l {
			if c.TenantID == tenant && c.CheckpointID == id {
				c := c
				return &c, nil
			}
		}
	}
	return nil, nil
}

func (m *MemStore) ListCheckpoints(_ context.Context, tenant, task string) ([]Checkpoint, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := append([]Checkpoint(nil), m.checkpoints[k2(tenant, task)]...)
	sort.Slice(out, func(i, j int) bool { return out[i].Sequence < out[j].Sequence })
	return out, nil
}

func lk(t, task, key string) string { return t + "\x00" + task + "\x00" + key }

func (m *MemStore) LedgerBegin(_ context.Context, se SideEffect, token int64) (*SideEffect, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.fenceLocked(se.TenantID, se.TaskID, token); err != nil {
		return nil, err
	}
	k := lk(se.TenantID, se.TaskID, se.IdempotencyKey)
	if ex, ok := m.ledger[k]; ok {
		return &ex, nil
	}
	se.Status, se.FencingToken = SEPending, token
	m.ledger[k] = se
	return &se, nil
}

func (m *MemStore) LedgerFinish(_ context.Context, tenant, task, key, status string, result json.RawMessage, at time.Time, token int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.fenceLocked(tenant, task, token); err != nil {
		return err
	}
	k := lk(tenant, task, key)
	se, ok := m.ledger[k]
	if !ok {
		return herr.New(herr.NotFound, "side effect %s not in ledger", key)
	}
	t := NormTime(at)
	se.Status, se.Result, se.CommittedAt, se.FencingToken = status, result, &t, token
	m.ledger[k] = se
	return nil
}

func (m *MemStore) LedgerGet(_ context.Context, tenant, task, key string) (*SideEffect, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	se, ok := m.ledger[lk(tenant, task, key)]
	if !ok {
		return nil, nil
	}
	return &se, nil
}

func (m *MemStore) LedgerPending(_ context.Context, tenant, task string) ([]SideEffect, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []SideEffect
	for _, se := range m.ledger {
		if se.TenantID == tenant && se.TaskID == task && se.Status == SEPending {
			out = append(out, se)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].IdempotencyKey < out[j].IdempotencyKey })
	return out, nil
}

func (m *MemStore) UpsertSession(_ context.Context, s SessionRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, x := range m.sessions {
		if x.TenantID == s.TenantID && x.IdempotencyKey == s.IdempotencyKey && x.SessionID != s.SessionID {
			return herr.New(herr.Conflict, "idempotency key already used by session %s", x.SessionID)
		}
	}
	m.sessions[k2(s.TenantID, s.SessionID)] = s
	return nil
}

func (m *MemStore) GetSession(_ context.Context, tenant, id string) (*SessionRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[k2(tenant, id)]
	if !ok {
		return nil, nil
	}
	return &s, nil
}

func (m *MemStore) FindSessionByIdempotency(_ context.Context, tenant, key string) (*SessionRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.sessions {
		if s.TenantID == tenant && s.IdempotencyKey == key {
			s := s
			return &s, nil
		}
	}
	return nil, nil
}
