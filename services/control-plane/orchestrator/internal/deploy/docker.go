package deploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// DockerConfig is the `docker` target configuration: one container on a Docker host (the worker's daemon or a
// docker context), replaced by the release image pinned BY DIGEST (repository@sha256:… from the release artifacts).
type DockerConfig struct {
	Image         string            `json:"image"`
	Artifact      string            `json:"artifact,omitempty"`
	ContainerName string            `json:"containerName"`
	Context       string            `json:"context,omitempty"`
	Ports         []string          `json:"ports,omitempty"`
	Env           map[string]string `json:"env,omitempty"`
	// EnvFileSecretRef names a worker secret whose value is the path of an env file (secrets never inline).
	EnvFileSecretRef string   `json:"envFileSecretRef,omitempty"`
	Network          string   `json:"network,omitempty"`
	Args             []string `json:"args,omitempty"`
	TimeoutSec       int      `json:"timeoutSec,omitempty"`
	DryRun           bool     `json:"dryRun,omitempty"`
	VerifyFields
}

var (
	containerNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$`)
	portRe          = regexp.MustCompile(`^((\d{1,3}\.){3}\d{1,3}:)?\d{1,5}:\d{1,5}(/(tcp|udp))?$`)
	networkRe       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)
)

// Docker drives the docker CLI (argv, no shell).
type Docker struct {
	Runner  CommandRunner
	Secrets SecretResolver
	HTTP    *http.Client
}

func (Docker) Name() string { return "docker" }

func parseDocker(raw json.RawMessage) (DockerConfig, error) {
	var c DockerConfig
	if err := strictDecode(raw, &c); err != nil {
		return c, err
	}
	bad := func(err error) (DockerConfig, error) { return c, fmt.Errorf("invalid target config: %w", err) }
	if err := validImageRepo(c.Image); err != nil {
		return bad(err)
	}
	if !containerNameRe.MatchString(c.ContainerName) || strings.HasSuffix(c.ContainerName, prevSuffix) {
		return bad(errors.New("containerName is required (letters, digits, _ . -; max 63)"))
	}
	if c.Context != "" && !contextRe.MatchString(c.Context) {
		return bad(errors.New("context: invalid docker context name"))
	}
	for i, p := range c.Ports {
		if !portRe.MatchString(p) {
			return bad(fmt.Errorf("ports[%d]: expected [ip:]hostPort:containerPort[/tcp|udp]", i))
		}
	}
	if err := validEnv(c.Env); err != nil {
		return bad(err)
	}
	if err := validSecretRef("envFileSecretRef", c.EnvFileSecretRef, false); err != nil {
		return bad(err)
	}
	if c.Network != "" && !networkRe.MatchString(c.Network) {
		return bad(errors.New("network: invalid network name"))
	}
	if len(c.Args) > 64 {
		return bad(errors.New("args: at most 64"))
	}
	if c.TimeoutSec < 0 || c.TimeoutSec > 7200 {
		return bad(errors.New("timeoutSec must be in [0,7200]"))
	}
	if err := validOptionalHTTP(c.VerifyFields); err != nil {
		return bad(err)
	}
	return c, nil
}

const prevSuffix = "-msn-prev"

func (Docker) Validate(cfg json.RawMessage) error { _, err := parseDocker(cfg); return err }

func (d Docker) tools(c DockerConfig, log Logger) *toolset {
	return newToolset("docker", d.Runner, d.Secrets, c.DryRun, log)
}

func (d Docker) base(c DockerConfig) []string {
	if c.Context != "" {
		return []string{"--context", c.Context}
	}
	return nil
}

func (d Docker) cmd(c DockerConfig, readOnly bool, args ...string) Cmd {
	return Cmd{Name: "docker", Args: append(d.base(c), args...), ReadOnly: readOnly}
}

// Preflight: valid config, docker binary present, env-file secret resolvable.
func (d Docker) Preflight(_ context.Context, cfg json.RawMessage) error {
	c, err := parseDocker(cfg)
	if err != nil {
		return err
	}
	t := d.tools(c, nil)
	if err := t.need("docker"); err != nil {
		return err
	}
	if c.EnvFileSecretRef != "" {
		if _, err := t.secret("envFileSecretRef", c.EnvFileSecretRef); err != nil {
			return err
		}
	}
	return nil
}

// Run: deploy → pull repo@digest, keep the running container as <name>-msn-prev (stopped), run the new one (restored
// on failure); rollback → redeploy the previous release's digest, else swap the kept previous container back;
// undeploy → remove the container.
func (d Docker) Run(ctx context.Context, req Request, log Logger) error {
	c, err := parseDocker(req.Config)
	if err != nil {
		return err
	}
	if err := d.Preflight(ctx, req.Config); err != nil {
		return err
	}
	t := d.tools(c, log)
	timeout := time.Duration(c.TimeoutSec) * time.Second
	if timeout == 0 {
		timeout = 900 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if c.DryRun {
		log("system", "dry-run: mutating docker commands are logged, not executed")
	}
	switch req.Mode {
	case ModeDeploy:
		digest, err := imageDigest(req.Artifacts, c.Artifact, c.Image)
		if err != nil {
			return err
		}
		return d.replace(ctx, t, c, req, c.Image+"@"+digest)
	case ModeRollback:
		if digest, derr := imageDigest(req.Artifacts, c.Artifact, c.Image); derr == nil {
			log("system", fmt.Sprintf("rollback: redeploying %s@%s (version %s)", c.Image, digest, req.RollbackToVersion))
			return d.replace(ctx, t, c, req, c.Image+"@"+digest)
		} else {
			log("system", "rollback: no previous image digest ("+derr.Error()+"); restoring the kept previous container")
		}
		if _, err := t.run(ctx, d.cmd(c, true, "container", "inspect", "--format", "{{.Config.Image}}", c.ContainerName+prevSuffix)); err != nil {
			return fmt.Errorf("rollback impossible: no previous image digest and no kept container %s%s", c.ContainerName, prevSuffix)
		}
		_, _ = t.run(ctx, d.cmd(c, false, "rm", "-f", c.ContainerName))
		if _, err := t.run(ctx, d.cmd(c, false, "rename", c.ContainerName+prevSuffix, c.ContainerName)); err != nil {
			return err
		}
		_, err := t.run(ctx, d.cmd(c, false, "start", c.ContainerName))
		return err
	case ModeUndeploy:
		if _, err := t.run(ctx, d.cmd(c, false, "rm", "-f", c.ContainerName)); err != nil {
			return err
		}
		_, _ = t.run(ctx, d.cmd(c, false, "rm", "-f", c.ContainerName+prevSuffix))
		return nil
	default:
		return fmt.Errorf("unknown mode %q", req.Mode)
	}
}

func (d Docker) replace(ctx context.Context, t *toolset, c DockerConfig, req Request, ref string) error {
	if _, err := t.run(ctx, d.cmd(c, false, "pull", ref)); err != nil {
		return err
	}
	_, inspectErr := t.run(ctx, Cmd{Name: "docker", Args: append(d.base(c), "container", "inspect", "--format", "{{.Config.Image}}", c.ContainerName), ReadOnly: true, Quiet: true})
	exists := inspectErr == nil
	if exists {
		_, _ = t.run(ctx, d.cmd(c, false, "rm", "-f", c.ContainerName+prevSuffix))
		if _, err := t.run(ctx, d.cmd(c, false, "rename", c.ContainerName, c.ContainerName+prevSuffix)); err != nil {
			return err
		}
		if _, err := t.run(ctx, d.cmd(c, false, "stop", c.ContainerName+prevSuffix)); err != nil {
			return d.restore(ctx, t, c, err)
		}
	}
	args := []string{"run", "--detach", "--name", c.ContainerName, "--restart", "unless-stopped",
		"--label", "msn.release=" + req.ReleaseID, "--label", "msn.version=" + req.Version, "--label", "msn.deployment=" + req.DeploymentID}
	for _, p := range c.Ports {
		args = append(args, "--publish", p)
	}
	for _, k := range sortedKeys(c.Env) {
		args = append(args, "--env", k+"="+c.Env[k])
	}
	if c.EnvFileSecretRef != "" {
		path, err := t.secret("envFileSecretRef", c.EnvFileSecretRef)
		if err != nil {
			return err
		}
		args = append(args, "--env-file", path)
	}
	if c.Network != "" {
		args = append(args, "--network", c.Network)
	}
	args = append(args, ref)
	args = append(args, c.Args...)
	if _, err := t.run(ctx, d.cmd(c, false, args...)); err != nil {
		if exists {
			return d.restore(ctx, t, c, err)
		}
		return err
	}
	return nil
}

// restore puts the previous container back after a failed replacement.
func (d Docker) restore(ctx context.Context, t *toolset, c DockerConfig, cause error) error {
	t.log("system", "replacement failed, restoring the previous container: "+cause.Error())
	_, _ = t.run(ctx, d.cmd(c, false, "rm", "-f", c.ContainerName))
	if _, err := t.run(ctx, d.cmd(c, false, "rename", c.ContainerName+prevSuffix, c.ContainerName)); err != nil {
		return fmt.Errorf("%w (restore failed: %v)", cause, err)
	}
	if _, err := t.run(ctx, d.cmd(c, false, "start", c.ContainerName)); err != nil {
		return fmt.Errorf("%w (restart of the previous container failed: %v)", cause, err)
	}
	return cause
}

type dockerInspect struct {
	Image  string `json:"Image"`
	Config struct {
		Image string `json:"Image"`
	} `json:"Config"`
	State struct {
		Status   string `json:"Status"`
		Running  bool   `json:"Running"`
		ExitCode int    `json:"ExitCode"`
		Health   *struct {
			Status string `json:"Status"`
		} `json:"Health"`
	} `json:"State"`
}

// Status inspects the container (read-only): running, health (when the image defines a HEALTHCHECK), image.
func (d Docker) Status(ctx context.Context, cfg json.RawMessage, log Logger) (Status, error) {
	c, err := parseDocker(cfg)
	if err != nil {
		return Status{}, err
	}
	t := d.tools(c, log)
	if err := t.need("docker"); err != nil {
		return Status{}, err
	}
	out, err := t.runner.Run(ctx, Cmd{Name: "docker", Args: append(d.base(c), "container", "inspect", c.ContainerName), ReadOnly: true, Quiet: true}, nil)
	if err != nil {
		return Status{Exists: false, Desired: 1, Summary: "container " + c.ContainerName + " not found", DryRun: c.DryRun}, nil
	}
	var xs []dockerInspect
	if err := json.Unmarshal([]byte(out), &xs); err != nil || len(xs) == 0 {
		return Status{}, fmt.Errorf("docker inspect: unexpected output: %v", err)
	}
	x := xs[0]
	health := ""
	if x.State.Health != nil {
		health = x.State.Health.Status
	}
	st := Status{Exists: true, Image: x.Config.Image, Desired: 1, DryRun: c.DryRun, Detail: map[string]any{"state": x.State.Status, "health": health, "image_id": x.Image}}
	st.Healthy = x.State.Running && (health == "" || health == "healthy")
	if x.State.Running {
		st.Ready = 1
	}
	st.Summary = fmt.Sprintf("container %s %s", c.ContainerName, x.State.Status)
	if health != "" {
		st.Summary += " (" + health + ")"
	}
	return st, nil
}

// Probe: HTTP when a URL is configured, else the container state (running and, when defined, healthy).
func (d Docker) Probe(ctx context.Context, cfg json.RawMessage, chk Check) ProbeResult {
	if chk.URL != "" {
		return httpProbe(ctx, d.HTTP, chk)
	}
	t0 := time.Now()
	r := statusProbe(d.Status(ctx, cfg, nil))
	r.LatencyMs = float64(time.Since(t0).Microseconds()) / 1000
	return r
}
