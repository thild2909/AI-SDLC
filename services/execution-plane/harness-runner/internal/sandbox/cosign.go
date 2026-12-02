package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// Image signature verification (docs/04 §5.1 step 1): every sandbox image must carry a cosign signature by the
// configured key (or keyless identity) for the exact pinned digest. The verifier shells out to `cosign verify` and is
// fail-closed: any error, timeout, or a signature payload for another digest refuses the sandbox (Manager.Create
// maps the error to PLATFORM_BLOCKED). Successful verifications are cached per ref@digest for CacheTTL.

// CosignOptions configure the verifier. Exactly one of Key or (CertIdentity|CertIdentityRegexp + CertOIDCIssuer).
type CosignOptions struct {
	Bin                string        // MSN_HARNESS_COSIGN_BIN (cosign)
	Key                string        // MSN_HARNESS_COSIGN_KEY: public key file, or KMS URI (awskms://, gcpkms://, hashivault://, k8s://)
	CertIdentity       string        // MSN_HARNESS_COSIGN_IDENTITY (keyless)
	CertIdentityRegexp string        // MSN_HARNESS_COSIGN_IDENTITY_REGEXP (keyless)
	CertOIDCIssuer     string        // MSN_HARNESS_COSIGN_OIDC_ISSUER (keyless)
	Timeout            time.Duration // MSN_HARNESS_COSIGN_TIMEOUT (60s)
	CacheTTL           time.Duration // MSN_HARNESS_COSIGN_CACHE_TTL (1h)
	// Run executes cosign (tests inject a fake). Returns stdout, stderr and the error.
	Run func(ctx context.Context, bin string, args []string) (stdout, stderr []byte, err error)
	Now func() time.Time
}

// Configured reports whether a verification identity is set.
func (o CosignOptions) Configured() bool {
	return o.Key != "" || o.CertIdentity != "" || o.CertIdentityRegexp != "" || o.CertOIDCIssuer != ""
}

// CosignOptionsFromEnv reads the MSN_HARNESS_COSIGN_* variables. require (MSN_HARNESS_REQUIRE_SIGNED_IMAGES) is
// returned so the caller can refuse to start without a configuration.
func CosignOptionsFromEnv() (o CosignOptions, require bool, err error) {
	o = CosignOptions{Bin: os.Getenv("MSN_HARNESS_COSIGN_BIN"), Key: os.Getenv("MSN_HARNESS_COSIGN_KEY"),
		CertIdentity: os.Getenv("MSN_HARNESS_COSIGN_IDENTITY"), CertIdentityRegexp: os.Getenv("MSN_HARNESS_COSIGN_IDENTITY_REGEXP"),
		CertOIDCIssuer: os.Getenv("MSN_HARNESS_COSIGN_OIDC_ISSUER")}
	for k, dst := range map[string]*time.Duration{"MSN_HARNESS_COSIGN_TIMEOUT": &o.Timeout, "MSN_HARNESS_COSIGN_CACHE_TTL": &o.CacheTTL} {
		if v := os.Getenv(k); v != "" {
			d, perr := time.ParseDuration(v)
			if perr != nil {
				return o, false, fmt.Errorf("%s: %w", k, perr)
			}
			*dst = d
		}
	}
	switch strings.ToLower(os.Getenv("MSN_HARNESS_REQUIRE_SIGNED_IMAGES")) {
	case "1", "true", "yes", "on":
		require = true
	}
	return o, require, nil
}

