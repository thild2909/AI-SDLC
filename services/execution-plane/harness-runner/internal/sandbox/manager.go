package sandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// ManagerOptions configure the Sandbox Manager.
type ManagerOptions struct {
	Driver Driver
	Now    func() time.Time
	IDs    func() string
	Signer Signer
	// VerifyImage verifies the image signature (cosign in production). nil ⇒ digest pinning only.
	VerifyImage func(ctx context.Context, img ImageRef) error
	// VerifyApprovalToken validates the deploy approval token (deploy-runner).
	VerifyApprovalToken func(ctx context.Context, token string, spec Spec) error
	// AllowUnisolated is the explicit dev flag. Without it an isolation=none driver is refused outright,
	// and even with it the verification of 'none' attestations must be allowed separately by the harness.
	AllowUnisolated bool
	// AllowWeakerIsolation accepts drivers weaker than profile.MinIsolation (e.g. runc for dev-build locally).
	AllowWeakerIsolation bool
	// Egress registers proxy-mode sandboxes with the per-sandbox egress proxy (egress.go). nil ⇒ the proxy URL is
	// passed through unchanged (static allowlist proxy, dev fallback) and credential grants are refused.
	Egress EgressRegistrar
}

// Manager implements create → attest → exec → destroy.
type Manager struct {
	o     ManagerOptions
	mu    sync.Mutex
	boxes map[string]*Sandbox
}

// NewManager creates a manager.
func NewManager(o ManagerOptions) *Manager {
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.IDs == nil {
		o.IDs = func() string { b := make([]byte, 8); _, _ = rand.Read(b); return hex.EncodeToString(b) }
	}
	return &Manager{o: o, boxes: map[string]*Sandbox{}}
}

// Driver returns the configured driver.
func (m *Manager) Driver() Driver { return m.o.Driver }

// AllowedIsolation is what the manager accepts on exec.
func (m *Manager) AllowedIsolation() []Isolation {
	if m.o.AllowUnisolated {
		return []Isolation{IsolationMicroVM, IsolationContainer, IsolationNone}
	}
	return []Isolation{IsolationMicroVM, IsolationContainer}
}

// Signer returns the attestation signer (may be nil).
func (m *Manager) Signer() Signer { return m.o.Signer }

// Get returns a copy of a sandbox.
func (m *Manager) Get(id string) (*Sandbox, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.boxes[id]
	if !ok {
		return nil, false
	}
	c := *b
	return &c, true
}

