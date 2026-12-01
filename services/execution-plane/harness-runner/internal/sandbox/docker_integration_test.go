//go:build integration

package sandbox

import (
	"bytes"
	"context"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/docker/docker/api/types/image"
	"github.com/docker/docker/client"
)

// resolveAlpine pulls alpine and returns it pinned by its repo digest.
func resolveAlpine(t *testing.T) ImageRef {
	t.Helper()
	ctx := context.Background()
	cli, err := client.NewClientWithOpts(client.FromEnv, client.WithAPIVersionNegotiation())
	if err != nil {
		t.Skipf("docker client: %v", err)
	}
	defer cli.Close()
	if _, err := cli.Ping(ctx); err != nil {
		t.Skipf("docker not reachable: %v", err)
	}
	ref := os.Getenv("MSN_TEST_IMAGE")
	if ref == "" {
		ref = "alpine:3.20"
	}
	ins, err := cli.ImageInspect(ctx, ref)
	if err != nil {
		rc, perr := cli.ImagePull(ctx, ref, image.PullOptions{})
		if perr != nil {
			t.Skipf("cannot pull %s: %v", ref, perr)
		}
		_, _ = io.Copy(io.Discard, rc)
		rc.Close()
		ins, err = cli.ImageInspect(ctx, ref)
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, rd := range ins.RepoDigests {
		name, dg, ok := strings.Cut(rd, "@")
		if ok && ImageDigestRe.MatchString(dg) {
			return ImageRef{Ref: name, Digest: dg}
		}
	}
	t.Skipf("image %s has no repo digest", ref)
	return ImageRef{}
}

func TestDockerDriverHardenedAlpine(t *testing.T) {
	img := resolveAlpine(t)
	d, err := NewDockerDriver(DockerOptions{KillableExec: true})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	m := NewManager(ManagerOptions{Driver: d, AllowWeakerIsolation: true, Signer: HMACSigner("it", []byte("k"))})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	box, err := m.Create(ctx, Spec{TenantID: "t_it", TaskID: "task_it", ProfileID: DevBuild, Image: img, PolicyBundleHash: "pb_it", EgressVars: map[string]string{"org": "acme"}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = m.Destroy(context.Background(), box.SandboxID) }()
	if _, err := m.Exec(ctx, box.SandboxID, []string{"echo", "x"}, ExecOptions{}); err == nil {
		t.Fatal("exec before attestation must be refused")
	}
	att, err := m.Attest(ctx, box.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(att.Kernel, "oci-runtime:runc") || att.ImageDigest != img.Digest {
		t.Fatalf("attestation %+v", att)
	}

	r, err := m.Exec(ctx, box.SandboxID, []string{"echo", "hello from sandbox"}, ExecOptions{})
	if err != nil || r.ExitCode != 0 || strings.TrimSpace(r.Stdout) != "hello from sandbox" {
		t.Fatalf("echo: %v %+v", err, r)
	}

	// hardening as seen by the engine
	got, _ := m.Get(box.SandboxID)
	ins, err := d.Inspect(ctx, got.DriverRef)
	if err != nil {
		t.Fatal(err)
	}
	hc := ins.HostConfig
	if !hc.ReadonlyRootfs || len(hc.CapDrop) == 0 || hc.CapDrop[0] != "ALL" || string(hc.NetworkMode) != "none" || hc.PidsLimit == nil || *hc.PidsLimit != 1024 {
		t.Fatalf("hardening not applied: %+v", hc)
	}
	if ins.Config.User != "10001:10001" {
		t.Fatalf("user %q", ins.Config.User)
	}

	// inside: non-root, read-only rootfs, no network, no caps
	r, _ = m.Exec(ctx, box.SandboxID, []string{"sh", "-c", "id -u; touch /etc/x 2>&1 || echo RO; grep CapEff /proc/self/status; ip route 2>/dev/null | wc -l"}, ExecOptions{})
	out := r.Stdout
	if !strings.HasPrefix(out, "10001\n") || !strings.Contains(out, "RO") || !strings.Contains(out, "CapEff:\t0000000000000000") {
		t.Fatalf("inside checks: %q", out)
	}

	// streaming + stdin
	var buf bytes.Buffer
	r, err = m.Exec(ctx, box.SandboxID, []string{"cat"}, ExecOptions{Stdin: strings.NewReader("piped"), Stdout: &buf})
	if err != nil || buf.String() != "piped" {
		t.Fatalf("stdin: %v %q", err, buf.String())
	}

	// exit codes and kill on timeout
	r, _ = m.Exec(ctx, box.SandboxID, []string{"sh", "-c", "exit 7"}, ExecOptions{})
	if r.ExitCode != 7 {
		t.Fatalf("exit %d", r.ExitCode)
	}
	start := time.Now()
	r, _ = m.Exec(ctx, box.SandboxID, []string{"sleep", "30"}, ExecOptions{Timeout: 500 * time.Millisecond})
	if !r.TimedOut || time.Since(start) > 15*time.Second {
		t.Fatalf("timeout/kill: %+v after %s", r, time.Since(start))
	}
	time.Sleep(1500 * time.Millisecond)
	r, _ = m.Exec(ctx, box.SandboxID, []string{"sh", "-c", "ps | grep -c '[s]leep 30' || true"}, ExecOptions{})
	if strings.TrimSpace(r.Stdout) != "0" {
		t.Fatalf("killed process still running: %q", r.Stdout)
	}
}
