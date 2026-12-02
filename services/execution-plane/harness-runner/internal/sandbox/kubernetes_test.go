package sandbox

import (
	"context"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	corev1 "k8s.io/api/core/v1"
	nodev1 "k8s.io/api/node/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

const k8sNS = "msn-sandboxes"

type fakeExec struct {
	mu    sync.Mutex
	calls [][]string
	fn    func(ctx context.Context, argv []string, stdin io.Reader, stdout, stderr io.Writer) (int, error)
}

func (f *fakeExec) Exec(ctx context.Context, ns, pod, container string, argv []string, stdin io.Reader, stdout, stderr io.Writer) (int, error) {
	f.mu.Lock()
	f.calls = append(f.calls, append([]string(nil), argv...))
	fn := f.fn
	f.mu.Unlock()
	if fn == nil {
		return 0, nil
	}
	return fn(ctx, argv, stdin, stdout, stderr)
}

// k8sCluster: a fake cluster with a RuntimeClass, the egress NetworkPolicy and a node. Created pods are "scheduled"
// and Running immediately (running image digest = requested digest) unless mutate says otherwise.
func k8sCluster(t *testing.T, handler string, mutate func(*corev1.Pod)) *fake.Clientset {
	t.Helper()
	cs := fake.NewSimpleClientset(
		&nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: "kata"}, Handler: handler},
		baseEgressPolicy(),
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}, Status: corev1.NodeStatus{NodeInfo: corev1.NodeSystemInfo{KernelVersion: "6.6.0-kata", ContainerRuntimeVersion: "containerd://2.1.0"}}},
	)
	cs.PrependReactor("create", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		p := a.(k8stesting.CreateAction).GetObject().(*corev1.Pod)
		p.Spec.NodeName = "node-1"
		p.Status.Phase = corev1.PodRunning
		p.Status.ContainerStatuses = []corev1.ContainerStatus{{Name: "sandbox", ImageID: "registry.msn.internal/dev-build@" + p.Annotations[AnnotationImage]}}
		if mutate != nil {
			mutate(p)
		}
		return false, nil, nil
	})
	return cs
}

