package state

import (
	"context"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// runAdminSuite is shared by MemStore (unit) and PgStore (integration, RLS).
func runAdminSuite(t *testing.T, s Store) {
	t.Helper()
	ctx := context.Background()
	a, b := testIDs("t_adm_a"), testIDs("t_adm_b")
	base := time.Now().Add(-time.Hour).UTC().Truncate(time.Microsecond)
	mk := func(tenant, id, st, role, adapter string, i int) SessionRecord {
		return SessionRecord{SessionID: id, TenantID: tenant, TaskID: "task_" + id, WorkItemID: "wi_1", IdempotencyKey: "k_" + id, FencingToken: 1, State: st,
			Adapter: adapter, SandboxProfile: "dev-build", Contract: []byte(`{"taskId":"task_` + id + `","role":"` + role + `"}`), ContractHash: "h",
			CreatedAt: base.Add(time.Duration(i) * time.Second), UpdatedAt: base}
	}
	recs := []SessionRecord{
		mk(a, testIDs("s1"), "running", "AGENT_ROLE_DEVELOPER", "mock", 1),
		mk(a, testIDs("s2"), "paused", "AGENT_ROLE_QA", "mock", 2),
		mk(a, testIDs("s3"), "failed", "AGENT_ROLE_DEVELOPER", "codex", 3),
		mk(b, testIDs("s4"), "running", "AGENT_ROLE_DEVELOPER", "mock", 4),
	}
	for _, r := range recs {
		if err := s.UpsertSession(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	all, err := s.ListSessions(ctx, a, SessionFilter{})
	if err != nil || len(all) != 3 || all[0].SessionID != recs[2].SessionID || all[2].SessionID != recs[0].SessionID {
		t.Fatalf("newest first, tenant scoped: %v %+v", err, all)
	}
	for _, r := range all {
		if r.TenantID != a {
			t.Fatal("cross-tenant row listed")
		}
	}
	if got, _ := s.ListSessions(ctx, a, SessionFilter{States: []string{"running", "paused"}}); len(got) != 2 {
		t.Fatalf("states: %d", len(got))
	}
	if got, _ := s.ListSessions(ctx, a, SessionFilter{Role: "AGENT_ROLE_QA"}); len(got) != 1 || got[0].SessionID != recs[1].SessionID {
		t.Fatalf("role: %+v", got)
	}
	if got, _ := s.ListSessions(ctx, a, SessionFilter{Adapter: "codex"}); len(got) != 1 {
		t.Fatalf("adapter: %d", len(got))
	}
	if got, _ := s.ListSessions(ctx, a, SessionFilter{TaskID: recs[0].TaskID}); len(got) != 1 {
		t.Fatalf("task: %d", len(got))
	}
	if got, _ := s.ListSessions(ctx, a, SessionFilter{Limit: 2, Offset: 2}); len(got) != 1 || got[0].SessionID != recs[0].SessionID {
		t.Fatalf("paging: %+v", got)
	}
	if got, _ := s.ListSessions(ctx, b, SessionFilter{}); len(got) != 1 {
		t.Fatalf("tenant b: %d", len(got))
	}

	sid := recs[1].SessionID
	r1 := ResumeRequest{RequestID: testIDs("rr"), TenantID: a, SessionID: sid, TaskID: recs[1].TaskID, CheckpointID: "cp_1", RequestedBy: "user:lead", Reason: "retry",
		Status: RRPending, CreatedAt: base}
	if err := s.SaveResumeRequest(ctx, r1); err != nil {
		t.Fatal(err)
	}
	r2 := r1
	r2.RequestID = testIDs("rr")
	if err := s.SaveResumeRequest(ctx, r2); !herr.Is(err, herr.Conflict) {
		t.Fatalf("second pending request must conflict: %v", err)
	}
	now := base.Add(time.Minute)
	r1.Status, r1.ResolvedAt, r1.HonouredFencingToken, r1.Note = RRHonoured, &now, 7, "honoured by Resume"
	if err := s.SaveResumeRequest(ctx, r1); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveResumeRequest(ctx, r2); err != nil {
		t.Fatalf("pending after resolution: %v", err)
	}
	got, err := s.ListResumeRequests(ctx, a, sid)
	if err != nil || len(got) != 2 {
		t.Fatalf("%v %+v", err, got)
	}
	var honoured *ResumeRequest
	for i := range got {
		if got[i].RequestID == r1.RequestID {
			honoured = &got[i]
		}
	}
	if honoured == nil || honoured.Status != RRHonoured || honoured.HonouredFencingToken != 7 || honoured.ResolvedAt == nil || honoured.Note == "" {
		t.Fatalf("honoured %+v", honoured)
	}
	if other, _ := s.ListResumeRequests(ctx, b, sid); len(other) != 0 {
		t.Fatal("cross-tenant resume requests visible")
	}
}

func TestMemAdminSuite(t *testing.T) { runAdminSuite(t, NewMemStore()) }

func TestMemListSessionsRequiresTenant(t *testing.T) {
	if _, err := NewMemStore().ListSessions(context.Background(), "", SessionFilter{}); !herr.Is(err, herr.BadInput) {
		t.Fatal(err)
	}
}
