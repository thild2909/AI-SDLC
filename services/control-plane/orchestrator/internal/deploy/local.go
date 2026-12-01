package deploy

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// LocalProcessConfig is the `local-process` target configuration (JSON, camelCase). The command is an argv array
// executed WITHOUT a shell; release facts reach it through MSN_* environment variables, never by string templating.
type LocalProcessConfig struct {
	Command         []string          `json:"command"`
	Workdir         string            `json:"workdir,omitempty"`
	Env             map[string]string `json:"env,omitempty"`
	TimeoutSec      int               `json:"timeoutSec,omitempty"`
	RollbackCommand []string          `json:"rollbackCommand,omitempty"`
	UndeployCommand []string          `json:"undeployCommand,omitempty"`
	VerifyFields
}

// LocalProcess runs a configured command on the worker host, then the target is health-checked over HTTP.
type LocalProcess struct {
	// HTTP is the client used by probes (default: http.DefaultClient with per-check timeouts).
	HTTP *http.Client
}

func (LocalProcess) Name() string { return "local-process" }

func parseLocal(raw json.RawMessage) (LocalProcessConfig, error) {
	var c LocalProcessConfig
	if err := strictDecode(raw, &c); err != nil {
		return c, err
	}
	if len(c.Command) == 0 || strings.TrimSpace(c.Command[0]) == "" {
		return c, errors.New("invalid target config: command (argv array) is required")
	}
	if c.HealthURL == "" {
		return c, errors.New("invalid target config: healthUrl is required")
	}
	if err := httpURL(c.HealthURL); err != nil {
		return c, fmt.Errorf("invalid target config: healthUrl: %w", err)
	}
	for i, s := range c.Smoke {
		if err := httpURL(s.URL); err != nil {
			return c, fmt.Errorf("invalid target config: smoke[%d].url: %w", i, err)
		}
	}
	if c.TimeoutSec < 0 {
		return c, errors.New("invalid target config: timeoutSec must be ≥ 0")
	}
	for k := range c.Env {
		if strings.HasPrefix(strings.ToUpper(k), "MSN_") {
			return c, fmt.Errorf("invalid target config: env %s: the MSN_ prefix is reserved", k)
		}
	}
	if err := c.VerifyFields.validate(); err != nil {
		return c, fmt.Errorf("invalid target config: %w", err)
	}
	return c, nil
}

func httpURL(s string) error {
	u, err := url.Parse(s)
	if err != nil {
		return err
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return fmt.Errorf("%q is not an http(s) URL", s)
	}
	return nil
}

func (LocalProcess) Validate(cfg json.RawMessage) error { _, err := parseLocal(cfg); return err }

// Run executes the argv for the mode: deploy → command; rollback → rollbackCommand (else command with the previous
// version's environment); undeploy → undeployCommand (required). Exit code 0 = success.
func (l LocalProcess) Run(ctx context.Context, req Request, log Logger) error {
	c, err := parseLocal(req.Config)
	if err != nil {
		return err
	}
	argv := c.Command
	switch req.Mode {
	case ModeDeploy:
	case ModeRollback:
		if len(c.RollbackCommand) > 0 {
			argv = c.RollbackCommand
		}
	case ModeUndeploy:
		if len(c.UndeployCommand) == 0 {
			return errors.New("undeploy requested but no undeployCommand is configured")
		}
		argv = c.UndeployCommand
	default:
		return fmt.Errorf("unknown mode %q", req.Mode)
	}
	timeout := time.Duration(c.TimeoutSec) * time.Second
	if timeout == 0 {
		timeout = 600 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, argv[0], argv[1:]...)
	cmd.Dir = c.Workdir
	arts, _ := json.Marshal(req.Artifacts)
	if req.Artifacts == nil {
		arts = []byte("[]")
	}
	env := os.Environ()
	for k, v := range c.Env {
		env = append(env, k+"="+v)
	}
	env = append(env, "MSN_RELEASE_ID="+req.ReleaseID, "MSN_RELEASE_VERSION="+req.Version, "MSN_ENVIRONMENT="+req.Environment,
		"MSN_DEPLOYMENT_ID="+req.DeploymentID, "MSN_ARTIFACTS="+string(arts), "MSN_DEPLOY_MODE="+string(req.Mode), "MSN_ROLLBACK_TO_VERSION="+req.RollbackToVersion)
	cmd.Env = env
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	log("system", fmt.Sprintf("%s: exec %q (timeout %s)", req.Mode, argv, timeout))
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start %q: %w", argv[0], err)
	}
	var wg sync.WaitGroup
	pipe := func(stream string, r io.Reader) {
		defer wg.Done()
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			log(stream, sc.Text())
		}
	}
	wg.Add(2)
	go pipe("stdout", stdout)
	go pipe("stderr", stderr)
	wg.Wait()
	err = cmd.Wait()
	if cctx.Err() == context.DeadlineExceeded {
		return fmt.Errorf("%s timed out after %s", req.Mode, timeout)
	}
	if err != nil {
		return fmt.Errorf("%s command failed: %w", req.Mode, err)
	}
	log("system", fmt.Sprintf("%s: exit 0", req.Mode))
	return nil
}

// Probe performs an HTTP GET; ok = expected status (and body contains the configured text).
func (l LocalProcess) Probe(ctx context.Context, _ json.RawMessage, c Check) ProbeResult {
	return httpProbe(ctx, l.HTTP, c)
}

func httpProbe(ctx context.Context, client *http.Client, c Check) ProbeResult {
	if client == nil {
		client = http.DefaultClient
	}
	to := c.Timeout
	if to <= 0 {
		to = 5 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, to)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, c.URL, nil)
	if err != nil {
		return ProbeResult{Error: err.Error()}
	}
	t0 := time.Now()
	resp, err := client.Do(req)
	lat := float64(time.Since(t0).Microseconds()) / 1000
	if err != nil {
		return ProbeResult{LatencyMs: lat, Error: err.Error()}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	expect := c.ExpectStatus
	if expect == 0 {
		expect = 200
	}
	r := ProbeResult{Status: resp.StatusCode, LatencyMs: lat, OK: resp.StatusCode == expect}
	if r.OK && c.Contains != "" && !strings.Contains(string(body), c.Contains) {
		r.OK, r.Error = false, fmt.Sprintf("body does not contain %q", c.Contains)
	}
	if !r.OK && r.Error == "" {
		r.Error = fmt.Sprintf("HTTP %d (expected %d)", resp.StatusCode, expect)
	}
	return r
}
