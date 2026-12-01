// Package replay rebuilds a session from its journal and re-runs it offline against the MockExecutor (docs/06 §9).
// Recorded executor events become the mock script; tool results, policy decisions, shell analyses, completion-
// guard outcomes, attributions, gates and entropy come from the journal. The replayed decision trace is compared
// with the original, so a change in harness logic (hooks, guard, recovery planning, breakers) shows up as a
// divergence — this is the regression harness for harness changes (docs/06 §10 H3, Loop C).
package replay

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

type pmap = map[string]any

func payloads(j []state.JournalEntry, kind string) []pmap {
	var out []pmap
	for _, e := range j {
		if e.Kind == kind {
			out = append(out, e.Map())
		}
	}
	return out
}

func str(v any) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

// ScriptFromJournal groups recorded executor events by turn (the last run of a turn wins after a resume).
func ScriptFromJournal(j []state.JournalEntry) [][]adapters.Event {
	type tr struct {
		run    int
		events []adapters.Event
	}
	turns := map[int]*tr{}
	run, max := 0, -1
	for _, e := range j {
		if e.Kind == state.KSessionResumed {
			run++
		}
		if e.Kind != state.KExecutorEvent {
			continue
		}
		var p struct {
			Turn  int            `json:"turn"`
			Event adapters.Event `json:"event"`
		}
		if json.Unmarshal(e.Payload, &p) != nil {
			continue
		}
		cur := turns[p.Turn]
		if cur == nil || cur.run != run {
			turns[p.Turn] = &tr{run: run, events: []adapters.Event{p.Event}}
		} else {
			cur.events = append(cur.events, p.Event)
		}
		if p.Turn > max {
			max = p.Turn
		}
	}
	out := make([][]adapters.Event, max+1)
	for i := range out {
		if t := turns[i]; t != nil {
			out[i] = t.events
		}
	}
	return out
}

// DecisionTrace extracts the significant decisions of a run.
func DecisionTrace(j []state.JournalEntry) []string {
	var out []string
	for _, e := range j {
		p := e.Map()
		switch e.Kind {
		case state.KPolicyDecided:
			d, _ := p["decision"].(map[string]any)
			v := str(d["verdict"])
			if v == "" {
				v = str(p["verdict"])
			}
			out = append(out, fmt.Sprintf("policy:%s:%s:%s", str(p["phase"]), firstNon(str(p["approval_key"]), str(p["call_id"]), str(p["action"]), "-"), v))
		case state.KToolDenied:
			out = append(out, "tool.denied:"+str(p["call_id"]))
		case state.KToolCompleted, state.KSideEffectCommit:
			out = append(out, fmt.Sprintf("tool.ok:%s:%v", str(p["call_id"]), p["ok"]))
		case state.KCompletionReject:
			var ks []string
			if bs, ok := p["blockers"].([]any); ok {
				for _, b := range bs {
					if m, ok := b.(map[string]any); ok {
						ks = append(ks, str(m["kind"]))
					}
				}
			}
			sort.Strings(ks)
			out = append(out, "completion.rejected:"+strings.Join(ks, ","))
		case state.KFailureAttributed:
			out = append(out, "attributed:"+str(p["class"]))
		case state.KRecoveryPlanned:
			out = append(out, fmt.Sprintf("recovery:%s:%v", str(p["kind"]), p["escalate"]))
		case state.KBreakerTripped:
			out = append(out, "breaker:"+str(p["kind"]))
		case state.KEscalated:
			out = append(out, "escalated:"+str(p["kind"]))
		case state.KResult:
			out = append(out, "result:"+str(p["outcome"]))
		}
	}
	return out
}

func firstNon(xs ...string) string {
	for _, x := range xs {
		if x != "" {
			return x
		}
	}
	return ""
}

type queue[T any] struct {
	mu    sync.Mutex
	items []T
	i     int
}

func (q *queue[T]) next() (T, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	var z T
	if q.i >= len(q.items) {
		return z, false
	}
	q.i++
	return q.items[q.i-1], true
}

// ---------------------------------------------------------------- recorded collaborators

type recordedPolicy struct {
	byKey map[string]*platformv1.PolicyDecision
}

func (r *recordedPolicy) Evaluate(_ context.Context, q *platformv1.PolicyRequest) (*platformv1.PolicyDecision, error) {
	key := q.Phase + ":"
	switch q.Phase {
	case "TOOL_CALL":
		key += str(q.Args.AsMap()["call"])
	case "REQUEST":
		key += q.Action
	}
	d, ok := r.byKey[key]
	if !ok {
		return nil, fmt.Errorf("no recorded policy decision for %s", key) // ⇒ fail-closed deny in the loop
	}
	return d, nil
}

