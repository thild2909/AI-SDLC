// Package egressproxy is the per-sandbox egress + credential proxy (docs/03 §8.2, docs/04 §2.1): the only way out of
// a proxy-mode sandbox. Each sandbox is registered by the harness (sandbox.HTTPEgressRegistrar → admin API) with its
// bound egress rules and credential bindings, and authenticates with a per-sandbox proxy credential
// (`http://<sandbox_id>:<token>@proxy`). For every request the proxy:
//
//  1. identifies the sandbox (Proxy-Authorization; unknown/expired ⇒ 407/403) — deny by default;
//  2. resolves the destination itself and asks the Rust guard (CheckEgress: method + host + path DSL, metadata and
//     private-range deny, DNS pinning) whether this sandbox may send this request — guard unreachable ⇒ deny;
//  3. dials exactly a vetted address (no second resolution: anti DNS-rebinding);
//  4. swaps `msn_cred_*` placeholders for real secrets only in auth headers and only within the binding's
//     host/path/method scope (guard SubstituteCredentials); the secret never enters the sandbox, and responses are
//     scrubbed so an upstream echo cannot hand it back;
//  5. logs the decision (structured log + Prometheus) and keeps a per-sandbox summary returned on unregister.
//
// HTTPS is intercepted (TLS terminated with a leaf minted by the proxy CA that proxy-mode sandboxes trust) so method,
// path and credentials are enforced inside TLS too. Without a CA, CONNECT is refused unless opaque tunnels are enabled,
// in which case only rules that allow the whole host (`/**`) admit a tunnel (method/path cannot be seen).
package egressproxy

import (
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"regexp"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// maxRecentDenied bounds the per-sandbox denial log returned on unregister.
const maxRecentDenied = 20

var sandboxIDRe = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,128}$`)

// entry is one registered sandbox (the token is kept only as a hash).
type entry struct {
	reg       sandbox.EgressRegistration
	tokenHash [32]byte
	summary   sandbox.EgressSummary
}

// Registry holds the registered sandboxes.
type Registry struct {
	mu  sync.Mutex
	m   map[string]*entry
	now func() time.Time
}

// NewRegistry creates an empty registry.
func NewRegistry(now func() time.Time) *Registry {
	if now == nil {
		now = time.Now
	}
	return &Registry{m: map[string]*entry{}, now: now}
}

// Validate checks a registration.
func Validate(r sandbox.EgressRegistration, now time.Time) error {
	switch {
	case !sandboxIDRe.MatchString(r.SandboxID):
		return errors.New("invalid sandbox_id")
	case len(r.Token) < 24:
		return errors.New("token too short")
	case r.TenantID == "" || r.TaskID == "":
		return errors.New("tenant_id and task_id are required")
	case !r.ExpiresAt.After(now):
		return errors.New("registration already expired")
	case len(r.Rules) > 256:
		return errors.New("too many rules")
	}
	for _, c := range r.Credentials {
		if c.Placeholder == "" || c.SecretRef == "" || c.HostPattern == "" || c.ExpiresAtUnix <= 0 {
			return errors.New("credential binding needs placeholder, host_pattern, secret_ref and expiry")
		}
	}
	return nil
}

// Put registers (or replaces) a sandbox.
func (g *Registry) Put(r sandbox.EgressRegistration) error {
	if err := Validate(r, g.now()); err != nil {
		return err
	}
	e := &entry{reg: r, tokenHash: sha256.Sum256([]byte(r.Token))}
	e.reg.Token = ""
	g.mu.Lock()
	defer g.mu.Unlock()
	g.gcLocked()
	g.m[r.SandboxID] = e
	return nil
}

// Delete unregisters a sandbox and returns its decision summary.
func (g *Registry) Delete(id string) (sandbox.EgressSummary, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	e, ok := g.m[id]
	if !ok {
		return sandbox.EgressSummary{}, false
	}
	delete(g.m, id)
	return e.summary, true
}

// Authenticate returns the registration for a sandbox credential (constant-time token check; expired ⇒ false).
func (g *Registry) Authenticate(id, token string) (sandbox.EgressRegistration, bool) {
	h := sha256.Sum256([]byte(token))
	g.mu.Lock()
	defer g.mu.Unlock()
	e, ok := g.m[id]
	if !ok || subtle.ConstantTimeCompare(h[:], e.tokenHash[:]) != 1 || !g.now().Before(e.reg.ExpiresAt) {
		return sandbox.EgressRegistration{}, false
	}
	return e.reg, true
}

// Record adds a decision to the sandbox summary.
func (g *Registry) Record(id string, d sandbox.EgressDecision, substituted int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	e, ok := g.m[id]
	if !ok {
		return
	}
	e.summary.Substituted += substituted
	if d.Allowed {
		e.summary.Allowed++
		return
	}
	e.summary.Denied++
	e.summary.LastDenied = append(e.summary.LastDenied, d)
	if n := len(e.summary.LastDenied); n > maxRecentDenied {
		e.summary.LastDenied = append([]sandbox.EgressDecision(nil), e.summary.LastDenied[n-maxRecentDenied:]...)
	}
}

// Len is the number of live registrations.
func (g *Registry) Len() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.gcLocked()
	return len(g.m)
}

func (g *Registry) gcLocked() {
	now := g.now()
	for id, e := range g.m {
		if !now.Before(e.reg.ExpiresAt) {
			delete(g.m, id)
		}
	}
}
