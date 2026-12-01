//go:build integration

package loop

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"google.golang.org/protobuf/proto"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
)

// crashStore wraps a Store and fails (after a successful write) when a journal entry of kind is appended once.
type crashStore struct {
	state.Store
	kind  string
	armed atomic.Bool
}

func (c *crashStore) AppendJournal(ctx context.Context, a state.JournalAppend, token int64, at time.Time, id string) (state.JournalEntry, error) {
	e, err := c.Store.AppendJournal(ctx, a, token, at, id)
	if err == nil && a.Kind == c.kind && c.armed.CompareAndSwap(true, false) {
		return e, errors.New("simulated worker crash")
	}
	return e, err
}

func openPg(t *testing.T) *state.PgStore {
	t.Helper()
	url := os.Getenv("MSN_DATABASE_URL")
	if url == "" {
		url = "postgresql://msn:msn_dev_password@localhost:15432/msn"
	}
	ctx := context.Background()
	pg, err := state.NewPgStore(ctx, url)
	if err != nil || pg.Ping(ctx) != nil {
		t.Skipf("postgres not reachable: %v", err)
	}
	_, file, _, _ := runtime.Caller(0)
	sql, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "..", "db", "postgres", "migrations", "0015_harness.sql"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Pool.Exec(ctx, string(sql)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pg.Close)
	return pg
}

// Full loop against PostgreSQL: crash after the side effect committed, resume with a new fencing token from the
// pre-side-effect checkpoint — the side effect is not re-run, the hash chain verifies, the old holder is fenced.
func TestPgCrashResumeWithoutRerunningSideEffect(t *testing.T) {
	pg := openPg(t)
	base := makeContract(t, contractOpts{})
	in := proto.Clone(base).(*commonv1.TaskContract)
	in.TaskId, in.ContractHash = "t_pg_"+strings.ReplaceAll(time.Now().Format("150405.000000"), ".", ""), ""
	c, err := contract.Compile(in, nil)
	if err != nil {
		t.Fatal(err)
	}
	cs := &crashStore{Store: pg, kind: state.KSideEffectCommit}
	cs.armed.Store(true)
	ws := newWorkspace(map[string]string{"src/auth/login.ts": "old\n"})
	tools := newTools(ws)
	h1 := build(t, hopts{store: cs, contract: c, ws: ws, tools: tools, turns: pushScript()})
	if _, err := h1.ctl.RunTask(context.Background(), TaskRequest{Contract: c, FencingToken: 1, Attestation: h1.att}); err == nil || !strings.Contains(err.Error(), "simulated worker crash") {
		t.Fatalf("expected the simulated crash, got %v", err)
	}
	h2 := build(t, hopts{store: pg, contract: c, ws: ws, tools: tools, clock: h1.clock, turns: pushScript()})
	r, err := h2.ctl.ResumeTask(context.Background(), ResumeRequest{Contract: c, FencingToken: 2, Attestation: h2.att})
	if err != nil {
		t.Fatal(err)
	}
	if r.Outcome != ReadyForVerification || tools.count("scm.push") != 1 {
		t.Fatalf("outcome %s pushes %d", r.Outcome, tools.count("scm.push"))
	}
	j, _ := pg.ReadJournal(context.Background(), tenant, c.TaskId, 0)
	if ok, at := state.VerifyChain(j); !ok {
		t.Fatalf("chain broken at %d", at)
	}
	if _, err := pg.AppendJournal(context.Background(), state.JournalAppend{TenantID: tenant, TaskID: c.TaskId, AgentRunID: "x", Kind: state.KExecutorEvent, Payload: map[string]any{}}, 1, time.Now(), "jr_stale_"+c.TaskId); !herr.Is(err, herr.StaleFencingToken) {
		t.Fatalf("stale holder write: %v", err)
	}
	run, _ := pg.GetRun(context.Background(), tenant, r.AgentRunID)
	if run == nil || run.Status != "ready_for_verification" || run.SandboxAttestation == "" {
		t.Fatalf("run %+v", run)
	}
	inv, _ := pg.ListToolInvocations(context.Background(), tenant, r.AgentRunID)
	if len(inv) == 0 {
		t.Fatal("tool invocations not persisted")
	}
}
