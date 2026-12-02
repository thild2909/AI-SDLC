package loop

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

const (
	tenant       = "t_acme"
	project      = "p_shop"
	policyBundle = "pb_hash_1"
	good         = "export function login(email: string, pw: string) {\n  return checkPassword(email, pw) ? issueToken(email) : null;\n}\n"
)

type testClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *testClock) Now() time.Time          { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *testClock) Advance(d time.Duration) { c.mu.Lock(); c.t = c.t.Add(d); c.mu.Unlock() }

func newClock() *testClock { return &testClock{t: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)} }

var (
	idn   atomic.Int64
	runID = fmt.Sprintf("%x", time.Now().UnixNano())
)

// seqIDs are unique across test processes (integration tests share one Postgres).
func seqIDs(prefix string) string { return fmt.Sprintf("%s_%s_%d", prefix, runID, idn.Add(1)) }

type contractOpts struct {
	tier      commonv1.RiskTier
	autonomy  commonv1.AutonomyLevel
	tokens    int64
	toolCalls int32
	wall      int32
	ownership []string
	role      commonv1.AgentRole
	allowed   []string
}

func makeContract(t *testing.T, o contractOpts) *commonv1.TaskContract {
	t.Helper()
	if o.tier == 0 {
		o.tier = commonv1.RiskTier_RISK_TIER_T1
	}
	if o.autonomy == 0 {
		o.autonomy = commonv1.AutonomyLevel_AUTONOMY_LEVEL_L2
	}
	if o.tokens == 0 {
		o.tokens = 200_000
	}
	if o.toolCalls == 0 {
		o.toolCalls = 100
	}
	if o.wall == 0 {
		o.wall = 3600
	}
	if o.role == 0 {
		o.role = commonv1.AgentRole_AGENT_ROLE_DEVELOPER
	}
	in := &commonv1.TaskContract{TaskId: "t_101", WorkItemId: "wi_1", Scope: &commonv1.TenantScope{TenantId: tenant, ProjectId: project, Principal: "orchestrator"},
		Role: o.role, Goal: "Implement login endpoint — Users can log in with email and password", SpecId: "spec_1", SpecVersion: 2,
		Acceptance: []*commonv1.AcceptanceCriterion{
			{AcId: "AC-1", Statement: "valid credentials return a session token", VerificationMethods: []string{"unit_test", "api_test"}},
			{AcId: "AC-2", Statement: "invalid password returns 401", VerificationMethods: []string{"unit_test"}},
		},
		NonGoals: []string{"SSO"}, RiskTier: o.tier, Autonomy: o.autonomy, OwnershipPaths: o.ownership, AllowedCapabilities: o.allowed,
		Budget: &commonv1.Budget{Tokens: o.tokens, Usd: 5, WallClockSec: o.wall, ToolCalls: o.toolCalls}}
	c, err := contract.Compile(in, nil)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// ---------------------------------------------------------------- fakes

type fakeWorkspace struct {
	mu         sync.Mutex
	files      map[string]string
	baseline   map[string]string
	resets     []string
	dataResets []string
	fpErr      error
}

func newWorkspace(init map[string]string) *fakeWorkspace {
	w := &fakeWorkspace{files: map[string]string{}, baseline: map[string]string{}}
	for k, v := range init {
		w.files[k], w.baseline[k] = v, v
	}
	return w
}

func (w *fakeWorkspace) apply(path, content string) {
	w.mu.Lock()
	w.files[path] = content
	w.mu.Unlock()
}

func (w *fakeWorkspace) Fingerprint(context.Context) (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.fpErr != nil {
		return "", w.fpErr
	}
	return canon.MustHash(w.files), nil
}

func splitLines(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(s, "\n"), "\n")
}

