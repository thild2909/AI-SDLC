package loop

import (
	"context"
	"fmt"
	"path"
	"strings"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

// FileAfterWritePayload for file.after_write. Exec runs inside the session's sandbox (nil when the tool invoker is
// not sandbox-backed, e.g. replay or tests: sandbox-dependent hooks then skip).
type FileAfterWritePayload struct {
	Contract *commonv1.TaskContract
	Path     string
	Exec     ExecFunc
}

// sandboxExecer is implemented by tool invokers that can run commands in the session sandbox (CompositeTools).
type sandboxExecer interface{ SandboxExec() ExecFunc }

// SandboxExec exposes the sandbox exec function to sandbox-side hooks (msn.lint-on-write).
func (t *CompositeTools) SandboxExec() ExecFunc { return t.Exec }

// afterWrite dispatches file.after_write for a written path and returns hook feedback (warnings) for the agent.
// Warnings and hook errors are journaled even though the verdict stays allow (file.after_write is fail-open).
func (c *Controller) afterWrite(ctx context.Context, s *Session, p string) []string {
	var exec ExecFunc
	if se, ok := c.D.Tools.(sandboxExecer); ok {
		exec = se.SandboxExec()
	}
	hr := c.hook(ctx, s, hooks.FileAfterWrite, FileAfterWritePayload{Contract: s.Contract, Path: p, Exec: exec})
	var failed []map[string]any
	for _, r := range hr.Runs {
		if r.Status != hooks.StatusOK && r.Status != hooks.StatusDisabled {
			failed = append(failed, map[string]any{"hook_id": r.HookID, "status": string(r.Status), "error": r.Error})
		}
	}
	if hr.Verdict == hooks.Allow && s.J != nil && (len(hr.Feedback) > 0 || len(failed) > 0) {
		_, _ = s.J.Append(ctx, state.KHookDispatched, map[string]any{"event": string(hooks.FileAfterWrite), "verdict": string(hr.Verdict), "path": p,
			"warnings": hr.Feedback, "failed_hooks": failed})
	}
	return hr.Feedback
}

// lintCheck is a fast per-language syntax check. The script gets the absolute path as $1 (never interpolated into
// the command) and prints lintSkipped when the toolchain is not in the sandbox image or the file is gone.
type lintCheck struct {
	name   string
	script string
}

const lintSkipped = "MSN_LINT_SKIPPED"

const lintPre = `[ -f "$1" ] || { echo ` + lintSkipped + `; exit 0; }; `

var lintChecks = map[string]lintCheck{
	// -e: report all syntax errors (exit 2); -l: list the file when it is not gofmt-formatted (exit 0)
	".go":  {"gofmt", lintPre + `command -v gofmt >/dev/null 2>&1 || { echo ` + lintSkipped + `; exit 0; }; gofmt -e -l -- "$1"`},
	".js":  {"node --check", lintPre + `command -v node >/dev/null 2>&1 || { echo ` + lintSkipped + `; exit 0; }; node --check "$1"`},
	".mjs": {"node --check", lintPre + `command -v node >/dev/null 2>&1 || { echo ` + lintSkipped + `; exit 0; }; node --check "$1"`},
	".cjs": {"node --check", lintPre + `command -v node >/dev/null 2>&1 || { echo ` + lintSkipped + `; exit 0; }; node --check "$1"`},
	// ast.parse instead of py_compile: same syntax check without writing __pycache__ into the workspace diff
	".py": {"python ast", lintPre + `PY=$(command -v python3 || command -v python) || { echo ` + lintSkipped + `; exit 0; }; "$PY" -c 'import ast,sys; ast.parse(open(sys.argv[1],"rb").read(), sys.argv[1])' "$1"`},
}

// LintCommand returns the sandbox argv of the syntax check for a file (false when no check applies).
func LintCommand(p string) (string, []string, bool) {
	lc, ok := lintChecks[strings.ToLower(path.Ext(p))]
	if !ok {
		return "", nil, false
	}
	abs, err := safePath(p)
	if err != nil {
		return "", nil, false
	}
	return lc.name, []string{"sh", "-c", lc.script, "msn-lint", abs}, true
}

func lintOnWrite(ctx context.Context, hc hooks.Context) (hooks.Outcome, error) {
	p, ok := hc.Payload.(FileAfterWritePayload)
	if !ok {
		return hooks.Outcome{Verdict: hooks.Allow, Reason: "skipped: no file payload"}, nil // vendor wire events carry no path
	}
	name, argv, ok := LintCommand(p.Path)
	if !ok || p.Exec == nil {
		return hooks.Outcome{Verdict: hooks.Allow, Reason: "skipped"}, nil
	}
	res, err := p.Exec(ctx, argv, sandbox.ExecOptions{Cwd: sandbox.Workdir, Timeout: 15 * time.Second})
	if err != nil {
		return hooks.Outcome{}, fmt.Errorf("lint %s: %w", p.Path, err) // fail-open: journaled by the loop
	}
	out := strings.TrimSpace(res.Stdout)
	if res.ExitCode == 0 && strings.Contains(out, lintSkipped) {
		return hooks.Outcome{Verdict: hooks.Allow, Reason: "skipped: " + name + " not available"}, nil
	}
	switch {
	case res.TimedOut:
		return hooks.Outcome{Verdict: hooks.Allow, Reason: name + " timed out", Feedback: fmt.Sprintf("lint warning (%s): syntax check of %s timed out", name, p.Path)}, nil
	case res.ExitCode != 0:
		detail := strings.TrimSpace(clip(strings.TrimSpace(res.Stderr+"\n"+res.Stdout), 2000))
		return hooks.Outcome{Verdict: hooks.Allow, Reason: name + " failed",
			Feedback: fmt.Sprintf("lint warning (%s): %s has syntax errors:\n%s", name, p.Path, detail)}, nil
	case name == "gofmt" && out != "":
		return hooks.Outcome{Verdict: hooks.Allow, Reason: "not gofmt-formatted", Feedback: fmt.Sprintf("lint warning (gofmt): %s is not gofmt-formatted", p.Path)}, nil
	}
	return hooks.Outcome{Verdict: hooks.Allow}, nil
}

// registerLintOnWrite: msn.lint-on-write  file.after_write  open  standard+  (never blocks; warnings only).
func registerLintOnWrite(r *hooks.Registry) {
	r.MustRegister(hooks.Registration{ID: "msn.lint-on-write", Version: "1.0.0", Events: []hooks.Event{hooks.FileAfterWrite}, FailMode: hooks.Open,
		Profile: hooks.Standard, Owner: "platform", Timeout: 20 * time.Second, Priority: 50,
		Description: "Fast per-language syntax check of a written file inside the sandbox (gofmt / node --check / python ast); skipped when the toolchain is missing; warnings only",
		Handler:     lintOnWrite})
}