func k8sDriver(t *testing.T, cs *fake.Clientset, ex PodExecutor, mut ...func(*KubernetesOptions)) *KubernetesDriver {
	t.Helper()
	o := KubernetesOptions{Namespace: k8sNS, RuntimeClass: "kata", EgressPolicy: "msn-sandbox-egress", PollInterval: time.Millisecond, PodStartTimeout: 200 * time.Millisecond, KillableExec: true}
	for _, f := range mut {
		f(&o)
	}
	d, err := NewKubernetesDriver(cs, ex, o)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestBuildPodHardening(t *testing.T) {
	prof := Profiles[DevBuild]
	req := DriverCreateRequest{SandboxID: "sbx_a1", TenantID: "t_acme", TaskID: "t_101", Profile: prof, Image: testImage,
		Env: map[string]string{"LANG": "C", "AWS_SECRET_ACCESS_KEY": "x"}, ProxyURL: "http://egress-proxy.msn-system:3128"}
	p, err := BuildPod(req, KubernetesOptions{RuntimeClass: "kata-fc"}, "msn-sbx-a1")
	if err != nil {
		t.Fatal(err)
	}
	s := p.Spec
	if s.RuntimeClassName == nil || *s.RuntimeClassName != "kata-fc" {
		t.Fatal("runtime class not set")
	}
	if s.AutomountServiceAccountToken == nil || *s.AutomountServiceAccountToken || s.EnableServiceLinks == nil || *s.EnableServiceLinks {
		t.Fatal("service account token / service links must be off")
	}
	if s.SecurityContext.RunAsNonRoot == nil || !*s.SecurityContext.RunAsNonRoot || *s.SecurityContext.RunAsUser != 10001 ||
		s.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Fatal("pod security context")
	}
	c := s.Containers[0]
	if c.Image != testImage.Pinned() || !strings.Contains(c.Image, "@sha256:") {
		t.Fatal("image must be pinned by digest", c.Image)
	}
	sc := c.SecurityContext
	if !*sc.ReadOnlyRootFilesystem || *sc.AllowPrivilegeEscalation || *sc.Privileged || sc.Capabilities.Drop[0] != "ALL" || sc.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Fatal("container security context")
	}
	if c.Resources.Limits.Cpu().MilliValue() != 4000 || c.Resources.Limits.Memory().Value() != 8192<<20 || c.Resources.Requests.Memory().Value() != 8192<<20 {
		t.Fatal("resources", c.Resources)
	}
	if *s.ActiveDeadlineSeconds != int64(prof.TTL/time.Second) {
		t.Fatal("ttl")
	}
	if p.Labels[LabelEgress] != "proxy" || p.Labels[LabelManagedBy] != ManagedByValue || p.Annotations[AnnotationTenant] != "t_acme" {
		t.Fatal("labels", p.Labels)
	}
	env := map[string]string{}
	for _, e := range c.Env {
		env[e.Name] = e.Value
	}
	if _, leaked := env["AWS_SECRET_ACCESS_KEY"]; leaked || env["HTTPS_PROXY"] == "" || env["HOME"] != "/home/agent" {
		t.Fatal("env", env)
	}
	for _, v := range s.Volumes {
		if v.HostPath != nil {
			t.Fatal("hostPath volume")
		}
	}

	// no proxy ⇒ egress none; bad inputs refused
	req.ProxyURL = ""
	if p, _ := BuildPod(req, KubernetesOptions{}, "msn-sbx-a1"); p.Labels[LabelEgress] != "none" || p.Spec.RuntimeClassName != nil {
		t.Fatal("egress none / default runtime")
	}
	bad := req
	bad.Image = ImageRef{Ref: "x", Digest: "latest"}
	if _, err := BuildPod(bad, KubernetesOptions{}, "msn-sbx-a1"); !herr.Is(err, herr.BadInput) {
		t.Fatal("unpinned image accepted")
	}
	bad = req
	bad.TenantID = "t acme\n"
	if _, err := BuildPod(bad, KubernetesOptions{}, "msn-sbx-a1"); !herr.Is(err, herr.BadInput) {
		t.Fatal("unsafe tenant accepted")
	}
	// host workspace: needs the shared claim; mapped to a subPath, no traversal
	ws := req
	ws.WorkspacePath = "/srv/ws/t_acme/t_101"
	if _, err := BuildPod(ws, KubernetesOptions{}, "msn-sbx-a1"); !herr.Is(err, herr.PlatformBlocked) {
		t.Fatal("host workspace without claim must be refused", err)
	}
	p, err = BuildPod(ws, KubernetesOptions{WorkspaceClaim: "msn-ws", WorkspaceRoot: "/srv/ws"}, "msn-sbx-a1")
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range p.Spec.Containers[0].VolumeMounts {
		if m.MountPath == Workdir && m.SubPath != "t_acme/t_101" {
			t.Fatal("subPath", m.SubPath)
		}
	}
	ws.WorkspacePath = "/etc"
	if _, err := BuildPod(ws, KubernetesOptions{WorkspaceClaim: "msn-ws", WorkspaceRoot: "/srv/ws"}, "msn-sbx-a1"); !herr.Is(err, herr.BadInput) {
		t.Fatal("workspace outside root accepted")
	}
}

func TestIsolationForRuntime(t *testing.T) {
	for h, want := range map[string]Isolation{"kata": IsolationMicroVM, "kata-fc": IsolationMicroVM, "kata-qemu": IsolationMicroVM, "kata-clh": IsolationMicroVM,
		"runsc": IsolationContainer, "gvisor": IsolationContainer, "runc": IsolationContainer, "": IsolationContainer} {
		if got := IsolationForRuntime(h); got != want {
			t.Errorf("%s: %s want %s", h, got, want)
		}
	}
}

