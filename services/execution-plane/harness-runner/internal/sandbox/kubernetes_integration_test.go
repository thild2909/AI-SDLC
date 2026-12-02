//go:build integration

package sandbox

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

// TestKubernetesDriverRealCluster runs against a real cluster:
//
//	MSN_TEST_KUBECONFIG=~/.kube/config            (required; the test is skipped otherwise)
//	MSN_TEST_K8S_IMAGE=registry/img@sha256:<hex>  (required: any image with /bin/sh, e.g. alpine pinned by digest)
//	MSN_TEST_K8S_NAMESPACE=msn-sandboxes          (must exist)
//	MSN_TEST_K8S_RUNTIME_CLASS=kata               ("" ⇒ cluster default runtime: container isolation)
//	MSN_TEST_K8S_EGRESS_POLICY=msn-sandbox-egress ("" ⇒ not checked)
func TestKubernetesDriverRealCluster(t *testing.T) {
	kc := os.Getenv("MSN_TEST_KUBECONFIG")
	imgS := os.Getenv("MSN_TEST_K8S_IMAGE")
	if kc == "" || imgS == "" {
		t.Skip("MSN_TEST_KUBECONFIG and MSN_TEST_K8S_IMAGE not set")
	}
	ref, dg, ok := strings.Cut(imgS, "@")
	if !ok || !ImageDigestRe.MatchString(dg) {
		t.Fatalf("MSN_TEST_K8S_IMAGE must be ref@sha256:<digest>")
	}
	ns := os.Getenv("MSN_TEST_K8S_NAMESPACE")
	if ns == "" {
		ns = "msn-sandboxes"
	}
	rc := os.Getenv("MSN_TEST_K8S_RUNTIME_CLASS")
	d, err := NewKubernetesDriverFromConfig(KubernetesOptions{Namespace: ns, RuntimeClass: rc, EgressPolicy: os.Getenv("MSN_TEST_K8S_EGRESS_POLICY"),
		KillableExec: true, PodStartTimeout: 5 * time.Minute}, kc)
	if err != nil {
		t.Fatal(err)
	}
	// readonly-analysis accepts container isolation, so the test also runs on clusters without kata
	m := NewManager(ManagerOptions{Driver: d, Signer: HMACSigner("it", []byte("k"))})
	ctx := context.Background()
	box, err := m.Create(ctx, Spec{TenantID: "t_it", TaskID: "t_k8s", ProfileID: ReadonlyAnalysis, Image: ImageRef{Ref: ref, Digest: dg},
		PolicyBundleHash: "pb-it", EgressVars: map[string]string{"org": "it"}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = m.Destroy(context.Background(), box.SandboxID) }()
	att, err := m.Attest(ctx, box.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("attested isolation=%s kernel=%s", att.Isolation, att.Kernel)
	if rc != "" && strings.Contains(rc, "kata") && att.Isolation != IsolationMicroVM {
		t.Fatalf("kata runtime class attested as %s", att.Isolation)
	}
	run := func(argv ...string) ExecResult {
		r, err := m.Exec(ctx, box.SandboxID, argv, ExecOptions{Timeout: time.Minute})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	if r := run("id", "-u"); strings.TrimSpace(r.Stdout) != "10001" {
		t.Fatalf("uid %q", r.Stdout)
	}
	if r := run("sh", "-c", "touch /etc/msn-probe"); r.ExitCode == 0 {
		t.Fatal("root filesystem is writable")
	}
	if r := run("sh", "-c", "test -e /var/run/secrets/kubernetes.io/serviceaccount/token"); r.ExitCode == 0 {
		t.Fatal("service account token is mounted")
	}
	if r := run("sh", "-c", "touch /tmp/ok && touch /workspace/ok"); r.ExitCode != 0 {
		t.Fatalf("tmp/workspace not writable: %s", r.Stderr)
	}
	// exec timeout kills the process inside the pod
	r, err := m.Exec(ctx, box.SandboxID, []string{"sleep", "120"}, ExecOptions{Timeout: 2 * time.Second})
	if err != nil || !r.TimedOut {
		t.Fatalf("timeout: %+v %v", r, err)
	}
	if err := m.Destroy(ctx, box.SandboxID); err != nil {
		t.Fatal(err)
	}
}
