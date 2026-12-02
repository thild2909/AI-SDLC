package main

import (
	"io"
	"log/slog"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

func TestWireSandboxSecurity(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	for _, k := range []string{"MSN_HARNESS_COSIGN_KEY", "MSN_HARNESS_COSIGN_IDENTITY", "MSN_HARNESS_COSIGN_IDENTITY_REGEXP", "MSN_HARNESS_COSIGN_OIDC_ISSUER", "MSN_HARNESS_REQUIRE_SIGNED_IMAGES"} {
		t.Setenv(k, "")
	}
	// nothing configured: warnings only, no verifier, no registrar
	var mo sandbox.ManagerOptions
	if err := wireSandboxSecurity(&mo, sandbox.EgressEnv{}, "http://proxy:3128", log); err != nil || mo.VerifyImage != nil || mo.Egress != nil {
		t.Fatal(err, mo.VerifyImage != nil, mo.Egress)
	}
	// required but unconfigured ⇒ startup error (fail closed)
	if err := wireSandboxSecurity(&mo, sandbox.EgressEnv{Require: true}, "http://proxy:3128", log); err == nil {
		t.Fatal("egress enforcement required but not configured")
	}
	t.Setenv("MSN_HARNESS_REQUIRE_SIGNED_IMAGES", "true")
	if err := wireSandboxSecurity(&mo, sandbox.EgressEnv{}, "", log); err == nil {
		t.Fatal("signed images required but no cosign identity")
	}
	t.Setenv("MSN_HARNESS_REQUIRE_SIGNED_IMAGES", "")
	// egress admin configured ⇒ registrar
	mo = sandbox.ManagerOptions{}
	if err := wireSandboxSecurity(&mo, sandbox.EgressEnv{AdminURL: "http://proxy:3129", AdminToken: "t"}, "http://proxy:3128", log); err != nil {
		t.Fatal(err)
	}
	if r, ok := mo.Egress.(*sandbox.HTTPEgressRegistrar); !ok || r.BaseURL != "http://proxy:3129" || r.Token != "t" {
		t.Fatalf("%#v", mo.Egress)
	}
	// keyless without issuer is a configuration error, not a silent downgrade
	t.Setenv("MSN_HARNESS_COSIGN_IDENTITY", "https://github.com/msn/release")
	if err := wireSandboxSecurity(&mo, sandbox.EgressEnv{}, "", log); err == nil {
		t.Fatal("keyless identity without issuer accepted")
	}
}
