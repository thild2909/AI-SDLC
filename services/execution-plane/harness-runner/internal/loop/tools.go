package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	toolsv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/tools/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// LocalTools are executed inside the attested sandbox (policy has already been evaluated by the loop).
var LocalTools = map[string]ToolDescriptor{
	"fs.read":    {ToolID: "sandbox.fs.read", Capability: "fs.read", SideEffectClass: "SE0", Local: true, Effects: []string{"read:workspace"}},
	"fs.list":    {ToolID: "sandbox.fs.list", Capability: "fs.list", SideEffectClass: "SE0", Local: true, Effects: []string{"read:workspace"}},
	"fs.write":   {ToolID: "sandbox.fs.write", Capability: "fs.write", SideEffectClass: "SE1", Local: true, Effects: []string{"write:workspace"}},
	"shell.exec": {ToolID: "sandbox.shell.exec", Capability: "shell.exec", SideEffectClass: "SE1", Local: true, Effects: []string{"exec:sandbox"}},
	"check.run":  {ToolID: "sandbox.check.run", Capability: "check.run", SideEffectClass: "SE0", Local: true, Effects: []string{"exec:sandbox"}},
	"test.run":   {ToolID: "sandbox.test.run", Capability: "test.run", SideEffectClass: "SE0", Local: true, Effects: []string{"exec:sandbox"}, ProducesChecks: []string{"unit"}},
}

// ExecFunc runs argv in the session's sandbox (sandbox.Manager.Exec bound to the sandbox id).
type ExecFunc func(ctx context.Context, argv []string, o sandbox.ExecOptions) (sandbox.ExecResult, error)

// CompositeTools routes sandbox-local tools to the sandbox and everything else to the Tool Gateway.
type CompositeTools struct {
	Exec    ExecFunc
	Gateway clients.Tools
	mu      sync.RWMutex
	remote  map[string]ToolDescriptor
}

// SEName converts the enum to "SE0".."SE4" (unspecified ⇒ SE4: unknown effects are treated as the most dangerous).
func SEName(c commonv1.SideEffectClass) string {
	if n := strings.TrimPrefix(c.String(), "SIDE_EFFECT_CLASS_"); strings.HasPrefix(n, "SE") {
		return n
	}
	return "SE4"
}

// LoadCatalog fetches the gateway catalog (Describe is synchronous). Local capabilities cannot be shadowed.
func (t *CompositeTools) LoadCatalog(ctx context.Context, scope *commonv1.TenantScope, taskID string) error {
	if t.Gateway == nil {
		return nil
	}
	cat, err := t.Gateway.Catalog(ctx, &toolsv1.CatalogRequest{Scope: scope, TaskId: taskID})
	if err != nil {
		return err
	}
	m := map[string]ToolDescriptor{}
	for _, d := range cat.Tools {
		if _, local := LocalTools[d.Capability]; local || d.Capability == "" {
			continue
		}
		m[d.Capability] = ToolDescriptor{ToolID: d.ToolId, Capability: d.Capability, SideEffectClass: SEName(d.SideEffectClass), Effects: d.Effects}
	}
	t.mu.Lock()
	t.remote = m
	t.mu.Unlock()
	return nil
}

