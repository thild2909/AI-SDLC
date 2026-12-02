package adapters

import (
	"context"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"time"
)

// Verdict of one probe: observed vs declared.
type Verdict string

const (
	Pass  Verdict = "PASS"
	Drift Verdict = "DRIFT"
	Fail  Verdict = "FAIL"
)

// Observation is what a probe saw.
type Observation struct {
	Observed any
	Detail   string
}

// Probe observes one capability of an executor.
type Probe struct {
	Capability string // json name in Capabilities
	Run        func(ctx context.Context, ex Executor) (Observation, error)
}

// BenchResult per capability.
type BenchResult struct {
	Capability string  `json:"capability"`
	Declared   any     `json:"declared"`
	Observed   any     `json:"observed"`
	Verdict    Verdict `json:"verdict"`
	Detail     string  `json:"detail"`
}

// BenchReport for one executor.
type BenchReport struct {
	ExecutorID string        `json:"executor_id"`
	Declared   Capabilities  `json:"declared"`
	Results    []BenchResult `json:"results"`
	Untested   []string      `json:"untested"`
	Pass       int           `json:"pass"`
	Drift      int           `json:"drift"`
	Fail       int           `json:"fail"`
	Conformant bool          `json:"conformant"`
}

// declaredMap returns capability json-name → declared value.
func declaredMap(c Capabilities) map[string]any {
	out := map[string]any{}
	v := reflect.ValueOf(c)
	t := v.Type()
	for i := 0; i < t.NumField(); i++ {
		name := strings.Split(t.Field(i).Tag.Get("json"), ",")[0]
		out[name] = v.Field(i).Interface()
	}
	return out
}

// RunBench runs probes with a per-probe timeout.
func RunBench(ctx context.Context, ex Executor, probes []Probe, timeout time.Duration) BenchReport {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	decl := ex.Capabilities()
	dm := declaredMap(decl)
	rep := BenchReport{ExecutorID: ex.ID(), Declared: decl}
	tested := map[string]bool{}
	for _, p := range probes {
		d := dm[p.Capability]
		tested[p.Capability] = true
		pctx, cancel := context.WithTimeout(ctx, timeout)
		type res struct {
			o   Observation
			err error
		}
		ch := make(chan res, 1)
		go func() { o, err := p.Run(pctx, ex); ch <- res{o, err} }()
		var r res
		select {
		case r = <-ch:
		case <-pctx.Done():
			r = res{err: fmt.Errorf("probe timed out after %s", timeout)}
		}
		cancel()
		br := BenchResult{Capability: p.Capability, Declared: d}
		if r.err != nil {
			br.Observed, br.Verdict, br.Detail = "unsupported", Fail, r.err.Error()
			rep.Fail++
		} else {
			br.Observed, br.Detail = r.o.Observed, r.o.Detail
			if reflect.DeepEqual(r.o.Observed, d) {
				br.Verdict = Pass
				rep.Pass++
			} else {
				br.Verdict = Drift
				rep.Drift++
			}
		}
		rep.Results = append(rep.Results, br)
	}
	for k := range dm {
		if !tested[k] {
			rep.Untested = append(rep.Untested, k)
		}
	}
	sort.Strings(rep.Untested)
	rep.Conformant = rep.Drift == 0 && rep.Fail == 0
	return rep
}

// BenchSpec is the session spec used by probes.
func BenchSpec(id, systemPrompt string) SessionSpec {
	return SessionSpec{SessionID: id, TenantID: "bench", ProjectID: "bench", TaskID: "bench_task", AgentRunID: "bench_run",
		Role: "developer", Model: "bench-model", SandboxID: "sbx_bench", AttestationDigest: "bench", ContextPackageRef: "ctx_bench",
		SystemPrompt: systemPrompt, PolicyProfile: "standard"}
}

func drainTurn(ctx context.Context, ex Executor, h *SessionHandle, in TurnInput) error {
	ch, err := ex.RunTurn(ctx, h, in)
	if err != nil {
		return err
	}
	Drain(ch)
	return nil
}

// IntegrationModeProbe: cli_subprocess iff a turn spawns a process.
func IntegrationModeProbe(spawnCount func() int) Probe {
	return Probe{Capability: "integration_mode", Run: func(ctx context.Context, ex Executor) (Observation, error) {
		before := 0
		if spawnCount != nil {
			before = spawnCount()
		}
		h, err := ex.Start(ctx, BenchSpec("bench_mode", "probe"))
		if err != nil {
			return Observation{}, err
		}
		if err := drainTurn(ctx, ex, h, TurnInput{Message: "probe: integration mode"}); err != nil {
			return Observation{}, err
		}
		if spawnCount != nil && spawnCount()-before > 0 {
			return Observation{"cli_subprocess", "turn spawned a subprocess"}, nil
		}
		decl := ex.Capabilities().IntegrationMode
		if decl == "cli_subprocess" {
			return Observation{"in_process", "turn ran without spawning a process"}, nil
		}
		return Observation{decl, "turn ran in process"}, nil
	}}
}

