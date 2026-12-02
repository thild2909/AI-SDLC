package service

import (
	"context"
	"strings"
	"testing"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
)

func withCheck() []adapters.MockTurn {
	return []adapters.MockTurn{
		adapters.Turn(adapters.Ev.Tool("fs.write", map[string]any{"path": "src/a.ts", "content": "export const a = 2;"}, "w1"),
			adapters.Ev.Tool("check.run", map[string]any{"check_id": "unit:AC-1", "command": "npm test"}, "k1")),
		adapters.Turn(adapters.Ev.Claim("done")),
	}
}

func overlayPBFor(t *testing.T) *harnessv1.CandidateOverlay {
	t.Helper()
	p, err := structpb.NewStruct(map[string]any{"append_markdown": "Always test 401 paths first."})
	if err != nil {
		t.Fatal(err)
	}
	return &harnessv1.CandidateOverlay{CandidateId: "cand_7", Kind: "skill", Target: "skill:auth-tests", Payload: p}
}

func TestOutcomeCarriesJournalDerivedTrialRecord(t *testing.T) {
	e := newEnv(t, withCheck)
	ts, err := e.svc.StartTask(context.Background(), &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true)})
	if err != nil {
		t.Fatal(err)
	}
	o := await(t, e.svc, ref(ts))
	if o.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION {
		t.Fatalf("%+v", o)
	}
	caps := map[string]bool{}
	for _, tc := range o.ToolCalls {
		caps[tc.Capability] = true
	}
	if !caps["fs.write"] || !caps["check.run"] {
		t.Fatalf("tool calls %+v", o.ToolCalls)
	}
	if len(o.Checks) != 1 || o.Checks[0].CheckId != "unit:AC-1" || o.Checks[0].Command != "npm test" || o.Checks[0].CallId == "" {
		t.Fatalf("checks %+v", o.Checks)
	}
	if len(o.ChangedFiles) != 1 || o.ChangedFiles[0].Path != "src/a.ts" || o.ChangedFiles[0].Status != "M" || o.ChangedFiles[0].Additions != 1 || o.ChangedFiles[0].Deletions != 1 {
		t.Fatalf("changed files %+v", o.ChangedFiles)
	}
	if o.CandidateOverlay != nil {
		t.Fatal("no overlay was sent")
	}
	// persisted with the outcome (re-adopted sessions answer from the store)
	sr, _ := e.store.GetSession(context.Background(), "t_acme", ts.SessionId)
	if sr == nil || len(sr.Outcome) == 0 {
		t.Fatal("outcome not persisted")
	}
}

func TestCheckResultExitCode(t *testing.T) {
	res, _ := structpb.NewStruct(map[string]any{"items": []any{map[string]any{"exit_code": 2.0, "timed_out": true}}})
	args, _ := structpb.NewStruct(map[string]any{"argv": []any{"go", "test", "./..."}})
	c := checkResult(&harnessv1.ToolCallStep{Capability: "test.run", Status: "error", Args: args, Result: res})
	if c == nil || c.Command != "go test ./..." || c.ExitCode == nil || *c.ExitCode != 2 || !c.TimedOut {
		t.Fatalf("%+v", c)
	}
	if c := checkResult(&harnessv1.ToolCallStep{Capability: "check.run", Status: "denied"}); c == nil || c.ExitCode != nil {
		t.Fatalf("unknown exit code must stay unset: %+v", c)
	}
	if checkResult(&harnessv1.ToolCallStep{Capability: "fs.write"}) != nil {
		t.Fatal("not a check")
	}
}

func TestCandidateOverlayOnlyForAllowedTenants(t *testing.T) {
	ctx := context.Background()
	// default: only the benchmark tenant — t_acme (a customer tenant) is refused before anything runs
	e := newEnv(t, happy)
	_, err := e.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true), CandidateOverlay: overlayPBFor(t)})
	if status.Code(err) != codes.PermissionDenied {
		t.Fatalf("overlay on a non-bench tenant must be refused: %v", err)
	}
	if len(e.driver.Created) != 0 {
		t.Fatal("refused before provisioning")
	}
	// explicitly allowed: applied, journaled and echoed on the outcome
	e2 := newEnv(t, happy, func(o *Options) { o.CandidateOverlayTenants = []string{"t_acme"} })
	ts, err := e2.svc.StartTask(ctx, &harnessv1.StartTaskRequest{IdempotencyKey: "k", FencingToken: 1, Contract: contractPB(true), CandidateOverlay: overlayPBFor(t)})
	if err != nil {
		t.Fatal(err)
	}
	o := await(t, e2.svc, ref(ts))
	if o.Outcome != harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION {
		t.Fatalf("%+v", o)
	}
	if co := o.CandidateOverlay; co == nil || co.CandidateId != "cand_7" || co.Kind != "skill" || co.Target != "skill:auth-tests" {
		t.Fatalf("overlay echo %+v", o.CandidateOverlay)
	}
	e2.mu.Lock()
	sp := e2.execs[0].Started[0].SystemPrompt
	e2.mu.Unlock()
	if want := `<msn:skill name="auth-tests" candidate="cand_7">`; !strings.Contains(sp, want) {
		t.Fatalf("skill named by target, applied to the system prompt:\n%s", sp)
	}
	// "*" opts every tenant in
	if !(&Service{O: Options{CandidateOverlayTenants: []string{"*"}}}).overlayAllowed("anyone") {
		t.Fatal("* allows all")
	}
	if (&Service{}).overlayAllowed("t_acme") || !(&Service{}).overlayAllowed(BenchTenant) {
		t.Fatal("default: bench tenant only")
	}
}