// Describe classifies a capability.
func (t *CompositeTools) Describe(capability string, args map[string]any) (ToolDescriptor, bool) {
	if d, ok := LocalTools[capability]; ok {
		if id, ok := args["check_id"].(string); ok && id != "" && (capability == "check.run" || capability == "test.run") {
			d.ProducesChecks = []string{id}
		}
		return d, true
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	if d, ok := t.remote[capability]; ok {
		return d, true
	}
	d, ok := NativeOnlyTools[capability]
	return d, ok
}

// NativeOnlyTools are capabilities only vendor CLIs exercise with their own built-in tools (never invoked by the
// harness): they need a descriptor so the pre-tool hook can decide them instead of denying an unknown capability.
var NativeOnlyTools = map[string]ToolDescriptor{
	"todo.write": {ToolID: "native.todo.write", Capability: "todo.write", SideEffectClass: "SE0", Effects: []string{"none"}},
}

func shq(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func safePath(p any) (string, error) {
	s, ok := p.(string)
	if !ok || s == "" || strings.ContainsRune(s, 0) {
		return "", herr.New(herr.BadInput, "invalid path")
	}
	for _, seg := range strings.Split(strings.ReplaceAll(s, `\`, "/"), "/") {
		if seg == ".." {
			return "", herr.New(herr.BadInput, "path traversal is not allowed")
		}
	}
	if strings.HasPrefix(s, "/") {
		if !strings.HasPrefix(s, sandbox.Workdir+"/") && s != sandbox.Workdir {
			return "", herr.New(herr.BadInput, "absolute paths must be inside %s", sandbox.Workdir)
		}
		return s, nil
	}
	return sandbox.Workdir + "/" + s, nil
}

// Invoke executes an approved call.
func (t *CompositeTools) Invoke(ctx context.Context, r ToolRequest) (ToolResult, error) {
	if _, local := LocalTools[r.Capability]; !local {
		t.mu.RLock()
		_, known := t.remote[r.Capability]
		t.mu.RUnlock()
		if t.Gateway == nil || !known {
			return ToolResult{OK: false, ErrorCode: herr.NotFound, Message: "unknown capability " + r.Capability}, nil
		}
		env, err := t.Gateway.Invoke(ctx, &toolsv1.InvokeRequest{Scope: &commonv1.TenantScope{TenantId: r.TenantID, ProjectId: r.ProjectID, Principal: "agent:" + r.Role + ":" + r.AgentRunID},
			TaskId: r.TaskID, SessionId: r.SessionID, AgentRunId: r.AgentRunID, Capability: r.Capability, Args: toStruct(r.Args),
			IdempotencyKey: r.IdempotencyKey, FencingToken: r.FencingToken, PolicyDecisionId: r.PolicyDecisionID})
		if err != nil {
			return ToolResult{}, herr.Wrap(herr.UpstreamTransient, err, "tool gateway invoke")
		}
		return FromEnvelope(env), nil
	}
	if t.Exec == nil {
		return ToolResult{}, herr.New(herr.SandboxNotAttested, "no sandbox bound to the tool invoker")
	}
	var argv []string
	var stdin string
	timeout := 10 * time.Minute
	if ms, ok := r.Args["timeout_ms"].(float64); ok && ms > 0 && ms < float64(time.Hour/time.Millisecond) {
		timeout = time.Duration(ms) * time.Millisecond
	}
	switch r.Capability {
	case "fs.read":
		p, err := safePath(r.Args["path"])
		if err != nil {
			return ToolResult{OK: false, ErrorCode: herr.BadInput, Message: err.Error(), Backend: "sandbox"}, nil
		}
		argv = []string{"cat", "--", p}
	case "fs.list":
		p, err := safePath(firstArg(r.Args, "path", "."))
		if err != nil {
			return ToolResult{OK: false, ErrorCode: herr.BadInput, Message: err.Error(), Backend: "sandbox"}, nil
		}
		argv = []string{"ls", "-la", "--", p}
	case "fs.write":
		p, err := safePath(r.Args["path"])
		if err != nil {
			return ToolResult{OK: false, ErrorCode: herr.BadInput, Message: err.Error(), Backend: "sandbox"}, nil
		}
		argv = []string{"sh", "-c", `mkdir -p "$(dirname ` + shq(p) + `)" && cat > ` + shq(p)}
		switch c := r.Args["content"].(type) {
		case string:
			stdin = c
		default:
			b, _ := json.Marshal(c)
			stdin = string(b)
		}
	default: // shell.exec, check.run, test.run
		cmd := CommandOf(r.Args)
		if cmd == "" {
			return ToolResult{OK: false, ErrorCode: herr.BadInput, Message: r.Capability + " requires args.command", Backend: "sandbox"}, nil
		}
		argv = []string{"sh", "-c", cmd}
	}
	start := time.Now()
	o := sandbox.ExecOptions{Cwd: sandbox.Workdir, Timeout: timeout}
	if stdin != "" || r.Capability == "fs.write" {
		o.Stdin = strings.NewReader(stdin)
	}
	res, err := t.Exec(ctx, argv, o)
	if err != nil {
		if herr.CodeOf(err) == herr.SandboxNotAttested || herr.CodeOf(err) == herr.StaleFencingToken {
			return ToolResult{}, err
		}
		return ToolResult{OK: false, ErrorCode: herr.UpstreamBroken, Message: err.Error(), Backend: "sandbox"}, nil
	}
	ok := res.ExitCode == 0 && !res.TimedOut
	item := map[string]any{"exit_code": res.ExitCode, "stdout": clip(res.Stdout, 200_000), "stderr": clip(res.Stderr, 50_000)}
	if res.TimedOut {
		item["timed_out"] = true
	}
	tr := ToolResult{OK: ok, Items: []map[string]any{item}, Trust: "untrusted", Backend: "sandbox", ToolID: LocalTools[r.Capability].ToolID,
		ElapsedMs: int(time.Since(start).Milliseconds()), Attempts: []any{map[string]any{"backend": "sandbox", "ok": ok}}}
	if !ok {
		tr.ErrorCode = herr.UpstreamBroken
		if res.TimedOut {
			tr.ErrorCode = herr.Timeout
		}
		tr.Message = fmt.Sprintf("exit code %d", res.ExitCode)
	}
	return tr, nil
}

func firstArg(m map[string]any, k string, def string) any {
	if v, ok := m[k]; ok {
		return v
	}
	return def
}

func clip(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// Reconcile asks the gateway for a side effect by idempotency key (sandbox tools are never ledgered: SE0/SE1).
func (t *CompositeTools) Reconcile(ctx context.Context, key string, r ToolRequest) (*ToolResult, error) {
	if _, local := LocalTools[r.Capability]; local || t.Gateway == nil {
		return nil, nil
	}
	env, err := t.Gateway.Reconcile(ctx, &toolsv1.ReconcileRequest{Scope: &commonv1.TenantScope{TenantId: r.TenantID, ProjectId: r.ProjectID}, IdempotencyKey: key})
	if err != nil {
		return nil, err
	}
	if !env.Ok && env.GetError().GetCode() == commonv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		return nil, nil
	}
	tr := FromEnvelope(env)
	return &tr, nil
}

// FromEnvelope converts a gateway envelope.
func FromEnvelope(env *toolsv1.ToolEnvelope) ToolResult {
	tr := ToolResult{OK: env.Ok, Backend: env.Backend, ToolID: env.ToolId, InvocationID: env.InvocationId, Wrapped: env.Wrapped, ElapsedMs: int(env.ElapsedMs),
		Trust: strings.ToLower(strings.TrimPrefix(env.Trust.String(), "TRUST_LEVEL_"))}
	for _, it := range env.Items {
		tr.Items = append(tr.Items, it.AsMap())
	}
	var att []any
	for _, a := range env.Attempts {
		att = append(att, map[string]any{"backend": a.Backend, "ok": a.Ok, "code": a.Code.String(), "elapsed_ms": a.ElapsedMs, "skipped": a.Skipped})
	}
	if att != nil {
		tr.Attempts = att
	}
	if env.Error != nil {
		tr.ErrorCode, tr.Message = herr.FromProto(env.Error.Code), env.Error.Message
	} else if !env.Ok {
		tr.ErrorCode = herr.UpstreamBroken
	}
	return tr
}