func (w *fakeWorkspace) Diff(context.Context) (diff.Diff, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	paths := map[string]bool{}
	for k := range w.files {
		paths[k] = true
	}
	for k := range w.baseline {
		paths[k] = true
	}
	var keys []string
	for k := range paths {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var files []diff.FileDiff
	for _, p := range keys {
		a, aok := w.baseline[p]
		b, bok := w.files[p]
		if aok == bok && a == b {
			continue
		}
		al, bl := splitLines(a), splitLines(b)
		in := func(l []string, x string) bool {
			for _, y := range l {
				if y == x {
					return true
				}
			}
			return false
		}
		f := diff.FileDiff{Path: p, Status: "modified", AddedLines: []string{}, RemovedLines: []string{}}
		if !aok {
			f.Status = "added"
		} else if !bok {
			f.Status = "deleted"
		}
		for _, l := range bl {
			if !in(al, l) {
				f.AddedLines = append(f.AddedLines, l)
			}
		}
		for _, l := range al {
			if !in(bl, l) {
				f.RemovedLines = append(f.RemovedLines, l)
			}
		}
		files = append(files, f)
	}
	return diff.Diff{Files: files, Unified: diff.Render(files), BaseCommit: "base123"}, nil
}

func (w *fakeWorkspace) ResetEnvironment(_ context.Context, reason string) error {
	w.mu.Lock()
	w.resets = append(w.resets, reason)
	w.mu.Unlock()
	return nil
}
func (w *fakeWorkspace) ResetData(_ context.Context, reason string) error {
	w.mu.Lock()
	w.dataResets = append(w.dataResets, reason)
	w.mu.Unlock()
	return nil
}

type fakeTools struct {
	mu          sync.Mutex
	ws          *fakeWorkspace
	catalog     map[string]ToolDescriptor
	handlers    map[string]func(ToolRequest) ToolResult
	invocations []ToolRequest
	reconciled  []string
	reconcile   *ToolResult
}

func newTools(ws *fakeWorkspace) *fakeTools {
	return &fakeTools{ws: ws, handlers: map[string]func(ToolRequest) ToolResult{}, catalog: map[string]ToolDescriptor{
		"fs.read": {ToolID: "tool.fs.read", Capability: "fs.read", SideEffectClass: "SE0"}, "fs.write": {ToolID: "tool.fs.write", Capability: "fs.write", SideEffectClass: "SE1"},
		"shell.exec": {ToolID: "tool.shell.exec", Capability: "shell.exec", SideEffectClass: "SE1"},
		"test.run":   {ToolID: "tool.test.run", Capability: "test.run", SideEffectClass: "SE0", ProducesChecks: []string{"unit"}},
		"check.run":  {ToolID: "tool.check.run", Capability: "check.run", SideEffectClass: "SE0"},
		"scm.push":   {ToolID: "tool.scm.push", Capability: "scm.push", SideEffectClass: "SE2"},
	}}
}

func (f *fakeTools) Describe(c string, args map[string]any) (ToolDescriptor, bool) {
	d, ok := f.catalog[c]
	if ok && c == "check.run" {
		if id, _ := args["check_id"].(string); id != "" {
			d.ProducesChecks = []string{id}
		}
	}
	return d, ok
}

func (f *fakeTools) Invoke(_ context.Context, r ToolRequest) (ToolResult, error) {
	f.mu.Lock()
	f.invocations = append(f.invocations, r)
	h := f.handlers[r.Capability]
	f.mu.Unlock()
	if r.Capability == "fs.write" {
		p, _ := r.Args["path"].(string)
		c, _ := r.Args["content"].(string)
		f.ws.apply(p, c)
	}
	if h != nil {
		return h(r), nil
	}
	return ToolResult{OK: true, Backend: "local", Trust: "internal", ToolID: "tool." + r.Capability}, nil
}

func (f *fakeTools) Reconcile(_ context.Context, key string, _ ToolRequest) (*ToolResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reconciled = append(f.reconciled, key)
	return f.reconcile, nil
}

func (f *fakeTools) count(c string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, r := range f.invocations {
		if r.Capability == c {
			n++
		}
	}
	return n
}

func (f *fakeTools) caps() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, r := range f.invocations {
		out = append(out, r.Capability)
	}
	return out
}

type fakeLedger struct{ st map[string]string }

func (l *fakeLedger) Statuses(context.Context, *Session, []string) (map[string]string, error) {
	return l.st, nil
}

func passAll(c *commonv1.TaskContract) *fakeLedger {
	m := map[string]string{}
	for _, x := range c.RequiredChecks {
		m[x] = "passed"
	}
	return &fakeLedger{st: m}
}

// ---------------------------------------------------------------- harness

type harness struct {
	ctl       *Controller
	contract  *commonv1.TaskContract
	exec      *adapters.MockExecutor
	ws        *fakeWorkspace
	tools     *fakeTools
	store     state.Store
	policy    *clients.FakePolicy
	evidence  *clients.FakeEvidence
	inbox     *clients.FakeInbox
	events    *clients.FakeEvents
	guard     *clients.FakeGuard
	memory    *clients.FakeMemory
	ctxsvc    *clients.FakeContext
	attr      *clients.FakeAttribution
	clock     *testClock
	att       *sandbox.Attestation
	mgr       *sandbox.Manager
	sandboxID string
	ledger    ChecksLedger
	registry  *hooks.Registry
	busEvents []string
	busData   []map[string]any
}

type hopts struct {
	turns    []adapters.MockTurn
	mock     adapters.MockOptions
	contract *commonv1.TaskContract
	store    state.Store
	ws       *fakeWorkspace
	tools    *fakeTools
	policy   *clients.FakePolicy
	evidence *clients.FakeEvidence
	guard    *clients.FakeGuard
	attr     *clients.FakeAttribution
	inbox    *clients.FakeInbox
	clock    *testClock
	ledger   ChecksLedger
	noLedger bool
	cfg      func(*Config)
	lease    state.LeaseValidator
	gates    []string
	orch     *clients.FakeOrchestrator
	rtr      *router.Router
	second   func(adapter string) (adapters.Executor, error)
}