// Create provisions a sandbox (not yet attested).
func (m *Manager) Create(ctx context.Context, spec Spec) (*Sandbox, error) {
	d := m.o.Driver
	if d == nil {
		return nil, herr.New(herr.SandboxNotAttested, "no sandbox driver configured")
	}
	prof, err := GetProfile(spec.ProfileID)
	if err != nil {
		return nil, herr.Wrap(herr.BadInput, err, "sandbox profile")
	}
	if d.Isolation() == IsolationNone && !m.o.AllowUnisolated {
		return nil, herr.New(herr.SandboxNotAttested, "driver %s provides no isolation; refused (set the explicit dev flag to allow)", d.Name())
	}
	if d.Isolation() != IsolationNone && isoRank[d.Isolation()] < isoRank[prof.MinIsolation] && !m.o.AllowWeakerIsolation {
		return nil, herr.New(herr.PlatformBlocked, "profile %s requires %s isolation; driver %s provides %s", prof.ID, prof.MinIsolation, d.Name(), d.Isolation())
	}
	if !ImageDigestRe.MatchString(spec.Image.Digest) {
		return nil, herr.New(herr.BadInput, "image must be pinned by sha256 digest")
	}
	if m.o.VerifyImage != nil {
		if err := m.o.VerifyImage(ctx, spec.Image); err != nil {
			return nil, herr.Wrap(herr.PlatformBlocked, err, "image signature verification failed for %s", spec.Image.Ref)
		}
	}
	if prof.RequiresApprovalToken {
		if spec.ApprovalToken == "" {
			return nil, herr.New(herr.ApprovalRequired, "profile %s requires an approval token", prof.ID)
		}
		if m.o.VerifyApprovalToken == nil {
			return nil, herr.New(herr.ApprovalRequired, "approval token cannot be verified (no verifier configured)")
		}
		if err := m.o.VerifyApprovalToken(ctx, spec.ApprovalToken, spec); err != nil {
			return nil, herr.Wrap(herr.ApprovalRequired, err, "approval token invalid")
		}
	}
	if spec.PolicyBundleHash == "" {
		return nil, herr.New(herr.BadInput, "policy bundle hash is required")
	}
	rules, err := BindEgressRules(prof.Egress, spec.EgressVars)
	if err != nil {
		return nil, herr.Wrap(herr.BadInput, err, "egress rules")
	}
	id := "sbx_" + m.o.IDs()
	env := FilterEnv(spec.Env, prof.EnvAllowlist)
	now := m.o.Now()
	proxyURL, credEnv, enforced, err := m.registerEgress(ctx, id, spec, prof, rules, now)
	if err != nil {
		return nil, err
	}
	ref, err := d.Create(ctx, DriverCreateRequest{SandboxID: id, TenantID: spec.TenantID, TaskID: spec.TaskID, Profile: prof, Image: spec.Image,
		Env: env, HarnessEnv: credEnv, WorkspacePath: spec.WorkspacePath, ProxyURL: proxyURL})
	if err != nil {
		if enforced {
			uctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			_, _ = m.o.Egress.Unregister(uctx, id)
			cancel()
		}
		if herr.CodeOf(err) == herr.Internal {
			return nil, herr.Wrap(herr.UpstreamBroken, err, "sandbox driver %s create failed", d.Name())
		}
		return nil, err
	}
	box := &Sandbox{SandboxID: id, TenantID: spec.TenantID, TaskID: spec.TaskID, Profile: prof, ProfileHash: ProfileHash(prof),
		Image: spec.Image, PolicyBundleHash: spec.PolicyBundleHash, Driver: d.Name(), DriverRef: ref, Isolation: d.Isolation(),
		EgressRules: rules, EgressEnforced: enforced, Credentials: credEnv, Status: StatusCreated, CreatedAt: now, ExpiresAt: now.Add(prof.TTL)}
	m.mu.Lock()
	m.boxes[id] = box
	m.mu.Unlock()
	return box, nil
}

// Attest issues the attestation of a created sandbox.
func (m *Manager) Attest(ctx context.Context, id string) (*Attestation, error) {
	m.mu.Lock()
	box, ok := m.boxes[id]
	m.mu.Unlock()
	if !ok {
		return nil, herr.New(herr.NotFound, "sandbox %s not found", id)
	}
	if box.Status == StatusDestroyed {
		return nil, herr.New(herr.SandboxNotAttested, "sandbox destroyed")
	}
	iso, kernel := box.Isolation, ""
	// Drivers that can observe the runtime actually backing this sandbox (Kubernetes: the pod's RuntimeClass handler
	// and node) attest what they observed, not what was configured. An observation failure is never attested.
	if ob, ok := m.o.Driver.(RuntimeObserver); ok {
		obs, err := ob.ObserveRuntime(ctx, box.DriverRef)
		if err != nil {
			return nil, herr.Wrap(herr.SandboxNotAttested, err, "sandbox runtime could not be verified")
		}
		iso, kernel = obs.Isolation, obs.Kernel
	} else {
		kernel = m.o.Driver.Kernel(ctx)
	}
	if iso == IsolationNone && !m.o.AllowUnisolated {
		return nil, herr.New(herr.SandboxNotAttested, "sandbox %s runs without isolation; refused", id)
	}
	if iso != IsolationNone && !MeetsIsolation(iso, box.Profile.MinIsolation) && !m.o.AllowWeakerIsolation {
		return nil, herr.New(herr.SandboxNotAttested, "profile %s requires %s isolation; sandbox runtime provides %s", box.Profile.ID, box.Profile.MinIsolation, iso)
	}
	a := Attestation{AttestationID: "att_" + m.o.IDs(), SandboxID: id, TenantID: box.TenantID, TaskID: box.TaskID, ProfileID: box.Profile.ID,
		ImageDigest: box.Image.Digest, ProfileHash: box.ProfileHash, PolicyBundleHash: box.PolicyBundleHash, Driver: box.Driver,
		Isolation: iso, Kernel: kernel, IssuedAt: m.o.Now().UTC(), ExpiresAt: box.ExpiresAt.UTC()}
	a.Digest = ComputeDigest(a)
	if m.o.Signer != nil {
		a.Signature = m.o.Signer.Sign(a.Digest)
	}
	m.mu.Lock()
	box.Isolation = iso
	box.Attestation = &a
	box.Status = StatusAttested
	m.mu.Unlock()
	c := a
	return &c, nil
}