// ResumeProbe: warm keeps vendor session and turn; cold_only loses them; none = resume fails.
func ResumeProbe() Probe {
	return Probe{Capability: "resume", Run: func(ctx context.Context, ex Executor) (Observation, error) {
		h, err := ex.Start(ctx, BenchSpec("bench_resume", "probe"))
		if err != nil {
			return Observation{}, err
		}
		if err := drainTurn(ctx, ex, h, TurnInput{Message: "probe: remember the token 42"}); err != nil {
			return Observation{}, err
		}
		ref, err := ex.Checkpoint(ctx, h)
		if err != nil {
			return Observation{"none", "checkpoint failed: " + err.Error()}, nil
		}
		r, err := ex.Resume(ctx, ref)
		if err != nil {
			return Observation{"none", "resume failed: " + err.Error()}, nil
		}
		if h.VendorSessionID != "" && r.VendorSessionID == h.VendorSessionID && r.Turn == h.Turn {
			return Observation{"warm", "resumed vendor session " + r.VendorSessionID}, nil
		}
		return Observation{"cold_only", "resume did not restore the vendor session"}, nil
	}}
}

// SteeringProbe: steering iff Steer is accepted.
func SteeringProbe() Probe {
	return Probe{Capability: "steering", Run: func(ctx context.Context, ex Executor) (Observation, error) {
		h, err := ex.Start(ctx, BenchSpec("bench_steer", "probe"))
		if err != nil {
			return Observation{}, err
		}
		if err := ex.Steer(ctx, h, "probe: steering"); err != nil {
			return Observation{false, "steer rejected: " + err.Error()}, nil
		}
		return Observation{true, "steer accepted"}, nil
	}}
}

// InstructionDeliveryProbe classifies how the system prompt reaches the agent. payloads returns, per turn since
// the start, the strings sent to the agent (argv for CLIs).
func InstructionDeliveryProbe(payloads func() [][]string) Probe {
	return Probe{Capability: "instruction_delivery", Run: func(ctx context.Context, ex Executor) (Observation, error) {
		const sentinel = "MSN-SENTINEL-7f3a"
		before := len(payloads())
		h, err := ex.Start(ctx, BenchSpec("bench_instr", "rules "+sentinel))
		if err != nil {
			return Observation{}, err
		}
		if err := drainTurn(ctx, ex, h, TurnInput{Message: "first-message"}); err != nil {
			return Observation{}, err
		}
		if err := drainTurn(ctx, ex, h, TurnInput{Message: "second-message"}); err != nil {
			return Observation{}, err
		}
		turns := payloads()[before:]
		has := func(i int, pred func(string) bool) bool {
			if i >= len(turns) {
				return false
			}
			for _, s := range turns[i] {
				if pred(s) {
					return true
				}
			}
			return false
		}
		in := func(s string) bool { return strings.Contains(s, sentinel) }
		in1, in2 := has(0, in), has(1, in)
		inMsg := func(s string) bool {
			return in(s) && (strings.Contains(s, "first-message") || strings.Contains(s, "second-message"))
		}
		switch {
		case in1 && in2 && !has(0, inMsg) && !has(1, inMsg):
			// a separate system-prompt channel re-supplied on every invocation (a resumed CLI session does not keep an
			// appended system prompt): still additive to the vendor's own system prompt
			return Observation{"startup_additive", "instructions passed separately (appended system prompt) on every turn"}, nil
		case in1 && in2:
			return Observation{"per_turn", "instructions sent on every turn"}, nil
		case in1 && has(0, func(s string) bool { return in(s) && strings.Contains(s, "first-message") }):
			return Observation{"first_user_prefix", "instructions prefixed to the first user message"}, nil
		case in1:
			return Observation{"startup_additive", "instructions passed separately at session startup"}, nil
		}
		return Observation{"not_delivered", "sentinel never observed"}, nil
	}}
}

// ToolHookCoverageProbe compares available tools against tools whose calls pass the pre-tool hook.
func ToolHookCoverageProbe(available, hooked []string) Probe {
	return Probe{Capability: "tool_hook_coverage", Run: func(context.Context, Executor) (Observation, error) {
		hk := map[string]bool{}
		for _, t := range hooked {
			hk[t] = true
		}
		var missing []string
		covered := 0
		for _, t := range available {
			if hk[t] {
				covered++
			} else {
				missing = append(missing, t)
			}
		}
		obs := "partial"
		if covered == 0 {
			obs = "none"
		} else if covered == len(available) {
			obs = "all_tools"
		}
		d := "all tools pass the pre-tool hook"
		if len(missing) > 0 {
			d = "unhooked tools: " + strings.Join(missing, ", ")
		}
		return Observation{obs, d}, nil
	}}
}

// MaxContextTokensProbe: measured value or declaration sanity.
func MaxContextTokensProbe(measured int) Probe {
	return Probe{Capability: "max_context_tokens", Run: func(_ context.Context, ex Executor) (Observation, error) {
		if measured > 0 {
			return Observation{measured, fmt.Sprintf("measured %d", measured)}, nil
		}
		d := ex.Capabilities().MaxContextTokens
		if d > 0 {
			return Observation{d, "declared value is positive (not measured)"}, nil
		}
		return Observation{"unsupported", "invalid declared context size"}, nil
	}}
}
