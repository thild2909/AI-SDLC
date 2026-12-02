package sandbox

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"regexp"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// ImageDigestRe matches a pinned sha256 image digest.
var ImageDigestRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// Attestation binds a sandbox to image digest + profile hash + policy bundle hash + driver (docs/04 §5.1 step 3).
type Attestation struct {
	AttestationID    string    `json:"attestation_id"`
	SandboxID        string    `json:"sandbox_id"`
	TenantID         string    `json:"tenant_id"`
	TaskID           string    `json:"task_id"`
	ProfileID        ProfileID `json:"profile_id"`
	ImageDigest      string    `json:"image_digest"`
	ProfileHash      string    `json:"profile_hash"`
	PolicyBundleHash string    `json:"policy_bundle_hash"`
	Driver           string    `json:"driver"`
	Isolation        Isolation `json:"isolation"`
	Kernel           string    `json:"kernel,omitempty"`
	IssuedAt         time.Time `json:"issued_at"`
	ExpiresAt        time.Time `json:"expires_at"`
	Digest           string    `json:"digest"`
	Signature        string    `json:"signature,omitempty"`
}

// ComputeDigest = sha256(canonical JSON of the attested fields).
func ComputeDigest(a Attestation) string {
	var kernel any
	if a.Kernel != "" {
		kernel = a.Kernel
	}
	return canon.MustHash(map[string]any{
		"v": 1, "sandbox_id": a.SandboxID, "tenant_id": a.TenantID, "task_id": a.TaskID, "profile_id": string(a.ProfileID),
		"image_digest": a.ImageDigest, "profile_hash": a.ProfileHash, "policy_bundle_hash": a.PolicyBundleHash,
		"driver": a.Driver, "isolation": string(a.Isolation), "kernel": kernel, "expires_at_unix": a.ExpiresAt.Unix(),
	})
}

// Signer signs attestation digests (HMAC here; KMS-backed in production).
type Signer interface {
	KeyID() string
	Sign(digest string) string
	Verify(digest, sig string) bool
}

type hmacSigner struct {
	id  string
	key []byte
}

// HMACSigner creates an HMAC-SHA256 signer.
func HMACSigner(keyID string, key []byte) Signer { return &hmacSigner{keyID, key} }

func (h *hmacSigner) KeyID() string { return h.id }
func (h *hmacSigner) mac(d string) []byte {
	m := hmac.New(sha256.New, h.key)
	m.Write([]byte(d))
	return m.Sum(nil)
}
func (h *hmacSigner) Sign(d string) string { return h.id + ":" + hex.EncodeToString(h.mac(d)) }
func (h *hmacSigner) Verify(d, sig string) bool {
	kid, hx, ok := strings.Cut(sig, ":")
	if !ok || kid != h.id {
		return false
	}
	b, err := hex.DecodeString(hx)
	return err == nil && subtle.ConstantTimeCompare(b, h.mac(d)) == 1
}

// Expectations constrain an attestation.
type Expectations struct {
	TenantID         string
	TaskID           string
	PolicyBundleHash string
	ProfileHash      string
	// AllowedIsolation default: microvm + container. "none" must be allowed explicitly (dev only).
	AllowedIsolation []Isolation
	// MinIsolation: the profile's minimum isolation (empty ⇒ not checked; the AllowWeakerIsolation dev flag clears it).
	// isolation=none is gated by AllowedIsolation alone.
	MinIsolation Isolation
	Signer       Signer
	Now          time.Time
}

// MeetsIsolation reports whether got satisfies the minimum want (microvm > container > none).
func MeetsIsolation(got, want Isolation) bool {
	if want == "" {
		return true
	}
	g, ok := isoRank[got]
	return ok && g >= isoRank[want]
}

// VerifyAttestation returns the list of reasons it is not acceptable (empty = ok).
func VerifyAttestation(a *Attestation, x Expectations) []string {
	if a == nil {
		return []string{"attestation missing"}
	}
	var r []string
	if a.SandboxID == "" || a.Digest == "" || a.Driver == "" {
		r = append(r, "attestation malformed")
	}
	if !ImageDigestRe.MatchString(a.ImageDigest) {
		r = append(r, "image digest is not a pinned sha256 digest")
	}
	if ComputeDigest(*a) != a.Digest {
		r = append(r, "attestation digest mismatch (tampered fields)")
	}
	allowed := x.AllowedIsolation
	if len(allowed) == 0 {
		allowed = []Isolation{IsolationMicroVM, IsolationContainer}
	}
	ok := false
	for _, i := range allowed {
		if i == a.Isolation {
			ok = true
		}
	}
	if !ok {
		r = append(r, "isolation '"+string(a.Isolation)+"' not allowed")
	}
	if a.Isolation != IsolationNone && !MeetsIsolation(a.Isolation, x.MinIsolation) {
		r = append(r, "isolation '"+string(a.Isolation)+"' is weaker than the profile minimum '"+string(x.MinIsolation)+"'")
	}
	if x.TenantID != "" && a.TenantID != x.TenantID {
		r = append(r, "attestation bound to another tenant")
	}
	if x.TaskID != "" && a.TaskID != x.TaskID {
		r = append(r, "attestation bound to another task")
	}
	if x.PolicyBundleHash != "" && a.PolicyBundleHash != x.PolicyBundleHash {
		r = append(r, "policy bundle hash mismatch")
	}
	if x.ProfileHash != "" && a.ProfileHash != x.ProfileHash {
		r = append(r, "profile hash mismatch")
	}
	now := x.Now
	if now.IsZero() {
		now = time.Now()
	}
	if !a.ExpiresAt.After(now) {
		r = append(r, "attestation expired (sandbox TTL elapsed)")
	}
	if x.Signer != nil {
		if a.Signature == "" {
			r = append(r, "attestation unsigned")
		} else if !x.Signer.Verify(a.Digest, a.Signature) {
			r = append(r, "attestation signature invalid")
		}
	}
	return r
}

// Ensure is the guard used before ANY execution: SANDBOX_NOT_ATTESTED unless the attestation verifies.
func Ensure(a *Attestation, x Expectations) error {
	if a == nil {
		return herr.New(herr.SandboxNotAttested, "no sandbox attestation: execution refused").WithHint("request an attested sandbox from the Sandbox Manager")
	}
	if r := VerifyAttestation(a, x); len(r) > 0 {
		return herr.New(herr.SandboxNotAttested, "sandbox attestation rejected: %s", strings.Join(r, "; "))
	}
	return nil
}