// Verify re-checks a sandbox's attestation (used before every turn and every exec).
func (m *Manager) Verify(id string) error {
	m.mu.Lock()
	box, ok := m.boxes[id]
	var att *Attestation
	var x Expectations
	if ok {
		att = box.Attestation
		x = Expectations{TenantID: box.TenantID, TaskID: box.TaskID, PolicyBundleHash: box.PolicyBundleHash, ProfileHash: box.ProfileHash,
			AllowedIsolation: m.AllowedIsolation(), Signer: m.o.Signer, Now: m.o.Now()}
		if !m.o.AllowWeakerIsolation {
			x.MinIsolation = box.Profile.MinIsolation
		}
	}
	destroyed := ok && box.Status == StatusDestroyed
	m.mu.Unlock()
	if !ok {
		return herr.New(herr.SandboxNotAttested, "sandbox %s not found", id)
	}
	if destroyed {
		return herr.New(herr.SandboxNotAttested, "sandbox destroyed")
	}
	return Ensure(att, x)
}

// Exec runs argv in an attested sandbox. Env is filtered through the profile allowlist.
func (m *Manager) Exec(ctx context.Context, id string, argv []string, o ExecOptions) (ExecResult, error) {
	if err := m.Verify(id); err != nil {
		return ExecResult{}, err
	}
	if len(argv) == 0 {
		return ExecResult{}, herr.New(herr.BadInput, "empty command")
	}
	box, _ := m.Get(id)
	if o.Env != nil {
		o.Env = FilterEnv(o.Env, box.Profile.EnvAllowlist)
	}
	var so, se bytes.Buffer
	buffered := o.Stdout == nil
	if o.Stdout == nil {
		o.Stdout = &so
	}
	if o.Stderr == nil {
		o.Stderr = &se
	}
	r, err := m.o.Driver.Exec(ctx, box.DriverRef, argv, o)
	if buffered {
		r.Stdout = so.String()
	}
	if se.Len() > 0 {
		r.Stderr = se.String()
	}
	return r, err
}

// ExecRaw runs argv with extra env that bypasses the profile allowlist (harness-owned variables such as the
// hook endpoint/token and model relay). Values are validated; the attestation is still enforced.
func (m *Manager) ExecRaw(ctx context.Context, id string, argv []string, o ExecOptions) (ExecResult, error) {
	if err := m.Verify(id); err != nil {
		return ExecResult{}, err
	}
	box, _ := m.Get(id)
	return m.o.Driver.Exec(ctx, box.DriverRef, argv, o)
}

// Destroy removes a sandbox (idempotent).
func (m *Manager) Destroy(ctx context.Context, id string) error {
	m.mu.Lock()
	box, ok := m.boxes[id]
	m.mu.Unlock()
	if !ok {
		return herr.New(herr.NotFound, "sandbox %s not found", id)
	}
	if box.Status == StatusDestroyed {
		return nil
	}
	if err := m.o.Driver.Destroy(ctx, box.DriverRef); err != nil {
		return err
	}
	var summary *EgressSummary
	if box.EgressEnforced && m.o.Egress != nil {
		// best effort: the proxy also drops registrations at their expiry
		summary, _ = m.o.Egress.Unregister(ctx, id)
	}
	m.mu.Lock()
	box.Status = StatusDestroyed
	box.Attestation = nil
	box.EgressSummary = summary
	m.mu.Unlock()
	return nil
}

