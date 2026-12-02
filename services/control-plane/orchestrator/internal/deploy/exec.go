package deploy

// Shared plumbing of the tool-backed drivers (docker, kubernetes, aws-ecs): a command runner that executes argv
// arrays WITHOUT a shell (injectable: tests use a fake runner, never the real CLIs), worker-side secret references
// (credentials are never inline in a target config), the `not_configured` condition (tool binary or secret missing
// on this worker) and dry-run execution (read-only commands run, mutating commands are only logged).

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// ErrNotConfigured is matched (errors.Is) by every NotConfiguredError.
var ErrNotConfigured = errors.New("not_configured")

// NotConfiguredError: the driver cannot run on this worker (tool binary missing, secret reference unresolved, …).
// It is a clean, reportable condition: the release is blocked before anything runs.
type NotConfiguredError struct{ Driver, Reason string }

func (e *NotConfiguredError) Error() string {
	return fmt.Sprintf("not_configured: %s: %s", e.Driver, e.Reason)
}
func (e *NotConfiguredError) Is(t error) bool { return t == ErrNotConfigured }

func notConfigured(driver, format string, a ...any) error {
	return &NotConfiguredError{Driver: driver, Reason: fmt.Sprintf(format, a...)}
}

// Preflighter is implemented by drivers that depend on worker-side tooling or secrets. Preflight validates the
// config and checks that everything the run needs is present; it never mutates the target.
type Preflighter interface {
	Preflight(ctx context.Context, cfg json.RawMessage) error
}

// Status is the observed state of a deployed target (driver-specific details in Detail).
type Status struct {
	Exists   bool           `json:"exists"`
	Healthy  bool           `json:"healthy"`
	Image    string         `json:"image,omitempty"`
	Desired  int            `json:"desired"`
	Ready    int            `json:"ready"`
	Summary  string         `json:"summary"`
	Detail   map[string]any `json:"detail,omitempty"`
	DryRun   bool           `json:"dry_run,omitempty"`
	Messages []string       `json:"messages,omitempty"`
}

// Statuser is implemented by drivers that can report the current state of the target (read-only).
type Statuser interface {
	Status(ctx context.Context, cfg json.RawMessage, log Logger) (Status, error)
}

// Cmd is one CLI invocation (argv, no shell). Env entries are appended to the worker environment.
type Cmd struct {
	Name string
	Args []string
	Env  []string
	// ReadOnly commands also run in dry-run mode; Quiet commands do not stream stdout to the deployment log
	// (machine-readable JSON output that the driver parses).
	ReadOnly bool
	Quiet    bool
}

func (c Cmd) String() string { return fmt.Sprintf("%s %q", c.Name, c.Args) }

// CommandRunner executes commands. Run returns the captured stdout; a non-zero exit is an error.
type CommandRunner interface {
	LookPath(name string) (string, error)
	Run(ctx context.Context, c Cmd, log Logger) (string, error)
}

// ExecRunner is the real runner (os/exec, never a shell).
type ExecRunner struct{}

func (ExecRunner) LookPath(name string) (string, error) { return exec.LookPath(name) }

const maxCaptured = 8 << 20

func (ExecRunner) Run(ctx context.Context, c Cmd, log Logger) (string, error) {
	path, err := exec.LookPath(c.Name)
	if err != nil {
		return "", notConfigured(c.Name, "%s binary not found on the worker PATH", c.Name)
	}
	cmd := exec.CommandContext(ctx, path, c.Args...)
	cmd.Env = append(os.Environ(), c.Env...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return "", err
	}
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("start %s: %w", c.Name, err)
	}
	var (
		wg      sync.WaitGroup
		out     bytes.Buffer
		errTail []string
		mu      sync.Mutex
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for sc.Scan() {
			line := sc.Text()
			if out.Len() < maxCaptured {
				out.WriteString(line)
				out.WriteByte('\n')
			}
			if !c.Quiet && log != nil {
				log("stdout", line)
			}
		}
		_, _ = io.Copy(io.Discard, stdout)
	}()
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			line := sc.Text()
			mu.Lock()
			errTail = append(errTail, line)
			if len(errTail) > 5 {
				errTail = errTail[1:]
			}
			mu.Unlock()
			if log != nil {
				log("stderr", line)
			}
		}
		_, _ = io.Copy(io.Discard, stderr)
	}()
	wg.Wait()
	if err := cmd.Wait(); err != nil {
		if ctx.Err() != nil {
			return out.String(), fmt.Errorf("%s %s: %w", c.Name, firstArgs(c.Args), ctx.Err())
		}
		tail := strings.TrimSpace(strings.Join(errTail, " | "))
		if tail != "" {
			return out.String(), fmt.Errorf("%s %s failed: %w: %s", c.Name, firstArgs(c.Args), err, tail)
		}
		return out.String(), fmt.Errorf("%s %s failed: %w", c.Name, firstArgs(c.Args), err)
	}
	return out.String(), nil
}

func firstArgs(a []string) string {
	var out []string
	for _, s := range a {
		if strings.HasPrefix(s, "-") {
			continue
		}
		out = append(out, s)
		if len(out) == 2 {
			break
		}
	}
	return strings.Join(out, " ")
}

// SecretResolver resolves a worker-side secret reference to its value (a kubeconfig path, an AWS profile name, an
// env-file path, …). ok=false ⇒ not configured on this worker.
type SecretResolver func(ref string) (string, bool)

