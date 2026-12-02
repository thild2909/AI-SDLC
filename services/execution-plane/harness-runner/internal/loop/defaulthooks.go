package loop

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/glob"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
)

// FileWritePayload for file.before_write.
type FileWritePayload struct {
	Contract *commonv1.TaskContract
	Path     string
	// Protected: the effective protected paths (protected globs ∩ files existing at the base commit); nil ⇒ the
	// contract's protected globs (fail-closed default).
	Protected []string
}

// HarnessMetaDir holds harness metadata the builder agent writes itself (the declared-checks manifests). It is
// always writable by a writing role (outside its ownership paths) and never part of the task diff.
const HarnessMetaDir = ".msn/"

// IsHarnessMeta reports a path under HarnessMetaDir.
func IsHarnessMeta(path string) bool {
	p := glob.NormalizePath(path)
	return strings.HasPrefix(p, HarnessMetaDir) && !strings.Contains(p, "..")
}

// ToolBeforePayload for tool.before.
type ToolBeforePayload struct {
	Contract   *commonv1.TaskContract
	Capability string
	Args       map[string]any
}

// CompletionPayload for completion.claim.
type CompletionPayload struct {
	Contract *commonv1.TaskContract
	Summary  string
	Guard    *GuardResult
}

var shellPrefixRe = regexp.MustCompile(`^(sudo|env\s+\S+=\S+|command|exec|nohup)\s+`)