type recordedTools struct {
	results map[string]adapters.ToolResult
	catalog map[string]loop.ToolDescriptor
}

func (r *recordedTools) Describe(c string, _ map[string]any) (loop.ToolDescriptor, bool) {
	d, ok := r.catalog[c]
	return d, ok
}
func (r *recordedTools) Invoke(_ context.Context, q loop.ToolRequest) (loop.ToolResult, error) {
	res, ok := r.results[q.CallID]
	if !ok {
		return loop.ToolResult{OK: false, ErrorCode: "NOT_FOUND", Message: "no recorded result for " + q.CallID}, nil
	}
	if res.Status == "ok" {
		return loop.ToolResult{OK: true, Backend: "replay"}, nil
	}
	return loop.ToolResult{OK: false, ErrorCode: herr.Code(res.ErrorCode), Message: res.Message}, nil
}
func (r *recordedTools) Reconcile(context.Context, string, loop.ToolRequest) (*loop.ToolResult, error) {
	return nil, nil
}

type recordedGuard struct {
	shell   queue[pmap]
	entropy queue[pmap]
}

func (g *recordedGuard) AnalyzeShell(_ context.Context, r *guardv1.ShellRequest) (*guardv1.ShellAnalysis, error) {
	p, ok := g.shell.next()
	if !ok {
		return &guardv1.ShellAnalysis{ParseOk: true, Verdict: "allow"}, nil
	}
	var reasons []string
	if rs, ok := p["reasons"].([]any); ok {
		for _, x := range rs {
			reasons = append(reasons, str(x))
		}
	}
	return &guardv1.ShellAnalysis{ParseOk: true, Verdict: str(p["verdict"]), Reasons: reasons, SideEffectClass: str(p["side_effect_class"])}, nil
}
func (g *recordedGuard) AuditEntropy(context.Context, *guardv1.EntropyRequest) (*guardv1.EntropyReport, error) {
	p, ok := g.entropy.next()
	within := true
	if ok {
		within, _ = p["within_thresholds"].(bool)
	}
	rep := &guardv1.EntropyReport{WithinThresholds: within}
	if !within {
		rep.Blocking = []*guardv1.EntropyFinding{{Dimension: "replayed", Severity: "blocking", Value: "recorded blocking finding"}}
	}
	return rep, nil
}

type recordedCompletion struct {
	q     queue[[]loop.Blocker]
	guard *recordedGuard
}

func (r *recordedCompletion) Check(ctx context.Context, _ *loop.Session, _ diff.Diff) loop.GuardResult {
	bs, _ := r.q.next()
	var keep []loop.Blocker
	for _, b := range bs {
		if b.Kind != "custom" {
			keep = append(keep, b)
		}
	}
	if keep == nil {
		keep = []loop.Blocker{}
	}
	res := loop.GuardResult{OK: len(keep) == 0, Blockers: keep}
	if res.OK {
		res.Entropy, _ = r.guard.AuditEntropy(ctx, nil)
	}
	return res
}

type recordedAttribution struct{ q queue[pmap] }

func (r *recordedAttribution) Attribute(_ context.Context, q *aiv1.AttributionRequest) (*aiv1.Attribution, error) {
	p, ok := r.q.next()
	if !ok {
		return &aiv1.Attribution{AttributionId: "fa_replay_unknown", FailureClass: "UNKNOWN", Confidence: 0, RootCause: "replay: no recorded attribution", RecoveryKind: "escalate"}, nil
	}
	conf, _ := p["confidence"].(float64)
	var sig []string
	if ss, ok := p["signals"].([]any); ok {
		for _, x := range ss {
			sig = append(sig, str(x))
		}
	}
	// recorded recovery kinds are replayed as suggestions; the planner re-decides (that is what replay tests)
	return &aiv1.Attribution{AttributionId: str(p["attribution_id"]), FailureClass: str(p["class"]), Confidence: conf, RootCause: str(p["root_cause"]),
		RootCauseKey: str(p["root_cause_key"]), Signals: sig, RecoveryKind: str(p["recovery_kind"])}, nil
}

type recordedEvidence struct {
	gates queue[pmap]
	n     int
	mu    sync.Mutex
}