// SecretEnvPrefix: the default resolver reads secret `ref` from the worker environment variable
// MSN_DEPLOY_SECRET_<REF> (upper-cased). Secrets never live in the target config or the database.
const SecretEnvPrefix = "MSN_DEPLOY_SECRET_"

// EnvSecrets is the default SecretResolver.
func EnvSecrets(ref string) (string, bool) {
	v, ok := os.LookupEnv(SecretEnvPrefix + strings.ToUpper(ref))
	v = strings.TrimSpace(v)
	return v, ok && v != ""
}

var secretRefRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,63}$`)

func validSecretRef(field, ref string, required bool) error {
	if ref == "" {
		if required {
			return fmt.Errorf("%s is required (a worker secret reference, never an inline credential)", field)
		}
		return nil
	}
	if !secretRefRe.MatchString(ref) {
		return fmt.Errorf("%s must be a secret reference name (letters, digits, _; max 64), not a credential", field)
	}
	return nil
}

// toolset bundles the runner, secrets and dry-run handling shared by the tool-backed drivers.
type toolset struct {
	driver  string
	runner  CommandRunner
	secrets SecretResolver
	dry     bool
	log     Logger
}

func newToolset(driver string, r CommandRunner, s SecretResolver, dry bool, log Logger) *toolset {
	if r == nil {
		r = ExecRunner{}
	}
	if s == nil {
		s = EnvSecrets
	}
	if log == nil {
		log = func(string, string) {}
	}
	return &toolset{driver: driver, runner: r, secrets: s, dry: dry, log: log}
}

func (t *toolset) need(bin string) error {
	if _, err := t.runner.LookPath(bin); err != nil {
		return notConfigured(t.driver, "%s binary not found on the worker PATH", bin)
	}
	return nil
}

func (t *toolset) secret(field, ref string) (string, error) {
	v, ok := t.secrets(ref)
	if !ok {
		return "", notConfigured(t.driver, "%s %q is not resolvable on this worker (set %s%s)", field, ref, SecretEnvPrefix, strings.ToUpper(ref))
	}
	return v, nil
}

// run executes a command; in dry-run mode only read-only commands run, the others are logged.
func (t *toolset) run(ctx context.Context, c Cmd) (string, error) {
	if t.dry && !c.ReadOnly {
		t.log("system", "[dry-run] would exec "+c.String())
		return "", nil
	}
	t.log("system", "exec "+c.String())
	return t.runner.Run(ctx, c, t.log)
}

// ---------------------------------------------------------------------------------------------- image references

var (
	imageRepoRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*(:[0-9]{1,5})?(/[a-z0-9][a-z0-9._-]*)*$`)
	digestRe    = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	k8sNameRe   = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	contextRe   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,252}$`)
	envKeyRe    = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
)

func validImageRepo(s string) error {
	if s == "" {
		return errors.New("image (repository, without tag or digest) is required")
	}
	if len(s) > 255 || !imageRepoRe.MatchString(s) || strings.Contains(s, "@") {
		return fmt.Errorf("image %q must be a repository reference without tag or digest (e.g. ghcr.io/acme/api)", s)
	}
	return nil
}

// imageDigest picks the digest of the image from the release artifacts: the named artifact, else the only artifact,
// else the artifact named like the image (full repository or its last path segment).
func imageDigest(arts []Artifact, artifact, image string) (string, error) {
	pick := func(a Artifact) (string, error) {
		if !digestRe.MatchString(a.Digest) {
			return "", fmt.Errorf("artifact %q has no sha256 image digest (%q)", a.Name, a.Digest)
		}
		return a.Digest, nil
	}
	if artifact != "" {
		for _, a := range arts {
			if a.Name == artifact {
				return pick(a)
			}
		}
		return "", fmt.Errorf("release has no artifact named %q", artifact)
	}
	if len(arts) == 1 {
		return pick(arts[0])
	}
	last := image[strings.LastIndex(image, "/")+1:]
	for _, a := range arts {
		if a.Name == image || a.Name == last {
			return pick(a)
		}
	}
	if len(arts) == 0 {
		return "", errors.New("release has no artifacts: an image digest is required")
	}
	return "", fmt.Errorf("cannot tell which of the %d release artifacts is image %s (set artifact)", len(arts), image)
}

func sortedKeys(m map[string]string) []string {
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

func validEnv(env map[string]string) error {
	for k := range env {
		if !envKeyRe.MatchString(k) {
			return fmt.Errorf("env %q: invalid variable name", k)
		}
		if strings.HasPrefix(strings.ToUpper(k), "MSN_") {
			return fmt.Errorf("env %s: the MSN_ prefix is reserved", k)
		}
	}
	return nil
}

func validOptionalHTTP(v VerifyFields) error {
	if v.HealthURL != "" {
		if err := httpURL(v.HealthURL); err != nil {
			return fmt.Errorf("healthUrl: %w", err)
		}
	}
	for i, s := range v.Smoke {
		if s.URL == "" {
			continue
		}
		if err := httpURL(s.URL); err != nil {
			return fmt.Errorf("smoke[%d].url: %w", i, err)
		}
	}
	return v.validate()
}

// statusProbe turns a driver Status into a probe result (used when no healthUrl is configured).
func statusProbe(st Status, err error) ProbeResult {
	if err != nil {
		return ProbeResult{Error: err.Error()}
	}
	if !st.Healthy {
		return ProbeResult{Error: "target not ready: " + st.Summary}
	}
	return ProbeResult{OK: true, Status: 200}
}
