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

func TestKubernetesDriverConfig(t *testing.T) {
	t.Setenv("MSN_HARNESS_SANDBOX_DRIVER", "k8s")
	t.Setenv("MSN_HARNESS_K8S_RUNTIME_CLASS", "kata-fc")
	t.Setenv("MSN_HARNESS_K8S_IMAGE_PULL_SECRETS", "regcred, other")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.SandboxDriver != "kubernetes" || c.K8s.Namespace != "msn-sandboxes" || c.K8s.RuntimeClass != "kata-fc" || c.K8s.EgressPolicy != "msn-sandbox-egress" ||
		len(c.K8s.ImagePullSecrets) != 2 || c.K8s.PodStartTimeout.Minutes() != 3 || c.BrowserQAConcurrency != 2 {
		t.Fatalf("%+v", c.K8s)
	}
	t.Setenv("MSN_HARNESS_K8S_EGRESS_POLICY", "off")
	if c, _ := Load(); c.K8s.EgressPolicy != "" {
		t.Fatal("egress policy check not disabled")
	}
	t.Setenv("MSN_HARNESS_K8S_RUNTIME_CLASS", "Kata FC")
	if _, err := Load(); err == nil {
		t.Fatal("invalid runtime class accepted")
	}
	t.Setenv("MSN_HARNESS_K8S_RUNTIME_CLASS", "kata")
	t.Setenv("MSN_HARNESS_K8S_WORKSPACE_PVC", "msn-ws")
	if _, err := Load(); err == nil {
		t.Fatal("workspace claim without workspace root accepted")
	}
	t.Setenv("MSN_HARNESS_K8S_WORKSPACE_PVC", "")
	t.Setenv("MSN_HARNESS_SANDBOX_DRIVER", "")
	t.Setenv("MSN_SANDBOX_DRIVER", "kubernetes")
	if c, err := Load(); err != nil || c.SandboxDriver != "kubernetes" {
		t.Fatal("MSN_SANDBOX_DRIVER alias", err)
	}
}