func (r *recordedEvidence) Record(context.Context, *platformv1.RecordEvidenceRequest) (*platformv1.EvidenceRef, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.n++
	return &platformv1.EvidenceRef{EvidenceId: fmt.Sprintf("ev_replay_%d", r.n)}, nil
}
func (r *recordedEvidence) EvaluateGates(context.Context, *platformv1.GatesRequest) (*platformv1.GatesResult, error) {
	p, ok := r.gates.next()
	if !ok {
		return &platformv1.GatesResult{AllPassed: true}, nil
	}
	passed, _ := p["passed"].(bool)
	res := &platformv1.GatesResult{AllPassed: passed}
	if !passed {
		res.Gates = []*platformv1.GateResult{{Gate: "replay", Status: "failed", Reasons: []string{"recorded gate failure"}}}
	}
	return res, nil
}

type replayWorkspace struct {
	mu  sync.Mutex
	fps []string
	i   int
}

func (w *replayWorkspace) Fingerprint(context.Context) (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.fps) == 0 {
		return "replay", nil
	}
	if w.i >= len(w.fps) {
		return w.fps[len(w.fps)-1], nil
	}
	return w.fps[w.i], nil
}
func (w *replayWorkspace) advance() { w.mu.Lock(); w.i++; w.mu.Unlock() }
func (w *replayWorkspace) Diff(context.Context) (diff.Diff, error) {
	return diff.Diff{Files: []diff.FileDiff{{Path: "replay", Status: "modified"}}}, nil
}
func (w *replayWorkspace) ResetEnvironment(context.Context, string) error { return nil }
func (w *replayWorkspace) ResetData(context.Context, string) error        { return nil }

// Options for Replay.
type Options struct {
	Contract *commonv1.TaskContract
	Config   loop.Config // AdapterID "mock" is forced
	Router   router.Config
	Now      func() time.Time
	// ConfigureHooks customizes the hook registry (default: built-in protected hooks).
	ConfigureHooks func(*hooks.Registry)
}

// Report of a replay.
type Report struct {
	Matches     bool         `json:"matches"`
	Original    []string     `json:"original"`
	Replayed    []string     `json:"replayed"`
	Divergences []Divergence `json:"divergences"`
	Result      loop.Result  `json:"result"`
}

// Divergence at an index of the trace.
type Divergence struct {
	Index    int    `json:"index"`
	Original string `json:"original,omitempty"`
	Replayed string `json:"replayed,omitempty"`
}

