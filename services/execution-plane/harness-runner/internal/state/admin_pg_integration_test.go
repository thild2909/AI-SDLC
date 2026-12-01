//go:build integration

package state

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// ApplyHarnessOpsMigration applies db/postgres/migrations/0020_harness_ops.sql (idempotent).
func ApplyHarnessOpsMigration(t *testing.T, s *PgStore) {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	sql, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "..", "db", "postgres", "migrations", "0020_harness_ops.sql"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(context.Background(), string(sql)); err != nil {
		t.Fatalf("apply 0020: %v", err)
	}
}

func TestPgAdminSuite(t *testing.T) {
	s := openPg(t)
	ApplyHarnessOpsMigration(t, s)
	runAdminSuite(t, s)
}

func TestPgResumeRequestsRLS(t *testing.T) {
	s := openPg(t)
	ApplyHarnessOpsMigration(t, s)
	ctx := context.Background()
	a, b := testIDs("t_rr_a"), testIDs("t_rr_b")
	r := ResumeRequest{RequestID: testIDs("rr"), TenantID: a, SessionID: testIDs("s"), TaskID: "task", CheckpointID: "cp", RequestedBy: "user:x", Reason: "r", Status: RRPending, CreatedAt: time.Now()}
	if err := s.SaveResumeRequest(ctx, r); err != nil {
		t.Fatal(err)
	}
	var n int
	_ = s.WithTenant(ctx, b, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT count(*) FROM exec.harness_resume_requests WHERE request_id = $1`, r.RequestID).Scan(&n)
	})
	if n != 0 {
		t.Fatal("RLS leak: resume request visible to another tenant")
	}
	err := s.WithTenant(ctx, b, func(tx pgx.Tx) error {
		_, e := tx.Exec(ctx, `INSERT INTO exec.harness_resume_requests (request_id, tenant_id, session_id, task_id, checkpoint_id, requested_by, reason, status)
			VALUES ($1,$2,'s','t','cp','u','r','pending')`, testIDs("rr"), a)
		return mapPgErr(e)
	})
	if err == nil {
		t.Fatal("cross-tenant insert accepted")
	}
	// a pending → resolved transition must carry resolved_at (CHECK)
	err = s.WithTenant(ctx, a, func(tx pgx.Tx) error {
		_, e := tx.Exec(ctx, `UPDATE exec.harness_resume_requests SET status='honoured' WHERE request_id=$1`, r.RequestID)
		return mapPgErr(e)
	})
	if err == nil {
		t.Fatal("resolved request without resolved_at accepted")
	}
}
