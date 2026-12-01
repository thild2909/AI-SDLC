package state

import (
	"context"
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

var idSeq atomic.Int64

func testIDs(prefix string) string {
	return fmt.Sprintf("%s_%d_%d", prefix, time.Now().UnixNano(), idSeq.Add(1))
}

func newManager(s Store) *Manager {
	return &Manager{Store: s, Now: time.Now, IDs: testIDs}
}

// runStoreSuite is shared by MemStore (unit) and PgStore (integration).
func runStoreSuite(t *testing.T, s Store, tenant string) {
	ctx := context.Background()
	task := testIDs("task")
	m := newManager(s)

	t.Run("hash-chained journal with per-task seq and idempotency", func(t *testing.T) {
		j, err := m.Open(ctx, tenant, task, "ar_1", 1)
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 3; i++ {
			if _, err := j.Append(ctx, KExecutorEvent, map[string]any{"i": i, "usd": 0.0000001, "big": 12345678901234, "s": "a\x00<b>&"}); err != nil {
				t.Fatal(err)
			}
		}
		e1, _ := j.Append(ctx, KSideEffectStarted, map[string]any{"k": 1}, "se-start:abc")
		e2, _ := j.Append(ctx, KSideEffectStarted, map[string]any{"k": 2}, "se-start:abc")
		if e1.Seq != e2.Seq || e1.EntryHash != e2.EntryHash {
			t.Fatal("idempotent append must return the original entry")
		}
		all, err := s.ReadJournal(ctx, tenant, task, 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(all) != 4 || all[3].Seq != 4 {
			t.Fatalf("entries %d", len(all))
		}
		if ok, at := VerifyChain(all); !ok {
			t.Fatalf("chain broken at %d", at)
		}
		tampered := append([]JournalEntry(nil), all...)
		tampered[1].Payload = json.RawMessage(`{"i":99}`)
		if ok, at := VerifyChain(tampered); ok || at != 2 {
			t.Fatal("tampering not detected")
		}
		after, _ := s.ReadJournal(ctx, tenant, task, 2)
		if len(after) != 2 {
			t.Fatal("afterSeq filter")
		}
	})

	t.Run("stale fencing tokens rejected on every write; resume needs a strictly higher token", func(t *testing.T) {
		j1, _ := m.Open(ctx, tenant, task, "ar_1", 1)
		if _, err := m.OpenResume(ctx, tenant, task, "ar_1", 1); !herr.Is(err, herr.StaleFencingToken) {
			t.Fatalf("resume with same token: %v", err)
		}
		j5, err := m.OpenResume(ctx, tenant, task, "ar_1", 5)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := j1.Append(ctx, KExecutorEvent, map[string]any{}); !herr.Is(err, herr.StaleFencingToken) {
			t.Fatalf("stale journal write: %v", err)
		}
		if _, err := j1.Checkpoint(ctx, CPPeriodic, map[string]any{}, "fp"); !herr.Is(err, herr.StaleFencingToken) {
			t.Fatalf("stale checkpoint: %v", err)
		}
		if err := j1.RecordTool(ctx, ToolInvocation{ToolCallID: testIDs("c"), ToolID: "x", Capability: "x", SideEffectClass: "SE0", InputHash: "h", Status: "ok"}); !herr.Is(err, herr.StaleFencingToken) {
			t.Fatalf("stale tool record: %v", err)
		}
		if _, err := j1.LedgerBegin(ctx, SideEffect{IdempotencyKey: "k", CallID: "c", Capability: "scm.push", SideEffectClass: "SE2", ArgsHash: "h"}); !herr.Is(err, herr.StaleFencingToken) {
			t.Fatalf("stale ledger: %v", err)
		}
		if _, err := m.Open(ctx, tenant, task, "ar_1", 3); !herr.Is(err, herr.StaleFencingToken) {
			t.Fatalf("stale open: %v", err)
		}
		if _, err := j5.Append(ctx, KExecutorEvent, map[string]any{}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("checkpoints with workspace fingerprint; latest wins", func(t *testing.T) {
		j, _ := m.Open(ctx, tenant, task, "ar_1", 5)
		c1, err := j.Checkpoint(ctx, CPPeriodic, map[string]any{"turn": 1}, "fp1")
		if err != nil {
			t.Fatal(err)
		}
		c2, _ := j.Checkpoint(ctx, CPPause, map[string]any{"turn": 2}, "fp2")
		if c2.Sequence != c1.Sequence+1 || c2.JournalSeq <= c1.JournalSeq {
			t.Fatalf("seq %d/%d journal %d/%d", c1.Sequence, c2.Sequence, c1.JournalSeq, c2.JournalSeq)
		}
		latest, _ := s.LatestCheckpoint(ctx, tenant, task)
		if latest.CheckpointID != c2.CheckpointID || latest.WorkspaceFingerprint != "fp2" || latest.Kind != CPPause {
			t.Fatalf("latest %+v", latest)
		}
		var st map[string]any
		_ = json.Unmarshal(latest.State, &st)
		if st["turn"].(float64) != 2 {
			t.Fatal(st)
		}
		got, _ := s.GetCheckpoint(ctx, tenant, c1.CheckpointID)
		if got == nil || got.Sequence != c1.Sequence {
			t.Fatal("get checkpoint")
		}
		// a fresh journal continues the sequence
		j2, _ := m.Open(ctx, tenant, task, "ar_1", 5)
		c3, _ := j2.Checkpoint(ctx, CPPreSideEffect, map[string]any{}, "fp3")
		if c3.Sequence != c2.Sequence+1 {
			t.Fatal("sequence continuity")
		}
	})

	t.Run("agent runs, tool invocations and the side-effect ledger", func(t *testing.T) {
		run := AgentRun{AgentRunID: testIDs("ar"), TenantID: tenant, TaskID: task, Adapter: "mock", AdapterVersion: "mock@1", HarnessVersion: "0.1.0",
			Model: "m", ModelTier: "balanced", RoutingReasons: []string{"r"}, SandboxAttestation: "att", ContractHash: "h", Status: "running", StartedAt: time.Now()}
		if err := s.UpsertRun(ctx, run); err != nil {
			t.Fatal(err)
		}
		run.Status, run.TokensIn = "ready_for_verification", 42
		_ = s.UpsertRun(ctx, run)
		got, _ := s.GetRun(ctx, tenant, run.AgentRunID)
		if got == nil || got.Status != "ready_for_verification" || got.TokensIn != 42 {
			t.Fatalf("run %+v", got)
		}
		j, _ := m.Open(ctx, tenant, task, run.AgentRunID, 5)
		call := testIDs("call")
		_ = j.RecordTool(ctx, ToolInvocation{ToolCallID: call, ToolID: "t", Capability: "scm.push", SideEffectClass: "SE2", InputHash: "h", Status: "requested"})
		_ = j.RecordTool(ctx, ToolInvocation{ToolCallID: call, ToolID: "t", Capability: "scm.push", SideEffectClass: "SE2", InputHash: "h", Status: "ok", Backend: "github"})
		tools, _ := s.ListToolInvocations(ctx, tenant, run.AgentRunID)
		if len(tools) != 1 || tools[0].Status != "ok" || tools[0].Backend != "github" {
			t.Fatalf("tools %+v", tools)
		}
		key := testIDs("idem")
		se, err := j.LedgerBegin(ctx, SideEffect{IdempotencyKey: key, CallID: call, Capability: "scm.push", SideEffectClass: "SE2", ArgsHash: "h"})
		if err != nil || se.Status != SEPending {
			t.Fatalf("ledger begin %v %+v", err, se)
		}
		again, _ := j.LedgerBegin(ctx, SideEffect{IdempotencyKey: key, CallID: "other", Capability: "scm.push", SideEffectClass: "SE2", ArgsHash: "h"})
		if again.CallID != call {
			t.Fatal("ledger begin must be idempotent by key")
		}
		pend, _ := s.LedgerPending(ctx, tenant, task)
		if len(pend) != 1 {
			t.Fatalf("pending %d", len(pend))
		}
		if err := j.LedgerFinish(ctx, key, SECommitted, map[string]any{"ok": true}); err != nil {
			t.Fatal(err)
		}
		done, _ := s.LedgerGet(ctx, tenant, task, key)
		if done.Status != SECommitted || done.CommittedAt == nil {
			t.Fatalf("%+v", done)
		}
		pend, _ = s.LedgerPending(ctx, tenant, task)
		if len(pend) != 0 {
			t.Fatal("still pending")
		}
	})

	t.Run("agent runs require a sandbox attestation", func(t *testing.T) {
		err := s.UpsertRun(ctx, AgentRun{AgentRunID: testIDs("ar"), TenantID: tenant, TaskID: task, Adapter: "x", AdapterVersion: "x", HarnessVersion: "x",
			Model: "m", ModelTier: "fast", ContractHash: "h", Status: "running", StartedAt: time.Now()})
		if err == nil {
			t.Fatal("run without attestation accepted")
		}
	})

	t.Run("sessions are idempotent by key", func(t *testing.T) {
		key := testIDs("k")
		rec := SessionRecord{SessionID: testIDs("hs"), TenantID: tenant, TaskID: task, WorkItemID: "wi", IdempotencyKey: key, FencingToken: 1, State: "queued",
			Adapter: "mock", SandboxProfile: "dev-build", Contract: json.RawMessage(`{"task_id":"x"}`), ContractHash: "h", CreatedAt: time.Now(), UpdatedAt: time.Now()}
		if err := s.UpsertSession(ctx, rec); err != nil {
			t.Fatal(err)
		}
		rec.State = "running"
		_ = s.UpsertSession(ctx, rec)
		got, _ := s.FindSessionByIdempotency(ctx, tenant, key)
		if got == nil || got.SessionID != rec.SessionID || got.State != "running" {
			t.Fatalf("%+v", got)
		}
		dup := rec
		dup.SessionID = testIDs("hs")
		if err := s.UpsertSession(ctx, dup); err == nil {
			t.Fatal("duplicate idempotency key accepted")
		}
	})
}

func TestMemStore(t *testing.T) { runStoreSuite(t, NewMemStore(), "t_acme") }

type flakyLease struct{ valid bool }

func (f *flakyLease) Validate(context.Context, string, string, int64) (bool, error) {
	return f.valid, nil
}

func TestLeaseValidatorStopsWrites(t *testing.T) {
	ctx := context.Background()
	l := &flakyLease{valid: true}
	m := &Manager{Store: NewMemStore(), Now: time.Now, IDs: testIDs, Lease: l}
	j, err := m.Open(ctx, "t", "task", "ar", 1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := j.Append(ctx, KExecutorEvent, map[string]any{}); err != nil {
		t.Fatal(err)
	}
	l.valid = false
	if _, err := j.Append(ctx, KExecutorEvent, map[string]any{}); !herr.Is(err, herr.StaleFencingToken) {
		t.Fatalf("lease lost: %v", err)
	}
}