// withWrites makes nothing special: writes go through fs.write tool calls (harness-mediated).
func build(t *testing.T, o hopts) *harness {
	t.Helper()
	h := &harness{}
	h.clock = o.clock
	if h.clock == nil {
		h.clock = newClock()
	}
	h.contract = o.contract
	if h.contract == nil {
		h.contract = makeContract(t, contractOpts{})
	}
	h.ws = o.ws
	if h.ws == nil {
		h.ws = newWorkspace(map[string]string{"src/auth/login.ts": "export const x = 1;\n"})
	}
	h.tools = o.tools
	if h.tools == nil {
		h.tools = newTools(h.ws)
	}
	h.store = o.store
	if h.store == nil {
		h.store = state.NewMemStore()
	}
	h.policy = o.policy
	if h.policy == nil {
		h.policy = &clients.FakePolicy{}
	}
	h.evidence = o.evidence
	if h.evidence == nil {
		h.evidence = &clients.FakeEvidence{}
	}
	h.guard = o.guard
	if h.guard == nil {
		h.guard = &clients.FakeGuard{}
	}
	h.attr = o.attr
	if h.attr == nil {
		h.attr = &clients.FakeAttribution{}
	}
	h.inbox = o.inbox
	if h.inbox == nil {
		h.inbox = &clients.FakeInbox{}
	}
	h.events, h.memory, h.ctxsvc = &clients.FakeEvents{}, &clients.FakeMemory{}, &clients.FakeContext{}
	h.ledger = o.ledger
	if h.ledger == nil && !o.noLedger {
		h.ledger = passAll(h.contract)
	}
	mo := o.mock
	mo.Turns = o.turns
	h.exec = adapters.NewMock(mo)
	h.registry = hooks.NewRegistry()
	RegisterDefaultHooks(h.registry)
	sm := &state.Manager{Store: h.store, Now: h.clock.Now, IDs: seqIDs, Lease: o.lease}
	// attested sandbox from the real Sandbox Manager with a fake driver
	h.mgr = sandbox.NewManager(sandbox.ManagerOptions{Driver: sandbox.NewFakeDriver(), Now: h.clock.Now})
	box, err := h.mgr.Create(context.Background(), sandbox.Spec{TenantID: tenant, TaskID: h.contract.TaskId, ProfileID: sandbox.DevBuild,
		Image: sandbox.ImageRef{Ref: "registry.msn.internal/dev-build", Digest: "sha256:" + strings.Repeat("a", 64)}, PolicyBundleHash: policyBundle, EgressVars: map[string]string{"org": "acme"}})
	if err != nil {
		t.Fatal(err)
	}
	h.sandboxID = box.SandboxID
	if h.att, err = h.mgr.Attest(context.Background(), box.SandboxID); err != nil {
		t.Fatal(err)
	}
	var cg *CompletionGuard
	if o.noLedger {
		cg = &CompletionGuard{Guard: h.guard}
	} else {
		cg = &CompletionGuard{Guard: h.guard, Ledger: h.ledger}
	}
	cfg := Config{HarnessVersion: "0.1.0", AdapterID: "mock", PolicyBundleHash: policyBundle, CheckpointEveryTurns: 0}
	if o.gates != nil {
		g := o.gates
		cfg.Gates = func(commonv1.RiskTier) []string { return g }
	}
	if o.cfg != nil {
		o.cfg(&cfg)
	}
	rtr := o.rtr
	if rtr == nil {
		rtr = router.New(router.Config{})
	}
	svc := &clients.Set{Policy: h.policy, Evidence: h.evidence, Inbox: h.inbox, Events: h.events, Guard: h.guard, Context: h.ctxsvc, Memory: h.memory, Attribution: h.attr}
	if o.orch != nil {
		svc.Orchestrator = o.orch
	}
	h.ctl = New(Deps{Executor: h.exec, Tools: h.tools, Workspace: h.ws, State: sm, Hooks: hooks.NewEngine(h.registry, hooks.Standard),
		Router: rtr, Guard: cg, SecondExecutor: o.second,
		Svc:         svc,
		SandboxLive: func() error { return h.mgr.Verify(h.sandboxID) },
		Now:         h.clock.Now, IDs: seqIDs,
		OnEvent: func(typ string, data map[string]any) {
			h.busEvents = append(h.busEvents, typ)
			h.busData = append(h.busData, data)
		}}, cfg)
	return h
}

func (h *harness) run(t *testing.T, token int64) Result {
	t.Helper()
	r, err := h.ctl.RunTask(context.Background(), TaskRequest{Contract: h.contract, FencingToken: token, Attestation: h.att})
	if err != nil {
		t.Fatalf("RunTask: %v", err)
	}
	return r
}

func (h *harness) journal(t *testing.T) []state.JournalEntry {
	t.Helper()
	j, err := h.store.ReadJournal(context.Background(), tenant, h.contract.TaskId, 0)
	if err != nil {
		t.Fatal(err)
	}
	return j
}

func kinds(j []state.JournalEntry) map[string]int {
	m := map[string]int{}
	for _, e := range j {
		m[e.Kind]++
	}
	return m
}

func codeOf(err error) herr.Code { return herr.CodeOf(err) }

// shortcut event builders
var (
	text  = adapters.Ev.Text
	tool  = adapters.Ev.Tool
	claim = adapters.Ev.Claim
	usage = adapters.Ev.Usage
	turn  = adapters.Turn
)

func write(path, content, id string) adapters.Event {
	return tool("fs.write", map[string]any{"path": path, "content": content}, id)
}
