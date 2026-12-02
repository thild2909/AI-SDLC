package sandbox

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/docker/docker/api/types/container"
	"github.com/docker/docker/api/types/image"
	"github.com/docker/docker/api/types/mount"
	"github.com/docker/docker/client"
	"github.com/docker/docker/pkg/stdcopy"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// DockerOptions configure the Docker Engine API driver.
type DockerOptions struct {
	// Runtime: "" / runc ⇒ container isolation; kata-runtime ⇒ microvm; runsc (gVisor) ⇒ container.
	Runtime string
	// UsernsMode e.g. "" (daemon default) — "host" is refused.
	UsernsMode string
	// ProxyNetwork is the docker network attached to the egress/credential proxy (used when profile network=proxy).
	ProxyNetwork string
	// SeccompProfile JSON content (empty = docker default profile).
	SeccompProfile string
	UID            int
	TmpSizeMB      int
	// PullMissing pulls ref@digest when the image is not present locally.
	PullMissing bool
	// KillableExec wraps commands so cancelled execs can be killed inside the container (needs /bin/sh).
	KillableExec bool
	// ContainerPrefix (default "msn-").
	ContainerPrefix string
	// EgressCAFile is the host path of the egress proxy's TLS interception CA certificate (PEM). When set, proxy-mode
	// containers get it read-only at EgressCAPath and the trust env (EgressCAEnv) pointing at it.
	EgressCAFile string
}

// DockerDriver creates hardened containers via the Docker Engine API:
// no-new-privileges, cap-drop ALL, read-only rootfs + tmpfs, pids/cpu/mem limits, non-root user 10001,
// network none (or the egress proxy network), env allowlist, image pinned by digest.
type DockerDriver struct {
	cli    *client.Client
	o      DockerOptions
	kernel string
	once   sync.Once
}

// NewDockerDriver connects to the daemon from the environment (DOCKER_HOST etc.) with API version negotiation.
func NewDockerDriver(o DockerOptions) (*DockerDriver, error) {
	cli, err := client.NewClientWithOpts(client.FromEnv, client.WithAPIVersionNegotiation())
	if err != nil {
		return nil, err
	}
	if o.UID == 0 {
		o.UID = 10001
	}
	if o.TmpSizeMB == 0 {
		o.TmpSizeMB = 512
	}
	if o.ContainerPrefix == "" {
		o.ContainerPrefix = "msn-"
	}
	if o.UsernsMode == "host" {
		return nil, herr.New(herr.BadInput, "userns=host disables user namespace isolation")
	}
	return &DockerDriver{cli: cli, o: o}, nil
}

// Close releases the client.
func (d *DockerDriver) Close() error { return d.cli.Close() }

func (d *DockerDriver) Name() string {
	rt := d.o.Runtime
	if rt == "" {
		rt = "runc"
	}
	return "docker/" + rt
}

func (d *DockerDriver) Isolation() Isolation {
	if d.o.Runtime == "kata-runtime" || d.o.Runtime == "kata" {
		return IsolationMicroVM
	}
	return IsolationContainer
}

func (d *DockerDriver) Kernel(ctx context.Context) string {
	d.once.Do(func() {
		info, err := d.cli.Info(ctx)
		rt := d.o.Runtime
		if rt == "" {
			rt = "runc"
		}
		if err != nil {
			d.kernel = "oci-runtime:" + rt
			return
		}
		d.kernel = fmt.Sprintf("oci-runtime:%s/kernel:%s/engine:%s", rt, info.KernelVersion, info.ServerVersion)
	})
	return d.kernel
}

