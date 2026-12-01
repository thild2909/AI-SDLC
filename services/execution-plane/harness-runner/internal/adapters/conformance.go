package adapters

import (
	"context"
	"fmt"
	"time"
)

// ConformanceTarget is one adapter under test with its probes.
type ConformanceTarget struct {
	Name     string
	Executor Executor
	Probes   []Probe
}

// OfflineTargets builds the standard targets with recorded vendor streams (no real CLI needed): the CLI adapters
// replay fixtures through a FakeSpawner, so stream parsing, resume, instruction delivery and hook coverage are
// verified against the declared manifests. live=true runs the real `claude` / `codex` binaries on the host
// (developer machines only — no sandbox; never in the runner).
func OfflineTargets(live bool, claudeBin, codexBin string) ([]ConformanceTarget, error) {
	var out []ConformanceTarget
	mock := NewMock(MockOptions{})
	out = append(out, ConformanceTarget{Name: "mock", Executor: mock, Probes: []Probe{ResumeProbe(), SteeringProbe(), MaxContextTokensProbe(0),
		ToolHookCoverageProbe([]string{"fs.read", "fs.write", "shell.exec"}, []string{"fs.read", "fs.write", "shell.exec"})}})

	// Claude Code: every built-in and MCP tool passes PreToolUse through cmd/hook-shim.
	claudeTools := []string{"Task", "Bash", "Glob", "Grep", "Read", "Edit", "Write", "TodoWrite", "WebFetch", "WebSearch", "NotebookEdit", "MultiEdit"}
	codexTools := []string{"shell", "apply_patch", "web_search", "mcp"}
	if live {
		cc := NewClaudeCode(ExecSpawner{}, claudeBin, "", []string{"--max-turns", "1"})
		cx := NewCodex(ExecSpawner{}, codexBin, "", nil, nil)
		out = append(out,
			ConformanceTarget{Name: "claude-code", Executor: cc, Probes: []Probe{ResumeProbe(), SteeringProbe(), ToolHookCoverageProbe(claudeTools, claudeTools), MaxContextTokensProbe(0)}},
			ConformanceTarget{Name: "codex", Executor: cx, Probes: []Probe{ResumeProbe(), SteeringProbe(), ToolHookCoverageProbe(codexTools, nil), MaxContextTokensProbe(0)}})
		return out, nil
	}
	cl, err := FixtureLines("claude-success.jsonl")
	if err != nil {
		return nil, err
	}
	sp := NewFakeSpawner(FakeScript{Lines: cl})
	cc := NewClaudeCode(sp, claudeBin, "", nil)
	payloads := func(f *FakeSpawner) func() [][]string {
		return func() [][]string {
			f.mu.Lock()
			defer f.mu.Unlock()
			var o [][]string
			for _, inv := range f.Invocations {
				o = append(o, inv.Args)
			}
			return o
		}
	}
	out = append(out, ConformanceTarget{Name: "claude-code", Executor: cc, Probes: []Probe{IntegrationModeProbe(sp.Count), ResumeProbe(), SteeringProbe(),
		InstructionDeliveryProbe(payloads(sp)), ToolHookCoverageProbe(claudeTools, claudeTools), MaxContextTokensProbe(0)}})
	xl, err := FixtureLines("codex-success.jsonl")
	if err != nil {
		return nil, err
	}
	sp2 := NewFakeSpawner(FakeScript{Lines: xl})
	cx := NewCodex(sp2, codexBin, "", nil, nil)
	out = append(out, ConformanceTarget{Name: "codex", Executor: cx, Probes: []Probe{IntegrationModeProbe(sp2.Count), ResumeProbe(), SteeringProbe(),
		InstructionDeliveryProbe(payloads(sp2)), ToolHookCoverageProbe(codexTools, nil), MaxContextTokensProbe(0)}})
	return out, nil
}

// RunConformance runs every target.
func RunConformance(ctx context.Context, targets []ConformanceTarget, timeout time.Duration) []BenchReport {
	var reps []BenchReport
	for _, t := range targets {
		reps = append(reps, RunBench(ctx, t.Executor, t.Probes, timeout))
	}
	return reps
}

// FormatReport renders a human-readable report.
func FormatReport(r BenchReport) string {
	s := fmt.Sprintf("== %s  (pass %d · drift %d · fail %d)  conformant=%v\n", r.ExecutorID, r.Pass, r.Drift, r.Fail, r.Conformant)
	for _, x := range r.Results {
		s += fmt.Sprintf("  %-5s %-22s declared=%v observed=%v  %s\n", x.Verdict, x.Capability, x.Declared, x.Observed, x.Detail)
	}
	if len(r.Untested) > 0 {
		s += fmt.Sprintf("  untested: %v\n", r.Untested)
	}
	return s
}