// Replay re-runs a recorded journal offline and compares decision traces.
func Replay(ctx context.Context, journal []state.JournalEntry, o Options) (Report, error) {
	now := o.Now
	if now == nil {
		start := time.Now()
		if len(journal) > 0 {
			start = journal[0].At
		}
		now = func() time.Time { return start }
	}
	pol := &recordedPolicy{byKey: map[string]*platformv1.PolicyDecision{}}
	for _, p := range payloads(journal, state.KPolicyDecided) {
		d, _ := p["decision"].(map[string]any)
		if d == nil {
			continue // native audits carry no full decision
		}
		key := str(p["phase"]) + ":"
		switch str(p["phase"]) {
		case "TOOL_CALL":
			key += str(p["approval_key"])
		case "REQUEST":
			key += str(p["action"])
		}
		var labels []string
		if ls, ok := d["labels"].([]any); ok {
			for _, l := range ls {
				labels = append(labels, str(l))
			}
		}
		pol.byKey[key] = &platformv1.PolicyDecision{DecisionId: str(d["decision_id"]), Verdict: str(d["verdict"]), Reason: str(d["reason"]), Labels: labels}
	}
	tools := &recordedTools{results: map[string]adapters.ToolResult{}, catalog: map[string]loop.ToolDescriptor{}}
	for _, k := range []string{state.KToolCompleted, state.KSideEffectCommit, state.KToolDenied} {
		for _, e := range journal {
			if e.Kind != k {
				continue
			}
			var p struct {
				CallID     string               `json:"call_id"`
				Capability string               `json:"capability"`
				ToolID     string               `json:"tool_id"`
				SE         string               `json:"side_effect_class"`
				Result     *adapters.ToolResult `json:"result"`
			}
			if json.Unmarshal(e.Payload, &p) != nil {
				continue
			}
			if p.Result != nil {
				tools.results[p.CallID] = *p.Result
			}
			if p.ToolID != "" && p.SE != "" {
				tools.catalog[p.Capability] = loop.ToolDescriptor{ToolID: p.ToolID, Capability: p.Capability, SideEffectClass: p.SE}
			}
		}
	}
	g := &recordedGuard{shell: queue[pmap]{items: payloads(journal, state.KGuardAnalyzed)}, entropy: queue[pmap]{items: payloads(journal, state.KEntropyReported)}}
	// completion guard outcomes per claim: rejected-with-blockers or ok
	var outcomes [][]loop.Blocker
	for i, e := range journal {
		if e.Kind != state.KCompletionClaimed {
			continue
		}
		var bs []loop.Blocker
		for _, n := range journal[i+1:] {
			if n.Kind == state.KCompletionReject {
				var p struct {
					Blockers []loop.Blocker `json:"blockers"`
				}
				_ = json.Unmarshal(n.Payload, &p)
				bs = p.Blockers
				break
			}
			if n.Kind == state.KEntropyReported || n.Kind == state.KGatesEvaluated || n.Kind == state.KResult || n.Kind == state.KCompletionClaimed || n.Kind == state.KFailureAttributed {
				break
			}
		}
		outcomes = append(outcomes, bs)
	}
	fps := []string{}
	for _, p := range payloads(journal, state.KTurnCompleted) {
		fps = append(fps, str(p["fingerprint"]))
	}
	ws := &replayWorkspace{fps: fps}
	script := ScriptFromJournal(journal)
	turns := make([]adapters.MockTurn, len(script))
	for i, evs := range script {
		evs := evs
		turns[i] = adapters.TurnFn(func(c adapters.MockTurnContext) ([]adapters.Event, error) {
			if c.TurnIndex > 0 {
				ws.advance()
			}
			return evs, nil
		})
	}
	exec := adapters.NewMock(adapters.MockOptions{ID: "replay-mock@1", Turns: turns})
	reg := hooks.NewRegistry()
	if o.ConfigureHooks != nil {
		o.ConfigureHooks(reg)
	} else {
		loop.RegisterDefaultHooks(reg)
	}
	store := state.NewMemStore()
	n := 0
	ids := func(p string) string { n++; return fmt.Sprintf("%s_rp%d", p, n) }
	ct := o.Contract
	mgr := sandbox.NewManager(sandbox.ManagerOptions{Driver: sandbox.NewFakeDriver(), Now: now, IDs: func() string { n++; return fmt.Sprintf("rp%d", n) }})
	pb := o.Config.PolicyBundleHash
	if pb == "" {
		pb = "replay"
	}
	box, err := mgr.Create(ctx, sandbox.Spec{TenantID: ct.Scope.TenantId, TaskID: ct.TaskId, ProfileID: sandbox.ReadonlyAnalysis,
		Image: sandbox.ImageRef{Ref: "replay", Digest: "sha256:" + strings.Repeat("0", 64)}, PolicyBundleHash: pb, EgressVars: map[string]string{"org": "replay"}})
	if err != nil {
		return Report{}, err
	}
	att, err := mgr.Attest(ctx, box.SandboxID)
	if err != nil {
		return Report{}, err
	}
	cfg := o.Config
	cfg.AdapterID, cfg.PolicyBundleHash, cfg.CheckpointEveryTurns = "mock", pb, 0
	inbox := &clients.FakeInbox{}
	ctl := loop.New(loop.Deps{Executor: exec, Tools: tools, Workspace: ws, State: &state.Manager{Store: store, Now: now, IDs: ids},
		Hooks: hooks.NewEngine(reg, hooks.Standard), Router: router.New(o.Router), Guard: &recordedCompletion{q: queue[[]loop.Blocker]{items: outcomes}, guard: g},
		Svc: &clients.Set{Policy: pol, Evidence: &recordedEvidence{gates: queue[pmap]{items: payloads(journal, state.KGatesEvaluated)}}, Inbox: inbox, Guard: g,
			Context: &clients.FakeContext{}, Attribution: &recordedAttribution{q: queue[pmap]{items: payloads(journal, state.KFailureAttributed)}}},
		Now: now, IDs: ids}, cfg)
	res, err := ctl.RunTask(ctx, loop.TaskRequest{Contract: ct, FencingToken: 1, Attestation: att})
	if err != nil {
		return Report{}, err
	}
	rj, err := store.ReadJournal(ctx, ct.Scope.TenantId, ct.TaskId, 0)
	if err != nil {
		return Report{}, err
	}
	orig, rep := DecisionTrace(journal), DecisionTrace(rj)
	var div []Divergence
	for i := 0; i < len(orig) || i < len(rep); i++ {
		var a, b string
		if i < len(orig) {
			a = orig[i]
		}
		if i < len(rep) {
			b = rep[i]
		}
		if a != b {
			div = append(div, Divergence{Index: i, Original: a, Replayed: b})
		}
	}
	return Report{Matches: len(div) == 0, Original: orig, Replayed: rep, Divergences: div, Result: res}, nil
}
