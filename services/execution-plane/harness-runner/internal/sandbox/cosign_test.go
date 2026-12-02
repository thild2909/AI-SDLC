package sandbox

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

func cosignPayload(digest string) []byte {
	return []byte(fmt.Sprintf(`[{"critical":{"identity":{"docker-reference":"r"},"image":{"docker-manifest-digest":%q},"type":"cosign container image signature"},"optional":null}]`, digest))
}

func TestCosignArgs(t *testing.T) {
	a, err := cosignArgs(CosignOptions{Key: "/etc/msn/cosign.pub"}, testImage)
	if err != nil || strings.Join(a, " ") != "verify --output json --key /etc/msn/cosign.pub "+testImage.Pinned() {
		t.Fatal(a, err)
	}
	a, err = cosignArgs(CosignOptions{CertIdentityRegexp: "^https://github.com/msn/.*", CertOIDCIssuer: "https://token.actions.githubusercontent.com"}, testImage)
	if err != nil || !strings.Contains(strings.Join(a, " "), "--certificate-identity-regexp ^https://github.com/msn/.* --certificate-oidc-issuer") {
		t.Fatal(a, err)
	}
	for _, o := range []CosignOptions{{CertIdentity: "x"}, {Key: "k", CertIdentity: "x", CertOIDCIssuer: "i"}, {}} {
		if _, err := cosignArgs(o, testImage); err == nil {
			t.Errorf("%+v accepted", o)
		}
	}
	if _, err := cosignArgs(CosignOptions{Key: "k"}, ImageRef{Ref: "--key=evil", Digest: testImage.Digest}); err == nil {
		t.Fatal("flag-like ref accepted")
	}
}

func TestCosignVerifierFailsClosed(t *testing.T) {
	calls := 0
	var out []byte
	var runErr error
	v, err := NewCosignVerifier(CosignOptions{Key: "k.pub", Run: func(_ context.Context, bin string, args []string) ([]byte, []byte, error) {
		calls++
		if bin != "cosign" || args[len(args)-1] != testImage.Pinned() {
			t.Fatalf("bad invocation %s %v", bin, args)
		}
		return out, []byte("no matching signatures"), runErr
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	runErr = errors.New("exit status 1")
	if err := v(ctx, testImage); err == nil || !strings.Contains(err.Error(), "no matching signatures") {
		t.Fatal("unsigned image accepted", err)
	}
	runErr, out = nil, cosignPayload("sha256:"+strings.Repeat("b", 64))
	if err := v(ctx, testImage); err == nil {
		t.Fatal("signature for another digest accepted")
	}
	out = []byte("garbage")
	if err := v(ctx, testImage); err == nil {
		t.Fatal("garbage output accepted")
	}
	out = cosignPayload(testImage.Digest)
	if err := v(ctx, testImage); err != nil {
		t.Fatal(err)
	}
	n := calls
	if err := v(ctx, testImage); err != nil || calls != n {
		t.Fatal("verified digest not cached")
	}
	if _, err := NewCosignVerifier(CosignOptions{}); err == nil {
		t.Fatal("unconfigured verifier created")
	}
}

func TestManagerRefusesUnsignedImage(t *testing.T) {
	v, _ := NewCosignVerifier(CosignOptions{Key: "k.pub", Run: func(context.Context, string, []string) ([]byte, []byte, error) {
		return nil, []byte("invalid signature"), errors.New("exit status 1")
	}})
	d := NewFakeDriver()
	m, _ := newMgr(d, func(o *ManagerOptions) { o.VerifyImage = v })
	if _, err := m.Create(context.Background(), spec()); !herr.Is(err, herr.PlatformBlocked) || len(d.Created) != 0 {
		t.Fatalf("unsigned image: %v", err)
	}
}