// cosignArgs builds `cosign verify` arguments (pure; unit-tested).
func cosignArgs(o CosignOptions, img ImageRef) ([]string, error) {
	if !ImageDigestRe.MatchString(img.Digest) || img.Ref == "" || strings.ContainsAny(img.Ref, "@ \t\r\n\x00") || strings.HasPrefix(img.Ref, "-") {
		return nil, fmt.Errorf("image %q is not pinned by digest", img.Ref)
	}
	args := []string{"verify", "--output", "json"}
	switch {
	case o.Key != "" && (o.CertIdentity != "" || o.CertIdentityRegexp != ""):
		return nil, errors.New("cosign: configure either a key or a keyless identity, not both")
	case o.Key != "":
		args = append(args, "--key", o.Key)
	case (o.CertIdentity != "" || o.CertIdentityRegexp != "") && o.CertOIDCIssuer != "":
		if o.CertIdentity != "" {
			args = append(args, "--certificate-identity", o.CertIdentity)
		} else {
			args = append(args, "--certificate-identity-regexp", o.CertIdentityRegexp)
		}
		args = append(args, "--certificate-oidc-issuer", o.CertOIDCIssuer)
	default:
		return nil, errors.New("cosign: keyless verification needs an identity and an OIDC issuer")
	}
	return append(args, img.Pinned()), nil
}

// verifyCosignOutput checks that at least one verified signature payload names the pinned digest.
func verifyCosignOutput(stdout []byte, digest string) error {
	var sigs []struct {
		Critical struct {
			Image struct {
				Digest string `json:"docker-manifest-digest"`
			} `json:"image"`
		} `json:"critical"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(stdout), &sigs); err != nil {
		return fmt.Errorf("cosign: unparseable verification output: %w", err)
	}
	for _, s := range sigs {
		if s.Critical.Image.Digest == digest {
			return nil
		}
	}
	return fmt.Errorf("cosign: no verified signature for digest %s", digest)
}

// NewCosignVerifier returns a ManagerOptions.VerifyImage implementation.
func NewCosignVerifier(o CosignOptions) (func(ctx context.Context, img ImageRef) error, error) {
	if !o.Configured() {
		return nil, errors.New("cosign: no key or keyless identity configured")
	}
	if _, err := cosignArgs(o, ImageRef{Ref: "probe", Digest: "sha256:" + strings.Repeat("0", 64)}); err != nil {
		return nil, err
	}
	if o.Bin == "" {
		o.Bin = "cosign"
	}
	if o.Timeout == 0 {
		o.Timeout = 60 * time.Second
	}
	if o.CacheTTL == 0 {
		o.CacheTTL = time.Hour
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Run == nil {
		if _, err := exec.LookPath(o.Bin); err != nil {
			return nil, fmt.Errorf("cosign binary %q not found: %w", o.Bin, err)
		}
		o.Run = func(ctx context.Context, bin string, args []string) ([]byte, []byte, error) {
			var so, se bytes.Buffer
			c := exec.CommandContext(ctx, bin, args...)
			c.Stdout, c.Stderr = &so, &se
			err := c.Run()
			return so.Bytes(), se.Bytes(), err
		}
	}
	var mu sync.Mutex
	verified := map[string]time.Time{}
	return func(ctx context.Context, img ImageRef) error {
		args, err := cosignArgs(o, img)
		if err != nil {
			return err
		}
		key := img.Pinned()
		mu.Lock()
		until, ok := verified[key]
		mu.Unlock()
		if ok && o.Now().Before(until) {
			return nil
		}
		cctx, cancel := context.WithTimeout(ctx, o.Timeout)
		defer cancel()
		stdout, stderr, err := o.Run(cctx, o.Bin, args)
		if err != nil {
			if cctx.Err() != nil {
				return fmt.Errorf("cosign verify timed out after %s", o.Timeout)
			}
			msg := strings.TrimSpace(string(stderr))
			if len(msg) > 500 {
				msg = msg[:500] + "…"
			}
			return fmt.Errorf("cosign verify failed: %v: %s", err, msg)
		}
		if err := verifyCosignOutput(stdout, img.Digest); err != nil {
			return err
		}
		mu.Lock()
		verified[key] = o.Now().Add(o.CacheTTL)
		mu.Unlock()
		return nil
	}, nil
}