// registerEgress registers a proxy-mode sandbox with the egress proxy and returns the per-sandbox proxy URL and the
// credential placeholder env. Fail closed: a sandbox whose egress cannot be registered is not created.
func (m *Manager) registerEgress(ctx context.Context, id string, spec Spec, prof Profile, rules []string, now time.Time) (string, map[string]string, bool, error) {
	if m.o.Egress == nil || prof.NetworkMode != "proxy" || spec.ProxyURL == "" {
		if len(spec.Credentials) > 0 {
			return "", nil, false, herr.New(herr.PlatformBlocked, "credential grants need the per-sandbox egress proxy (not configured for this sandbox)")
		}
		return spec.ProxyURL, nil, false, nil
	}
	bindings, credEnv, err := bindCredentials(spec.Credentials, now.Add(prof.TTL), now)
	if err != nil {
		return "", nil, false, herr.Wrap(herr.BadInput, err, "credential grants")
	}
	token := NewProxyToken()
	proxyURL, err := ProxyURLWithCredential(spec.ProxyURL, id, token)
	if err != nil {
		return "", nil, false, herr.Wrap(herr.BadInput, err, "egress proxy")
	}
	reg := EgressRegistration{SandboxID: id, Token: token, TenantID: spec.TenantID, TaskID: spec.TaskID, ProfileID: prof.ID, Rules: rules,
		Credentials: bindings, ExpiresAt: now.Add(prof.TTL).UTC()}
	if err := m.o.Egress.Register(ctx, reg); err != nil {
		return "", nil, false, herr.Wrap(herr.SandboxNotAttested, err, "egress proxy registration failed: refusing a sandbox with unenforced egress")
	}
	return proxyURL, credEnv, true, nil
}

// SetExpiry shortens a sandbox TTL and re-issues its attestation (TTL enforcement / tests).
func (m *Manager) SetExpiry(id string, t time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if b, ok := m.boxes[id]; ok {
		b.ExpiresAt = t
		if b.Attestation != nil {
			b.Attestation.ExpiresAt = t.UTC()
			b.Attestation.Digest = ComputeDigest(*b.Attestation)
			if m.o.Signer != nil {
				b.Attestation.Signature = m.o.Signer.Sign(b.Attestation.Digest)
			}
		}
	}
}

// CanProvision is the dry-run of Create's refusal rules (driver isolation vs profile, pinned image, approval token):
// nil when an attested sandbox of profile could be created with img. Used by operator preflights (resume requests,
// runner health) so a request that can never execute is refused up front; Create + Attest still re-check everything.
func (m *Manager) CanProvision(id ProfileID, img ImageRef, hasApprovalToken bool) error {
	d := m.o.Driver
	if d == nil {
		return herr.New(herr.SandboxNotAttested, "no sandbox driver configured")
	}
	prof, err := GetProfile(id)
	if err != nil {
		return herr.Wrap(herr.BadInput, err, "sandbox profile")
	}
	if d.Isolation() == IsolationNone && !m.o.AllowUnisolated {
		return herr.New(herr.SandboxNotAttested, "driver %s provides no isolation", d.Name())
	}
	if d.Isolation() != IsolationNone && isoRank[d.Isolation()] < isoRank[prof.MinIsolation] && !m.o.AllowWeakerIsolation {
		return herr.New(herr.SandboxNotAttested, "profile %s requires %s isolation; driver %s provides %s", prof.ID, prof.MinIsolation, d.Name(), d.Isolation())
	}
	if !ImageDigestRe.MatchString(img.Digest) {
		return herr.New(herr.SandboxNotAttested, "no image pinned by sha256 digest for profile %s", prof.ID)
	}
	if prof.RequiresApprovalToken && (!hasApprovalToken || m.o.VerifyApprovalToken == nil) {
		return herr.New(herr.ApprovalRequired, "profile %s requires a verified approval token", prof.ID)
	}
	return nil
}

// WeakerIsolationAllowed reports the AllowWeakerIsolation dev flag (runner health).
func (m *Manager) WeakerIsolationAllowed() bool { return m.o.AllowWeakerIsolation }