var (
	safeLabel  = regexp.MustCompile(`^[A-Za-z0-9_.:-]+$`)
	safeEnvKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// ContainerName returns the container name for a sandbox.
func (d *DockerDriver) ContainerName(sandboxID string) string { return d.o.ContainerPrefix + sandboxID }

// BuildContainerConfig is the pure hardening builder (unit-tested).
func BuildContainerConfig(req DriverCreateRequest, o DockerOptions) (*container.Config, *container.HostConfig, error) {
	if !ImageDigestRe.MatchString(req.Image.Digest) {
		return nil, nil, herr.New(herr.BadInput, "image must be pinned by sha256 digest")
	}
	if strings.ContainsAny(req.Image.Ref, "@ \t\n\x00") || req.Image.Ref == "" {
		return nil, nil, herr.New(herr.BadInput, "unsafe image ref %q", req.Image.Ref)
	}
	for n, v := range map[string]string{"sandbox_id": req.SandboxID, "tenant_id": req.TenantID, "task_id": req.TaskID} {
		if !safeLabel.MatchString(v) {
			return nil, nil, herr.New(herr.BadInput, "unsafe %s %q", n, v)
		}
	}
	if o.UsernsMode == "host" {
		return nil, nil, herr.New(herr.BadInput, "userns=host disables user namespace isolation")
	}
	uid := o.UID
	if uid == 0 {
		uid = 10001
	}
	tmp := o.TmpSizeMB
	if tmp == 0 {
		tmp = 512
	}
	env := FilterEnv(req.Env, req.Profile.EnvAllowlist)
	network := "none"
	if req.Profile.NetworkMode == "proxy" && req.ProxyURL != "" && o.ProxyNetwork != "" {
		if !safeLabel.MatchString(o.ProxyNetwork) || strings.ContainsAny(req.ProxyURL, "\r\n\x00") {
			return nil, nil, herr.New(herr.BadInput, "unsafe proxy configuration")
		}
		network = o.ProxyNetwork
		env["HTTP_PROXY"], env["HTTPS_PROXY"], env["NO_PROXY"] = req.ProxyURL, req.ProxyURL, ""
		// lowercase too: curl, wget and pip only honour http_proxy / https_proxy for plain-http URLs
		env["http_proxy"], env["https_proxy"], env["no_proxy"] = req.ProxyURL, req.ProxyURL, ""
		if o.EgressCAFile != "" {
			for k, v := range EgressCAEnv() {
				env[k] = v
			}
		}
	}
	for k, v := range req.HarnessEnv {
		env[k] = v
	}
	keys := make([]string, 0, len(env))
	for k, v := range env {
		if !safeEnvKey.MatchString(k) || strings.ContainsAny(v, "\r\n\x00") {
			return nil, nil, herr.New(herr.BadInput, "unsafe env entry %q", k)
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var envList []string
	for _, k := range keys {
		envList = append(envList, k+"="+env[k])
	}
	cfg := &container.Config{
		Image: req.Image.Pinned(), Entrypoint: []string{"sleep"}, Cmd: []string{"infinity"}, User: fmt.Sprintf("%d:%d", uid, uid), Env: envList,
		Labels:          map[string]string{"msn.tenant": req.TenantID, "msn.task": req.TaskID, "msn.sandbox": req.SandboxID, "msn.profile": string(req.Profile.ID)},
		NetworkDisabled: network == "none", AttachStdout: false, AttachStderr: false,
	}
	pids := req.Profile.Pids
	hc := &container.HostConfig{
		ReadonlyRootfs: true,
		CapDrop:        []string{"ALL"},
		SecurityOpt:    []string{"no-new-privileges:true"},
		Tmpfs: map[string]string{
			"/tmp":        fmt.Sprintf("rw,noexec,nosuid,nodev,size=%dm", tmp),
			"/home/agent": fmt.Sprintf("rw,nosuid,nodev,size=%dm,uid=%d,gid=%d", tmp, uid, uid),
		},
		NetworkMode: container.NetworkMode(network),
		Resources: container.Resources{
			NanoCPUs: int64(req.Profile.CPUs * 1e9), Memory: req.Profile.MemoryMB << 20, MemorySwap: req.Profile.MemoryMB << 20, PidsLimit: &pids,
		},
		Privileged: false, AutoRemove: false, Init: boolPtr(true),
		LogConfig: container.LogConfig{Type: "none"},
	}
	if o.SeccompProfile != "" {
		hc.SecurityOpt = append(hc.SecurityOpt, "seccomp="+o.SeccompProfile)
	}
	if o.Runtime != "" && o.Runtime != "runc" {
		hc.Runtime = o.Runtime
	}
	if o.UsernsMode != "" {
		hc.UsernsMode = container.UsernsMode(o.UsernsMode)
	}
	if req.WorkspacePath != "" {
		if strings.ContainsAny(req.WorkspacePath, ",=\x00\r\n") {
			return nil, nil, herr.New(herr.BadInput, "unsafe workspace path")
		}
		hc.Mounts = []mount.Mount{{Type: mount.TypeBind, Source: req.WorkspacePath, Target: "/workspace", ReadOnly: req.Profile.ReadOnlyWorkspace}}
		cfg.WorkingDir = "/workspace"
	} else {
		hc.Tmpfs["/workspace"] = fmt.Sprintf("rw,nosuid,nodev,size=%dm,uid=%d,gid=%d", req.Profile.DiskMB, uid, uid)
		cfg.WorkingDir = "/workspace"
	}
	if network != "none" && o.EgressCAFile != "" {
		if strings.ContainsAny(o.EgressCAFile, ",=\x00\r\n") {
			return nil, nil, herr.New(herr.BadInput, "unsafe egress CA path")
		}
		hc.Mounts = append(hc.Mounts, mount.Mount{Type: mount.TypeBind, Source: o.EgressCAFile, Target: EgressCAPath, ReadOnly: true})
	}
	return cfg, hc, nil
}

func boolPtr(b bool) *bool { return &b }

func (d *DockerDriver) Create(ctx context.Context, req DriverCreateRequest) (string, error) {
	cfg, hc, err := BuildContainerConfig(req, d.o)
	if err != nil {
		return "", err
	}
	if _, err := d.cli.ImageInspect(ctx, cfg.Image); err != nil {
		if !d.o.PullMissing {
			return "", herr.Wrap(herr.PlatformBlocked, err, "image %s not present and pulling is disabled", cfg.Image)
		}
		rc, perr := d.cli.ImagePull(ctx, cfg.Image, image.PullOptions{})
		if perr != nil {
			return "", herr.Wrap(herr.UpstreamBroken, perr, "pull %s", cfg.Image)
		}
		_, _ = io.Copy(io.Discard, rc)
		_ = rc.Close()
	}
	name := d.ContainerName(req.SandboxID)
	resp, err := d.cli.ContainerCreate(ctx, cfg, hc, nil, nil, name)
	if err != nil {
		return "", herr.Wrap(herr.UpstreamBroken, err, "container create")
	}
	if err := d.cli.ContainerStart(ctx, resp.ID, container.StartOptions{}); err != nil {
		_ = d.cli.ContainerRemove(context.Background(), resp.ID, container.RemoveOptions{Force: true})
		return "", herr.Wrap(herr.UpstreamBroken, err, "container start")
	}
	return resp.ID, nil
}

// Inspect returns the raw container inspect (integration tests verify hardening).
func (d *DockerDriver) Inspect(ctx context.Context, ref string) (container.InspectResponse, error) {
	return d.cli.ContainerInspect(ctx, ref)
}

func (d *DockerDriver) Exec(ctx context.Context, ref string, argv []string, o ExecOptions) (ExecResult, error) {
	if len(argv) == 0 {
		return ExecResult{}, herr.New(herr.BadInput, "empty command")
	}
	if strings.ContainsAny(o.Cwd, "\r\n\x00") {
		return ExecResult{}, herr.New(herr.BadInput, "unsafe cwd")
	}
	var env []string
	for k, v := range o.Env {
		if !safeEnvKey.MatchString(k) || strings.ContainsAny(v, "\r\n\x00") {
			return ExecResult{}, herr.New(herr.BadInput, "unsafe env entry %q", k)
		}
		env = append(env, k+"="+v)
	}
	sort.Strings(env)
	execID := fmt.Sprintf("%d", time.Now().UnixNano())
	pidFile := "/tmp/.msn-exec-" + execID + ".pid"
	cmd := argv
	if d.o.KillableExec {
		cmd = append([]string{"sh", "-c", `echo $$ > "$0"; exec "$@"`, pidFile}, argv...)
	}
	if o.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, o.Timeout)
		defer cancel()
	}
	created, err := d.cli.ContainerExecCreate(ctx, ref, container.ExecOptions{
		Cmd: cmd, Env: env, WorkingDir: o.Cwd, AttachStdout: true, AttachStderr: true, AttachStdin: o.Stdin != nil,
	})
	if err != nil {
		return ExecResult{}, herr.Wrap(herr.UpstreamBroken, err, "exec create")
	}
	att, err := d.cli.ContainerExecAttach(ctx, created.ID, container.ExecAttachOptions{})
	if err != nil {
		return ExecResult{}, herr.Wrap(herr.UpstreamBroken, err, "exec attach")
	}
	defer att.Close()
	if o.Stdin != nil {
		go func() {
			_, _ = io.Copy(att.Conn, o.Stdin)
			_ = att.CloseWrite()
		}()
	}
	stdout, stderr := o.Stdout, o.Stderr
	if stdout == nil {
		stdout = io.Discard
	}
	if stderr == nil {
		stderr = io.Discard
	}
	copyDone := make(chan error, 1)
	go func() { _, err := stdcopy.StdCopy(stdout, stderr, att.Reader); copyDone <- err }()
	res := ExecResult{}
	select {
	case err := <-copyDone:
		if err != nil && !errors.Is(err, io.EOF) && ctx.Err() == nil {
			return res, herr.Wrap(herr.UpstreamBroken, err, "exec stream")
		}
	case <-ctx.Done():
		res.Killed = true
		res.TimedOut = errors.Is(ctx.Err(), context.DeadlineExceeded)
		att.Close()
		if d.o.KillableExec {
			d.killExec(ref, pidFile)
		}
	}
	// Exec inspect with a fresh context (the original may be cancelled).
	ictx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for i := 0; i < 50; i++ {
		ins, err := d.cli.ContainerExecInspect(ictx, created.ID)
		if err != nil {
			return res, herr.Wrap(herr.UpstreamBroken, err, "exec inspect")
		}
		if !ins.Running {
			res.ExitCode = ins.ExitCode
			break
		}
		if res.Killed {
			res.ExitCode = 137
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if res.Killed && res.ExitCode == 0 {
		res.ExitCode = 137
	}
	return res, nil
}

func (d *DockerDriver) killExec(ref, pidFile string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	script := fmt.Sprintf(`p=$(cat %s 2>/dev/null) && [ -n "$p" ] && kill -TERM "$p" 2>/dev/null; sleep 1; [ -n "$p" ] && kill -KILL "$p" 2>/dev/null; rm -f %s; true`, pidFile, pidFile)
	c, err := d.cli.ContainerExecCreate(ctx, ref, container.ExecOptions{Cmd: []string{"sh", "-c", script}})
	if err != nil {
		return
	}
	_ = d.cli.ContainerExecStart(ctx, c.ID, container.ExecStartOptions{Detach: true})
}

func (d *DockerDriver) Destroy(ctx context.Context, ref string) error {
	err := d.cli.ContainerRemove(ctx, ref, container.RemoveOptions{Force: true, RemoveVolumes: true})
	if err != nil && !strings.Contains(strings.ToLower(err.Error()), "no such container") {
		return herr.Wrap(herr.UpstreamBroken, err, "container remove")
	}
	return nil
}
