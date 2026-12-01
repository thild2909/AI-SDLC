package config

import (
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

func TestLoadDefaultsAndValidation(t *testing.T) {
	t.Setenv("MSN_HARNESS_IMAGE_DEV_BUILD", "registry.msn.internal/dev-build@sha256:"+strings.Repeat("a", 64))
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.GRPCPort != 50061 || c.MetricsPort != 9464 || c.Images[sandbox.DevBuild].Ref != "registry.msn.internal/dev-build" || c.AllowUnisolated {
		t.Fatalf("%+v", c)
	}
	t.Setenv("MSN_HARNESS_IMAGE_DEV_BUILD", "alpine:latest")
	if _, err := Load(); err == nil {
		t.Fatal("unpinned image accepted")
	}
	t.Setenv("MSN_HARNESS_IMAGE_DEV_BUILD", "")
	t.Setenv("MSN_HARNESS_SANDBOX_DRIVER", "local")
	if _, err := Load(); err == nil {
		t.Fatal("local driver without the explicit unisolated dev flag accepted")
	}
	t.Setenv("MSN_HARNESS_ALLOW_UNISOLATED", "true")
	if _, err := Load(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MSN_HARNESS_SANDBOX_DRIVER", "fake")
	if _, err := Load(); err == nil {
		t.Fatal("fake driver without mock flag accepted")
	}
}
