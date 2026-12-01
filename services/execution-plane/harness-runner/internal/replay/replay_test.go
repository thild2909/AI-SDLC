package replay

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

type ws struct{ files map[string]string }

func (w *ws) Fingerprint(context.Context) (string, error) { return canon.MustHash(w.files), nil }
func (w *ws) Diff(context.Context) (diff.Diff, error) {
	var fs []diff.FileDiff
	for p, c := range w.files {
		fs = append(fs, diff.FileDiff{Path: p, Status: "added", AddedLines: strings.Split(c, "\n")})
	}
	return diff.Diff{Files: fs, Unified: diff.Render(fs)}, nil
}
func (w *ws) ResetEnvironment(context.Context, string) error { return nil }
func (w *ws) ResetData(context.Context, string) error        { return nil }

type tools struct{ w *ws }

var cat = map[string]loop.ToolDescriptor{
	"fs.write": {ToolID: "t.fs.write", Capability: "fs.write", SideEffectClass: "SE1"}, "shell.exec": {ToolID: "t.shell", Capability: "shell.exec", SideEffectClass: "SE1"},
	"scm.push": {ToolID: "t.push", Capability: "scm.push", SideEffectClass: "SE2"},
}

func (t *tools) Describe(c string, _ map[string]any) (loop.ToolDescriptor, bool) {
	d, ok := cat[c]
	return d, ok
}
func (t *tools) Invoke(_ context.Context, r loop.ToolRequest) (loop.ToolResult, error) {
	if r.Capability == "fs.write" {
		t.w.files[fmt.Sprint(r.Args["path"])] = fmt.Sprint(r.Args["content"])
	}
	return loop.ToolResult{OK: true}, nil
}
func (t *tools) Reconcile(context.Context, string, loop.ToolRequest) (*loop.ToolResult, error) {
	return nil, nil
}

func record(t *testing.T) ([]state.JournalEntry, *commonv1.TaskContract) {
	t.Helper()
	c, err := contract.Compile(&commonv1.TaskContract{TaskId: "t_1", WorkItemId: "wi", Scope: &commonv1.TenantScope{TenantId: "t", ProjectId: "p"},
		Role: commonv1.AgentRole_AGENT_ROLE_DEVELOPER, Goal: "g", Acceptance: []*commonv1.AcceptanceCriterion{{AcId: "AC-1", Statement: "s"}},
		RiskTier: commonv1.RiskTier_RISK_TIER_T1, Budget: &commonv1.Budget{Tokens: 100000}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	now := func() time.Time { return time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC) }
	store := state.NewMemStore()
	n := 0
	ids := func(p string) string { n++; return fmt.Sprintf("%s_%d", p, n) }
	w := &ws{files: map[string]string{}}
	exec := adapters.NewMock(adapters.MockOptions{Turns: []adapters.MockTurn{
		adapters.Turn(adapters.Ev.Tool("fs.write", map[string]any{"path": "src/a.ts", "content": "export const a = 1;"}, "w1"),
			adapters.Ev.Tool("shell.exec", map[string]any{"command": "npm test && git push --force"}, "s1"),
			adapters.Ev.Tool("scm.push", map[string]any{}, "p1")),
		adapters.Turn(adapters.Ev.Claim("done")),
		adapters.Turn(adapters.Ev.Claim("done again")),
	}})
	pol := &clients.FakePolicy{Rule: func(r *platformv1.PolicyRequest) (string, string, error) {
		if r.Action == "scm.push" {
			return "deny", "no push", nil
		}
		return "allow", "", nil
	}}
	ev := &clients.FakeEvidence{Gates: []*platformv1.GatesResult{{AllPassed: false, Gates: []*platformv1.GateResult{{Gate: "G3", Status: "failed", Reasons: []string{"ECONNREFUSED registry"}}}}, {AllPassed: true}}}
	reg := hooks.NewRegistry()
	loop.RegisterDefaultHooks(reg)
	mgr := sandbox.NewManager(sandbox.ManagerOptions{Driver: sandbox.NewFakeDriver(), Now: now})
	box, _ := mgr.Create(context.Background(), sandbox.Spec{TenantID: "t", TaskID: "t_1", ProfileID: sandbox.DevBuild, Image: sandbox.ImageRef{Ref: "r", Digest: "sha256:" + strings.Repeat("c", 64)}, PolicyBundleHash: "pb", EgressVars: map[string]string{"org": "o"}})
	att, _ := mgr.Attest(context.Background(), box.SandboxID)
	req := map[string]string{}
	for _, x := range c.RequiredChecks {
		req[x] = "passed"
	}
	g := &clients.FakeGuard{}
	ctl := loop.New(loop.Deps{Executor: exec, Tools: &tools{w}, Workspace: w, State: &state.Manager{Store: store, Now: now, IDs: ids},
		Hooks: hooks.NewEngine(reg, hooks.Standard), Router: router.New(router.Config{}), Guard: &loop.CompletionGuard{Guard: g, Ledger: ledger(req)},
		Svc: &clients.Set{Policy: pol, Evidence: ev, Inbox: &clients.FakeInbox{}, Guard: g, Context: &clients.FakeContext{}, Attribution: &clients.FakeAttribution{}},
		Now: now, IDs: ids}, loop.Config{AdapterID: "mock", PolicyBundleHash: "pb"})
	r, err := ctl.RunTask(context.Background(), loop.TaskRequest{Contract: c, FencingToken: 1, Attestation: att})
	if err != nil || r.Outcome != loop.ReadyForVerification {
		t.Fatalf("original: %v %+v", err, r)
	}
	j, _ := store.ReadJournal(context.Background(), "t", "t_1", 0)
	return j, c
}

type ledger map[string]string

func (l ledger) Statuses(context.Context, *loop.Session, []string) (map[string]string, error) {
	return l, nil
}

func TestScriptFromJournal(t *testing.T) {
	j, _ := record(t)
	s := ScriptFromJournal(j)
	if len(s) != 3 || s[0][0].CallID != "w1" || s[1][0].Type != adapters.EvCompletionClaim {
		t.Fatalf("%+v", s)
	}
}

func TestReplayReproducesDecisionTrace(t *testing.T) {
	j, c := record(t)
	rep, err := Replay(context.Background(), j, Options{Contract: c, Config: loop.Config{PolicyBundleHash: "pb"}})
	if err != nil {
		t.Fatal(err)
	}
	if !rep.Matches {
		t.Fatalf("divergences: %+v\norig %v\nrepl %v", rep.Divergences, rep.Original, rep.Replayed)
	}
	joined := strings.Join(rep.Original, " ")
	for _, want := range []string{"tool.denied:s1", "tool.denied:p1", "attributed:ENV", "recovery:reset_env:false", "result:ready_for_verification"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("trace %v missing %s", rep.Original, want)
		}
	}
}

func TestReplayDetectsHarnessRegression(t *testing.T) {
	j, c := record(t)
	// a harness change that removes the autonomy guardrail hook shows up as a divergence
	rep, err := Replay(context.Background(), j, Options{Contract: c, Config: loop.Config{PolicyBundleHash: "pb"}, ConfigureHooks: func(r *hooks.Registry) {
		loop.RegisterDefaultHooks(r)
		r.Unregister("msn.autonomy-guardrails")
	}})
	if err != nil {
		t.Fatal(err)
	}
	if rep.Matches || len(rep.Divergences) == 0 {
		t.Fatal("regression not detected")
	}
}