// SplitShellCommand splits on && || ; | & $( ) ` and newlines (compound commands never inherit an allow, AX9).
func SplitShellCommand(cmd string) []string {
	var parts []string
	var cur strings.Builder
	var quote byte
	for i := 0; i < len(cmd); i++ {
		c := cmd[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			cur.WriteByte(c)
			continue
		}
		if c == '"' || c == '\'' {
			quote = c
			cur.WriteByte(c)
			continue
		}
		if i+1 < len(cmd) {
			two := cmd[i : i+2]
			if two == "&&" || two == "||" || two == "$(" {
				parts = append(parts, cur.String())
				cur.Reset()
				i++
				continue
			}
		}
		if strings.IndexByte(";|&\n`()", c) >= 0 {
			parts = append(parts, cur.String())
			cur.Reset()
			continue
		}
		cur.WriteByte(c)
	}
	parts = append(parts, cur.String())
	var out []string
	for _, p := range parts {
		p = strings.TrimSpace(p)
		for {
			q := shellPrefixRe.ReplaceAllString(p, "")
			if q == p {
				break
			}
			p = strings.TrimSpace(q)
		}
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func tokens(s string) []string {
	var out []string
	for _, t := range strings.Fields(s) {
		out = append(out, strings.Trim(t, `'"`))
	}
	return out
}

// CommandOf extracts the shell command from tool args.
func CommandOf(args map[string]any) string {
	if s, ok := args["command"].(string); ok {
		return s
	}
	if a, ok := args["argv"].([]any); ok {
		var p []string
		for _, x := range a {
			p = append(p, fmt.Sprint(x))
		}
		return strings.Join(p, " ")
	}
	return ""
}

// ForbiddenMatch: rule is a capability glob ("deploy.*") or "shell.exec:<cmd prefix>" matched against every
// simple command (prefix tokens in order, interleaved flags allowed, e.g. `git -C x push`).
func ForbiddenMatch(rule, capability string, args map[string]any) bool {
	cap, prefix, hasPrefix := strings.Cut(rule, ":")
	if !hasPrefix {
		return glob.Match(strings.ReplaceAll(capability, ".", "/"), strings.ReplaceAll(rule, ".", "/"))
	}
	if cap != capability {
		return false
	}
	pt := tokens(prefix)
	if len(pt) == 0 {
		return false
	}
	for _, sub := range SplitShellCommand(CommandOf(args)) {
		t := tokens(sub)
		if len(t) == 0 || t[0] != pt[0] {
			continue
		}
		k := 0
		for _, tok := range t {
			if k < len(pt) && tok == pt[k] {
				k++
			}
		}
		if k == len(pt) {
			return true
		}
	}
	return false
}

var writeCapRe = regexp.MustCompile(`^(fs\.(write|edit|delete|move)|file\.write|notebook\.edit)$`)

// IsWriteCapability reports file-writing capabilities.
func IsWriteCapability(c string) bool { return writeCapRe.MatchString(c) }

// WriteTarget extracts the target path of a write.
func WriteTarget(args map[string]any) string {
	for _, k := range []string{"path", "file_path", "notebook_path", "target"} {
		if s, ok := args[k].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

// ShellCapabilities are analyzed by guard.AnalyzeShell before policy.
var ShellCapabilities = map[string]bool{"shell.exec": true, "check.run": true, "test.run": true}

// RegisterDefaultHooks registers the protected built-in hooks — the sensors behind the important guides:
//   - msn.protected-paths      file.before_write  closed  protected config/CI/evaluator paths + ownership paths (H8)
//   - msn.autonomy-guardrails  tool.before        closed  forbidden actions by autonomy (OM10), compound shell split (AX9)
//   - msn.completion-guard     completion.claim   closed  TODO/stub/skip/not-run (H7)
//
// plus one unprotected, fail-open sensor (operators may disable it via MSN_HARNESS_DISABLED_HOOKS):
//   - msn.lint-on-write        file.after_write   open    per-language syntax check in the sandbox (standard+)
func RegisterDefaultHooks(r *hooks.Registry) {
	registerLintOnWrite(r)
	r.MustRegister(hooks.Registration{ID: "msn.protected-paths", Version: "1.0.0", Events: []hooks.Event{hooks.FileBeforeWrite}, FailMode: hooks.Closed,
		Profile: hooks.Minimal, Owner: "platform", Timeout: 2 * time.Second, Priority: 10, Protected: true,
		Description: "Block writes to protected config/CI/test-runner/evaluator paths and outside ownership paths",
		Handler: func(_ context.Context, hc hooks.Context) (hooks.Outcome, error) {
			p, ok := hc.Payload.(FileWritePayload)
			if !ok || p.Contract == nil {
				return hooks.Outcome{}, fmt.Errorf("unexpected payload %T", hc.Payload)
			}
			protected := p.Protected
			if protected == nil {
				protected = p.Contract.ProtectedPaths
			}
			if glob.MatchAny(p.Path, protected) {
				return hooks.Outcome{Verdict: hooks.Deny, Reason: "protected path: " + p.Path,
					Feedback: "Writing " + p.Path + " is not allowed: it is a protected configuration/evaluator file. Fix the code instead of changing the rules."}, nil
			}
			if IsHarnessMeta(p.Path) {
				return hooks.Outcome{Verdict: hooks.Allow}, nil // .msn/checks/<task>.json etc. — harness metadata
			}
			if own := p.Contract.OwnershipPaths; len(own) > 0 && !glob.MatchAny(p.Path, own) {
				return hooks.Outcome{Verdict: hooks.Deny, Reason: "outside ownership paths: " + p.Path,
					Feedback: fmt.Sprintf("%s is outside this task's ownership paths (%s).", p.Path, strings.Join(own, ", "))}, nil
			}
			return hooks.Outcome{Verdict: hooks.Allow}, nil
		}})
	r.MustRegister(hooks.Registration{ID: "msn.autonomy-guardrails", Version: "1.0.0", Events: []hooks.Event{hooks.ToolBefore}, FailMode: hooks.Closed,
		Profile: hooks.Minimal, Owner: "platform", Timeout: 2 * time.Second, Priority: 10, Protected: true,
		Description: "Forbidden actions by autonomy level and project policy (compound commands do not inherit allow)",
		Handler: func(_ context.Context, hc hooks.Context) (hooks.Outcome, error) {
			p, ok := hc.Payload.(ToolBeforePayload)
			if !ok || p.Contract == nil {
				return hooks.Outcome{}, fmt.Errorf("unexpected payload %T", hc.Payload)
			}
			for _, rule := range p.Contract.ForbiddenActions {
				if ForbiddenMatch(rule, p.Capability, p.Args) {
					a := contract.AutonomyName(p.Contract.Autonomy)
					return hooks.Outcome{Verdict: hooks.Deny, Reason: fmt.Sprintf("forbidden action at autonomy %s: %s", a, rule),
						Feedback: fmt.Sprintf("Action %q is forbidden for this task (autonomy %s).", rule, a)}, nil
				}
			}
			return hooks.Outcome{Verdict: hooks.Allow}, nil
		}})
	r.MustRegister(hooks.Registration{ID: "msn.completion-guard", Version: "1.0.0", Events: []hooks.Event{hooks.CompletionClaim}, FailMode: hooks.Closed,
		Profile: hooks.Minimal, Owner: "platform", Timeout: 30 * time.Second, Priority: 10, Protected: true,
		Description: "Reject completion claims with TODO/stub/skip/not-run checks",
		Handler: func(_ context.Context, hc hooks.Context) (hooks.Outcome, error) {
			p, ok := hc.Payload.(CompletionPayload)
			if !ok || p.Guard == nil {
				return hooks.Outcome{Verdict: hooks.Deny, Reason: "completion guard result missing"}, nil
			}
			if p.Guard.OK {
				return hooks.Outcome{Verdict: hooks.Allow}, nil
			}
			var kinds, fb []string
			for _, b := range p.Guard.Blockers {
				kinds = append(kinds, b.Kind)
				line := "- [" + b.Kind + "] " + b.Detail
				if b.Location != "" {
					line += " (" + b.Location + ")"
				}
				fb = append(fb, line)
			}
			return hooks.Outcome{Verdict: hooks.Deny, Reason: "completion rejected: " + strings.Join(kinds, ", "), Feedback: strings.Join(fb, "\n")}, nil
		}})
}
