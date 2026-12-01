package sandbox

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"runtime"
	"sync"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// ---------------------------------------------------------------- FakeDriver (tests)

// FakeExecFunc answers an exec; it may write to the writers in opts.
type FakeExecFunc func(argv []string, opts ExecOptions) ExecResult

// FakeDriver records calls and answers execs programmatically.
type FakeDriver struct {
	NameV      string
	IsolationV Isolation
	Respond    FakeExecFunc
	mu         sync.Mutex
	Created    []DriverCreateRequest
	Execs      [][]string
	Destroyed  []string
}

// NewFakeDriver creates a microvm-isolated fake driver.
func NewFakeDriver() *FakeDriver { return &FakeDriver{NameV: "fake", IsolationV: IsolationMicroVM} }

func (f *FakeDriver) Name() string                  { return f.NameV }
func (f *FakeDriver) Isolation() Isolation          { return f.IsolationV }
func (f *FakeDriver) Kernel(context.Context) string { return "fake-kernel-1" }
func (f *FakeDriver) Create(_ context.Context, r DriverCreateRequest) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Created = append(f.Created, r)
	return "fake-" + r.SandboxID, nil
}
func (f *FakeDriver) Exec(ctx context.Context, _ string, argv []string, o ExecOptions) (ExecResult, error) {
	f.mu.Lock()
	f.Execs = append(f.Execs, append([]string(nil), argv...))
	resp := f.Respond
	f.mu.Unlock()
	if resp == nil {
		return ExecResult{}, nil
	}
	return resp(argv, o), nil
}
func (f *FakeDriver) Destroy(_ context.Context, ref string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Destroyed = append(f.Destroyed, ref)
	return nil
}

// ExecCount returns the number of execs.
func (f *FakeDriver) ExecCount() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.Execs) }

// ---------------------------------------------------------------- Local unisolated driver (dev only)

// LocalDriver runs commands on the host with NO isolation. Construction requires the explicit dev flag; its
// attestations carry isolation=none, which the harness refuses unless that is also explicitly allowed.
type LocalDriver struct {
	mu   sync.Mutex
	dirs map[string]string
}

// NewLocalDriver refuses unless allowUnisolated is true.
func NewLocalDriver(allowUnisolated bool) (*LocalDriver, error) {
	if !allowUnisolated {
		return nil, herr.New(herr.PlatformBlocked, "LocalDriver requires the explicit dev flag (no FS/network isolation)")
	}
	return &LocalDriver{dirs: map[string]string{}}, nil
}

func (l *LocalDriver) Name() string                  { return "local-unisolated" }
func (l *LocalDriver) Isolation() Isolation          { return IsolationNone }
func (l *LocalDriver) Kernel(context.Context) string { return "host:" + runtime.GOOS }
func (l *LocalDriver) Create(_ context.Context, r DriverCreateRequest) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	ref := "local-" + r.SandboxID
	l.dirs[ref] = r.WorkspacePath
	return ref, nil
}
func (l *LocalDriver) Exec(ctx context.Context, ref string, argv []string, o ExecOptions) (ExecResult, error) {
	l.mu.Lock()
	dir, ok := l.dirs[ref]
	l.mu.Unlock()
	if !ok {
		return ExecResult{}, herr.New(herr.NotFound, "local sandbox %s not found", ref)
	}
	if o.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, o.Timeout)
		defer cancel()
	}
	c := exec.CommandContext(ctx, argv[0], argv[1:]...)
	c.Dir = dir
	if o.Cwd != "" && o.Cwd != "/workspace" {
		c.Dir = o.Cwd
	}
	for k, v := range o.Env {
		c.Env = append(c.Env, k+"="+v)
	}
	c.Stdin = o.Stdin
	c.Stdout, c.Stderr = orDiscard(o.Stdout), orDiscard(o.Stderr)
	err := c.Run()
	res := ExecResult{}
	if ctx.Err() != nil {
		res.Killed = true
		res.TimedOut = errors.Is(ctx.Err(), context.DeadlineExceeded)
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		res.ExitCode = ee.ExitCode()
	} else if err != nil {
		res.ExitCode = 127
	}
	return res, nil
}
func (l *LocalDriver) Destroy(_ context.Context, ref string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.dirs, ref)
	return nil
}

func orDiscard(w io.Writer) io.Writer {
	if w == nil {
		return io.Discard
	}
	return w
}

// ---------------------------------------------------------------- Kubernetes Job driver (interface stub)

// K8sJobDriver is the production execution-plane driver (docs/04 §5): one Job per sandbox in a per-tenant
// namespace, RuntimeClass kata (microVM), securityContext {runAsNonRoot, runAsUser 10001, readOnlyRootFilesystem,
// allowPrivilegeEscalation false, capabilities.drop [ALL], seccompProfile RuntimeDefault}, emptyDir tmpfs for
// /tmp,/home/agent,/workspace, NetworkPolicy egress only to the egress-proxy Service, image by digest, ttl =
// activeDeadlineSeconds. Exec uses the pods/exec subresource (SPDY/WebSocket streaming); Destroy deletes the Job
// with propagationPolicy=Foreground.
//
// Not implemented in this milestone: every call fails closed with PLATFORM_BLOCKED, so a misconfigured runner can
// never execute without an attested sandbox.
type K8sJobDriver struct {
	Namespace    string
	RuntimeClass string
}

func (k *K8sJobDriver) Name() string { return "k8s-job/" + k.RuntimeClass }
func (k *K8sJobDriver) Isolation() Isolation {
	if k.RuntimeClass == "kata" {
		return IsolationMicroVM
	}
	return IsolationContainer
}
func (k *K8sJobDriver) Kernel(context.Context) string { return "k8s-runtimeclass:" + k.RuntimeClass }
func (k *K8sJobDriver) Create(context.Context, DriverCreateRequest) (string, error) {
	return "", herr.New(herr.PlatformBlocked, "K8sJobDriver is not implemented yet")
}
func (k *K8sJobDriver) Exec(context.Context, string, []string, ExecOptions) (ExecResult, error) {
	return ExecResult{}, herr.New(herr.PlatformBlocked, "K8sJobDriver is not implemented yet")
}
func (k *K8sJobDriver) Destroy(context.Context, string) error {
	return herr.New(herr.PlatformBlocked, "K8sJobDriver is not implemented yet")
}