func TestKubernetesCreateAttestExecDestroy(t *testing.T) {
	cs := k8sCluster(t, "kata-qemu", nil)
	ex := &fakeExec{fn: func(_ context.Context, argv []string, _ io.Reader, stdout, _ io.Writer) (int, error) {
		_, _ = stdout.Write([]byte("hello\n"))
		if argv[len(argv)-1] == "fail" {
			return 3, nil
		}
		return 0, nil
	}}
	d := k8sDriver(t, cs, ex)
	m, _ := newMgr(d, func(o *ManagerOptions) { o.Signer = HMACSigner("k1", []byte("s")) })
	ctx := context.Background()
	box, err := m.Create(ctx, spec())
	if err != nil {
		t.Fatal(err)
	}
	pod, err := cs.CoreV1().Pods(k8sNS).Get(ctx, box.DriverRef, metav1.GetOptions{})
	if err != nil || pod.Labels[LabelSandbox] != box.SandboxID {
		t.Fatal("pod not created", err)
	}
	att, err := m.Attest(ctx, box.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if att.Isolation != IsolationMicroVM || !strings.Contains(att.Kernel, "handler:kata-qemu") || !strings.Contains(att.Kernel, "kernel:6.6.0-kata") {
		t.Fatal("attestation", att.Isolation, att.Kernel)
	}
	r, err := m.Exec(ctx, box.SandboxID, []string{"echo", "hi"}, ExecOptions{Env: map[string]string{"LANG": "C"}})
	if err != nil || r.ExitCode != 0 || r.Stdout != "hello\n" {
		t.Fatal(r, err)
	}
	last := ex.calls[len(ex.calls)-1]
	if last[0] != "sh" || !strings.Contains(strings.Join(last, " "), "env LANG=C echo hi") {
		t.Fatal("exec wrapper", last)
	}
	if r, _ := m.Exec(ctx, box.SandboxID, []string{"x", "fail"}, ExecOptions{}); r.ExitCode != 3 {
		t.Fatal("exit code", r.ExitCode)
	}
	if err := m.Destroy(ctx, box.SandboxID); err != nil {
		t.Fatal(err)
	}
	if _, err := cs.CoreV1().Pods(k8sNS).Get(ctx, box.DriverRef, metav1.GetOptions{}); err == nil {
		t.Fatal("pod not deleted")
	}
	if err := d.Destroy(ctx, box.DriverRef); err != nil {
		t.Fatal("destroy must be idempotent", err)
	}
}

func TestKubernetesExecTimeoutKills(t *testing.T) {
	cs := k8sCluster(t, "kata", nil)
	ex := &fakeExec{fn: func(ctx context.Context, argv []string, _ io.Reader, _, _ io.Writer) (int, error) {
		if strings.Contains(strings.Join(argv, " "), "kill -TERM") {
			return 0, nil
		}
		<-ctx.Done()
		return 0, ctx.Err()
	}}
	d := k8sDriver(t, cs, ex)
	m, _ := newMgr(d)
	ctx := context.Background()
	box, err := m.Create(ctx, spec())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Attest(ctx, box.SandboxID); err != nil {
		t.Fatal(err)
	}
	r, err := m.Exec(ctx, box.SandboxID, []string{"sleep", "100"}, ExecOptions{Timeout: 20 * time.Millisecond})
	if err != nil || !r.TimedOut || !r.Killed || r.ExitCode != 137 {
		t.Fatal(r, err)
	}
	if !strings.Contains(strings.Join(ex.calls[len(ex.calls)-1], " "), "kill -TERM") {
		t.Fatal("cancelled exec not killed in the pod")
	}
}

// The RuntimeClass is *named* kata but its handler is runc: the observed isolation is container, which does not
// meet dev-build's microvm minimum ⇒ no attestation ⇒ no execution.
func TestKubernetesAttestationRefusesWeakRuntime(t *testing.T) {
	cs := k8sCluster(t, "runc", nil)
	d := k8sDriver(t, cs, &fakeExec{})
	m, _ := newMgr(d)
	ctx := context.Background()
	box, err := m.Create(ctx, spec())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Attest(ctx, box.SandboxID); !herr.Is(err, herr.SandboxNotAttested) {
		t.Fatal("weak runtime attested", err)
	}
	if _, err := m.Exec(ctx, box.SandboxID, []string{"id"}, ExecOptions{}); !herr.Is(err, herr.SandboxNotAttested) {
		t.Fatal("exec without attestation", err)
	}
	// gVisor driver: refused up front for microvm profiles, accepted for container profiles
	g := k8sDriver(t, k8sCluster(t, "runsc", nil), &fakeExec{}, func(o *KubernetesOptions) { o.RuntimeClass = "gvisor" })
	gm, _ := newMgr(g)
	if _, err := gm.Create(ctx, spec()); !herr.Is(err, herr.PlatformBlocked) {
		t.Fatal("gvisor must not satisfy microvm", err)
	}
}

func TestKubernetesAttestationRefusesTamperedPod(t *testing.T) {
	ctx := context.Background()
	for name, mut := range map[string]func(*corev1.Pod){
		"token mounted":  func(p *corev1.Pod) { t := true; p.Spec.AutomountServiceAccountToken = &t },
		"privileged":     func(p *corev1.Pod) { t := true; p.Spec.Containers[0].SecurityContext.Privileged = &t },
		"runtime class":  func(p *corev1.Pod) { p.Spec.RuntimeClassName = nil },
		"image swapped":  func(p *corev1.Pod) { p.Status.ContainerStatuses[0].ImageID = "evil@sha256:" + strings.Repeat("b", 64) },
		"extra sidecars": func(p *corev1.Pod) { p.Spec.Containers = append(p.Spec.Containers, corev1.Container{Name: "x"}) },
	} {
		t.Run(name, func(t *testing.T) {
			d := k8sDriver(t, k8sCluster(t, "kata", mut), &fakeExec{})
			m, _ := newMgr(d)
			box, err := m.Create(ctx, spec())
			if err != nil {
				t.Fatal(err)
			}
			if _, err := m.Attest(ctx, box.SandboxID); !herr.Is(err, herr.SandboxNotAttested) {
				t.Fatal("tampered pod attested", err)
			}
		})
	}
}

func TestKubernetesCreateFailsClosed(t *testing.T) {
	ctx := context.Background()
	// no egress NetworkPolicy ⇒ refuse to create an unrestricted pod
	cs := fake.NewSimpleClientset(&nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: "kata"}, Handler: "kata"})
	m, _ := newMgr(k8sDriver(t, cs, &fakeExec{}))
	if _, err := m.Create(ctx, spec()); !herr.Is(err, herr.PlatformBlocked) {
		t.Fatal("missing network policy", err)
	}
	// missing RuntimeClass
	cs = fake.NewSimpleClientset(baseEgressPolicy())
	m, _ = newMgr(k8sDriver(t, cs, &fakeExec{}))
	if _, err := m.Create(ctx, spec()); !herr.Is(err, herr.PlatformBlocked) {
		t.Fatal("missing runtime class", err)
	}
	// image pull failure ⇒ fail fast and delete the pod
	cs = k8sCluster(t, "kata", func(p *corev1.Pod) {
		p.Status.Phase = corev1.PodPending
		p.Status.ContainerStatuses[0].State.Waiting = &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff"}
	})
	m, _ = newMgr(k8sDriver(t, cs, &fakeExec{}))
	if _, err := m.Create(ctx, spec()); !herr.Is(err, herr.PlatformBlocked) {
		t.Fatal("image pull failure", err)
	}
	if pods, _ := cs.CoreV1().Pods(k8sNS).List(ctx, metav1.ListOptions{}); len(pods.Items) != 0 {
		t.Fatal("failed pod not cleaned up")
	}
	// never scheduled ⇒ timeout
	cs = k8sCluster(t, "kata", func(p *corev1.Pod) { p.Status.Phase = corev1.PodPending })
	m, _ = newMgr(k8sDriver(t, cs, &fakeExec{}))
	if _, err := m.Create(ctx, spec()); !herr.Is(err, herr.Timeout) {
		t.Fatal("pending pod", err)
	}
}

func TestVerifyEnforcesMinIsolation(t *testing.T) {
	d := NewFakeDriver()
	m, _ := newMgr(d)
	ctx := context.Background()
	box, err := m.Create(ctx, spec())
	if err != nil {
		t.Fatal(err)
	}
	att, err := m.Attest(ctx, box.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	weak := *att
	weak.Isolation = IsolationContainer
	weak.Digest = ComputeDigest(weak)
	if r := VerifyAttestation(&weak, Expectations{MinIsolation: IsolationMicroVM, Now: att.IssuedAt}); len(r) == 0 {
		t.Fatal("container attestation accepted for a microvm minimum")
	}
	if r := VerifyAttestation(att, Expectations{MinIsolation: IsolationMicroVM, Now: att.IssuedAt}); len(r) != 0 {
		t.Fatal(r)
	}
}
