package sandbox

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

var testImage = ImageRef{Ref: "registry.msn.internal/dev-build", Digest: "sha256:" + strings.Repeat("a", 64)}

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func newMgr(d Driver, mut ...func(*ManagerOptions)) (*Manager, *clock) {
	c := &clock{t: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)}
	n := 0
	o := ManagerOptions{Driver: d, Now: c.now, IDs: func() string { n++; return string(rune('a'+n-1)) + "1" }}
	for _, f := range mut {
		f(&o)
	}
	return NewManager(o), c
}

func spec() Spec {
	return Spec{TenantID: "t_acme", TaskID: "t_101", ProfileID: DevBuild, Image: testImage, PolicyBundleHash: "pb1", EgressVars: map[string]string{"org": "acme"},
		Env: map[string]string{"LANG": "C", "AWS_SECRET_ACCESS_KEY": "nope"}}
}

func TestCreateAttestExec(t *testing.T) {
	d := NewFakeDriver()
	d.Respond = func(argv []string, o ExecOptions) ExecResult {
		_, _ = o.Stdout.Write([]byte("hi\n"))
		return ExecResult{ExitCode: 0}
	}
	m, _ := newMgr(d, func(o *ManagerOptions) { o.Signer = HMACSigner("k1", []byte("secret")) })
	ctx := context.Background()
	box, err := m.Create(ctx, spec())
	if err != nil {
		t.Fatal(err)
	}
	if _, has := d.Created[0].Env["AWS_SECRET_ACCESS_KEY"]; has {
		t.Fatal("env allowlist not applied")
	}
	if box.EgressRules[0] != "GET,POST api.github.com/repos/acme/**" {
		t.Fatal(box.EgressRules)
	}
	// not attested yet ⇒ refuse
	if _, err := m.Exec(ctx, box.SandboxID, []string{"echo"}, ExecOptions{}); !herr.Is(err, herr.SandboxNotAttested) {
		t.Fatalf("exec before attest: %v", err)
	}
	att, err := m.Attest(ctx, box.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if att.Digest != ComputeDigest(*att) || att.Signature == "" || att.Kernel != "fake-kernel-1" {
		t.Fatalf("attestation %+v", att)
	}
	r, err := m.Exec(ctx, box.SandboxID, []string{"echo", "hi"}, ExecOptions{})
	if err != nil || r.Stdout != "hi\n" {
		t.Fatalf("exec %v %+v", err, r)
	}
	if err := m.Destroy(ctx, box.SandboxID); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Exec(ctx, box.SandboxID, []string{"echo"}, ExecOptions{}); !herr.Is(err, herr.SandboxNotAttested) {
		t.Fatalf("exec after destroy: %v", err)
	}
}

func TestAttestationVerification(t *testing.T) {
	m, c := newMgr(NewFakeDriver())
	ctx := context.Background()
	box, _ := m.Create(ctx, spec())
	att, _ := m.Attest(ctx, box.SandboxID)
	x := Expectations{TenantID: "t_acme", TaskID: "t_101", PolicyBundleHash: "pb1", Now: c.t}
	if err := Ensure(att, x); err != nil {
		t.Fatal(err)
	}
	if err := Ensure(nil, x); !herr.Is(err, herr.SandboxNotAttested) {
		t.Fatal("nil attestation must be refused")
	}
	bad := *att
	bad.ImageDigest = "sha256:" + strings.Repeat("b", 64)
	if err := Ensure(&bad, x); err == nil || !strings.Contains(err.Error(), "tampered") {
		t.Fatalf("tampered: %v", err)
	}
	for name, xx := range map[string]Expectations{
		"tenant": {TenantID: "other", Now: c.t}, "task": {TaskID: "other", Now: c.t}, "bundle": {PolicyBundleHash: "pb2", Now: c.t},
		"expired": {Now: c.t.Add(5 * time.Hour)}, "signer": {Signer: HMACSigner("k", []byte("x")), Now: c.t},
	} {
		if err := Ensure(att, xx); err == nil {
			t.Fatalf("%s: expected refusal", name)
		}
	}
	// TTL elapsed mid-run ⇒ Verify fails
	c.t = c.t.Add(4*time.Hour + time.Second)
	if err := m.Verify(box.SandboxID); !herr.Is(err, herr.SandboxNotAttested) {
		t.Fatalf("expired verify: %v", err)
	}
}

func TestIsolationNoneRefusedByDefault(t *testing.T) {
	ld := NewFakeDriver()
	ld.IsolationV = IsolationNone
	m, _ := newMgr(ld)
	if _, err := m.Create(context.Background(), spec()); !herr.Is(err, herr.SandboxNotAttested) {
		t.Fatalf("isolation none must be refused: %v", err)
	}
	if _, err := NewLocalDriver(false); err == nil {
		t.Fatal("LocalDriver without dev flag must be refused")
	}
	// With the dev flag the manager creates it, but a default verifier still refuses the attestation.
	m2, c := newMgr(ld, func(o *ManagerOptions) { o.AllowUnisolated = true; o.AllowWeakerIsolation = true })
	box, err := m2.Create(context.Background(), spec())
	if err != nil {
		t.Fatal(err)
	}
	att, _ := m2.Attest(context.Background(), box.SandboxID)
	if err := Ensure(att, Expectations{Now: c.t}); err == nil {
		t.Fatal("isolation=none attestation must be refused unless explicitly allowed")
	}
	if err := Ensure(att, Expectations{Now: c.t, AllowedIsolation: []Isolation{IsolationNone}}); err != nil {
		t.Fatal(err)
	}
}

func TestProfileConstraints(t *testing.T) {
	d := NewFakeDriver()
	d.IsolationV = IsolationContainer
	m, _ := newMgr(d)
	if _, err := m.Create(context.Background(), spec()); !herr.Is(err, herr.PlatformBlocked) {
		t.Fatalf("dev-build needs microvm: %v", err)
	}
	s := spec()
	s.ProfileID = ReadonlyAnalysis
	if _, err := m.Create(context.Background(), s); err != nil {
		t.Fatalf("readonly-analysis on container: %v", err)
	}
	m2, _ := newMgr(NewFakeDriver())
	s = spec()
	s.Image.Digest = "latest"
	if _, err := m2.Create(context.Background(), s); !herr.Is(err, herr.BadInput) {
		t.Fatal("unpinned image accepted")
	}
	s = spec()
	s.EgressVars = nil
	if _, err := m2.Create(context.Background(), s); err == nil {
		t.Fatal("unbound egress variable accepted")
	}
	s = spec()
	s.EgressVars = map[string]string{"org": "acme/../*"}
	if _, err := m2.Create(context.Background(), s); err == nil {
		t.Fatal("unsafe egress variable accepted")
	}
	s = spec()
	s.ProfileID = DeployRunner
	s.EgressVars = map[string]string{"cloudApiHost": "api.cloud"}
	if _, err := m2.Create(context.Background(), s); !herr.Is(err, herr.ApprovalRequired) {
		t.Fatal("deploy-runner without approval token accepted")
	}
}

func TestDockerHardeningConfig(t *testing.T) {
	p := Profiles[DevBuild]
	req := DriverCreateRequest{SandboxID: "sbx_1", TenantID: "t1", TaskID: "k1", Profile: p, Image: testImage,
		Env: map[string]string{"LANG": "C", "SECRET": "x"}, WorkspacePath: "/srv/wt/k1"}
	cfg, hc, err := BuildContainerConfig(req, DockerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Image != testImage.Ref+"@"+testImage.Digest || cfg.User != "10001:10001" || !cfg.NetworkDisabled {
		t.Fatalf("cfg %+v", cfg)
	}
	for _, e := range cfg.Env {
		if strings.HasPrefix(e, "SECRET=") {
			t.Fatal("env allowlist")
		}
	}
	if !hc.ReadonlyRootfs || len(hc.CapDrop) != 1 || hc.CapDrop[0] != "ALL" || hc.SecurityOpt[0] != "no-new-privileges:true" ||
		string(hc.NetworkMode) != "none" || *hc.PidsLimit != 1024 || hc.Memory != 8192<<20 || hc.NanoCPUs != 4e9 || hc.Privileged {
		t.Fatalf("hc %+v", hc)
	}
	if !strings.Contains(hc.Tmpfs["/tmp"], "noexec") || hc.Mounts[0].Target != "/workspace" || hc.Mounts[0].ReadOnly {
		t.Fatalf("mounts %+v %+v", hc.Tmpfs, hc.Mounts)
	}
	// proxy network only with proxy URL + network
	req.ProxyURL = "http://proxy:3128"
	cfg, hc, _ = BuildContainerConfig(req, DockerOptions{ProxyNetwork: "msn-egress"})
	if string(hc.NetworkMode) != "msn-egress" || cfg.NetworkDisabled {
		t.Fatal("proxy network")
	}
	// rejects unsafe inputs
	for _, bad := range []func(*DriverCreateRequest){
		func(r *DriverCreateRequest) { r.Image.Digest = "sha256:short" },
		func(r *DriverCreateRequest) { r.Image.Ref = "evil@sha256:x" },
		func(r *DriverCreateRequest) { r.TenantID = "a b" },
		func(r *DriverCreateRequest) { r.WorkspacePath = "/a,readonly=false" },
	} {
		r := req
		bad(&r)
		if _, _, err := BuildContainerConfig(r, DockerOptions{}); err == nil {
			t.Fatal("unsafe input accepted")
		}
	}
	if _, _, err := BuildContainerConfig(req, DockerOptions{UsernsMode: "host"}); err == nil {
		t.Fatal("userns=host accepted")
	}
}

func TestProcessSpawnerStreamsInsideSandbox(t *testing.T) {
	d := NewFakeDriver()
	d.Respond = func(argv []string, o ExecOptions) ExecResult {
		_, _ = o.Stdout.Write([]byte(`{"type":"system","subtype":"init","session_id":"s"}` + "\n" + `{"type":"result","subtype":"success","result":"x","usage":{}}`))
		return ExecResult{}
	}
	m, _ := newMgr(d)
	ctx := context.Background()
	box, _ := m.Create(ctx, spec())
	_, _ = m.Attest(ctx, box.SandboxID)
	sp := &ProcessSpawner{M: m, SandboxID: func() string { return box.SandboxID }, ExtraEnv: func() map[string]string { return map[string]string{"MSN_HOOK_TOKEN": "tok"} }}
	ex := adapters.NewClaudeCode(sp, "", "", nil)
	h, _ := ex.Start(ctx, adapters.SessionSpec{SessionID: "s1", Model: "claude-sonnet-5-5"})
	ch, err := ex.RunTurn(ctx, h, adapters.TurnInput{Message: "go"})
	if err != nil {
		t.Fatal(err)
	}
	evs := adapters.Drain(ch)
	if evs[len(evs)-1].Type != adapters.EvTurnComplete || h.VendorSessionID != "s" {
		t.Fatalf("%+v", evs)
	}
	argv := d.Execs[0]
	if argv[0] != "env" || argv[1] != "MSN_HOOK_TOKEN=tok" || argv[2] != "claude" {
		t.Fatalf("argv %v", argv)
	}
	// destroyed sandbox ⇒ spawn refused
	_ = m.Destroy(ctx, box.SandboxID)
	if _, err := sp.Spawn(ctx, "claude", nil, adapters.SpawnOptions{}); !herr.Is(err, herr.SandboxNotAttested) {
		t.Fatalf("spawn after destroy: %v", err)
	}
}

func TestWorkspaceDiffParsing(t *testing.T) {
	d := NewFakeDriver()
	d.Respond = func(argv []string, o ExecOptions) ExecResult {
		_, _ = o.Stdout.Write([]byte("BASE abc123\ndiff --git a/src/a.ts b/src/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+export const a = 1; // TODO\n"))
		return ExecResult{}
	}
	m, _ := newMgr(d)
	ctx := context.Background()
	box, _ := m.Create(ctx, spec())
	_, _ = m.Attest(ctx, box.SandboxID)
	w := &Workspace{M: m, SandboxID: func() string { return box.SandboxID }}
	df, err := w.Diff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if df.BaseCommit != "abc123" || len(df.Files) != 1 || df.Files[0].Status != "added" || df.Files[0].AddedLines[0] != "export const a = 1; // TODO" {
		t.Fatalf("%+v", df)
	}
	if err := w.ResetData(ctx, "x"); err != ErrNotSupported {
		t.Fatal("data reset should be unsupported without commands")
	}
}
