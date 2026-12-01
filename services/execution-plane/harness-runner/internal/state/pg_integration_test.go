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
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// PgTestURL is the compose database (override with MSN_DATABASE_URL).
func PgTestURL() string {
	if u := os.Getenv("MSN_DATABASE_URL"); u != "" {
		return u
	}
	return "postgresql://msn:msn_dev_password@localhost:15432/msn"
}

// ApplyHarnessMigration applies db/postgres/migrations/0015_harness.sql (idempotent) so tests do not depend on migrate.py.
func ApplyHarnessMigration(t *testing.T, s *PgStore) {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	path := filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "..", "db", "postgres", "migrations", "0015_harness.sql")
	sql, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(context.Background(), string(sql)); err != nil {
		t.Fatalf("apply 0015: %v", err)
	}
}

func openPg(t *testing.T) *PgStore {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	s, err := NewPgStore(ctx, PgTestURL())
	if err != nil {
		t.Skipf("postgres: %v", err)
	}
	if err := s.Ping(ctx); err != nil {
		t.Skipf("postgres not reachable: %v", err)
	}
	ApplyHarnessMigration(t, s)
	t.Cleanup(s.Close)
	return s
}

func TestPgStoreSuite(t *testing.T) {
	s := openPg(t)
	runStoreSuite(t, s, testIDs("t_it"))
}

func TestPgRLSIsolation(t *testing.T) {
	s := openPg(t)
	ctx := context.Background()
	a, b := testIDs("t_a"), testIDs("t_b")
	task := testIDs("task")
	m := newManager(s)
	ja, err := m.Open(ctx, a, task, "ar_a", 1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ja.Append(ctx, KExecutorEvent, map[string]any{"secret": "tenant-a"}); err != nil {
		t.Fatal(err)
	}
	if _, err := ja.Checkpoint(ctx, CPPeriodic, map[string]any{"x": 1}, "fp"); err != nil {
		t.Fatal(err)
	}
	_ = s.UpsertRun(ctx, AgentRun{AgentRunID: "ar_" + a, TenantID: a, TaskID: task, Adapter: "mock", AdapterVersion: "1", HarnessVersion: "1", Model: "m", ModelTier: "fast",
		SandboxAttestation: "att", ContractHash: "h", Status: "running", StartedAt: time.Now()})

	// Tenant B sees nothing of tenant A (same task id, same run id lookups).
	if got, _ := s.ReadJournal(ctx, b, task, 0); len(got) != 0 {
		t.Fatalf("RLS leak: tenant B read %d journal entries of tenant A", len(got))
	}
	if cp, _ := s.LatestCheckpoint(ctx, b, task); cp != nil {
		t.Fatal("RLS leak: checkpoint")
	}
	if r, _ := s.GetRun(ctx, b, "ar_"+a); r != nil {
		t.Fatal("RLS leak: agent run")
	}
	// Even an unfiltered query under tenant B's session returns only B rows.
	var n int
	_ = s.WithTenant(ctx, b, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT count(*) FROM exec.journal WHERE task_id=$1`, task).Scan(&n)
	})
	if n != 0 {
		t.Fatalf("RLS leak: %d rows", n)
	}
	// Writing a row for tenant A while scoped to tenant B is rejected by the WITH CHECK clause.
	err = s.WithTenant(ctx, b, func(tx pgx.Tx) error {
		_, e := tx.Exec(ctx, `INSERT INTO exec.task_fences (tenant_id, task_id, fencing_token) VALUES ($1,$2,1)`, a, testIDs("x"))
		return mapPgErr(e)
	})
	if err == nil {
		t.Fatal("cross-tenant write accepted")
	}
	// Tenant B has its own independent fence for the same task id.
	if _, err := m.Open(ctx, b, task, "ar_b", 1); err != nil {
		t.Fatalf("tenant B fence: %v", err)
	}
}

func TestPgJournalAppendOnly(t *testing.T) {
	s := openPg(t)
	ctx := context.Background()
	tenant, task := testIDs("t"), testIDs("task")
	j, _ := newManager(s).Open(ctx, tenant, task, "ar", 1)
	_, _ = j.Append(ctx, KExecutorEvent, map[string]any{"a": 1})
	err := s.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		_, e := tx.Exec(ctx, `UPDATE exec.journal SET kind='x' WHERE tenant_id=$1 AND task_id=$2`, tenant, task)
		return mapPgErr(e)
	})
	if !herr.Is(err, herr.PermissionDenied) {
		t.Fatalf("journal UPDATE must be refused for the app role: %v", err)
	}
	err = s.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		_, e := tx.Exec(ctx, `DELETE FROM exec.journal WHERE tenant_id=$1`, tenant)
		return mapPgErr(e)
	})
	if !herr.Is(err, herr.PermissionDenied) {
		t.Fatalf("journal DELETE must be refused: %v", err)
	}
}
