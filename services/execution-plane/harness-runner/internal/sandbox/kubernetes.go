package sandbox

import (
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"
)

// Kubernetes labels / annotations set on every sandbox pod. The NetworkPolicies of the sandbox namespace select on
// LabelManagedBy (default-deny ingress + egress) and LabelEgress=proxy (egress only to the egress-proxy Service).
const (
	LabelManagedBy      = "app.kubernetes.io/managed-by"
	ManagedByValue      = "msn-harness"
	LabelSandbox        = "msn.io/sandbox"
	LabelProfile        = "msn.io/profile"
	LabelEgress         = "msn.io/egress"
	AnnotationTenant    = "msn.io/tenant"
	AnnotationTask      = "msn.io/task"
	AnnotationImage     = "msn.io/image-digest"
	sandboxContainer    = "sandbox"
	defaultK8sNamespace = "msn-sandboxes"
)

// PodExecutor runs a command in a pod container over the pods/exec subresource. The production implementation
// streams over WebSocket with SPDY fallback; tests inject a fake (the fake clientset cannot exec).
type PodExecutor interface {
	// Exec returns the command's exit code. A transport failure is an error; a non-zero exit is not.
	Exec(ctx context.Context, namespace, pod, container string, argv []string, stdin io.Reader, stdout, stderr io.Writer) (int, error)
}

// KubernetesOptions configure the Kubernetes driver.
type KubernetesOptions struct {
	Namespace string
	// RuntimeClass the sandbox pods run on: kata / kata-qemu / kata-clh / kata-fc ⇒ microvm; gvisor / runsc ⇒
	// container (user-space kernel; does not satisfy microvm profiles); "" / runc ⇒ container. The isolation that is
	// attested is derived from the RuntimeClass *handler* observed on the cluster, not from this name.
	RuntimeClass string
	// EgressPolicy: name of the NetworkPolicy that must exist in Namespace before any pod is created (fail closed:
	// without it a pod would have unrestricted egress). "" disables the check (tests / dev clusters only).
	EgressPolicy string
	// WorkspaceClaim: PVC (RWX) holding the runner's workspaces; a host WorkspacePath under WorkspaceRoot is mounted
	// with subPath. Empty ⇒ host workspaces are refused and pods get an emptyDir /workspace.
	WorkspaceClaim string
	WorkspaceRoot  string
	// ServiceAccount for the pods (its token is never mounted). Empty ⇒ namespace default.
	ServiceAccount   string
	ImagePullSecrets []string
	UID              int64
	TmpSizeMB        int
	PodPrefix        string
	PodStartTimeout  time.Duration
	PollInterval     time.Duration
	// KillableExec wraps commands so a cancelled exec is killed inside the pod (needs /bin/sh in the image).
	KillableExec bool
	// EgressCAConfigMap: ConfigMap (key ca.pem) with the egress proxy's TLS interception CA, mounted into proxy-mode
	// pods at EgressCAPath with the trust env (EgressCAEnv).
	EgressCAConfigMap string
	// EgressProxyPolicy: NetworkPolicy that opens egress for msn.io/egress=proxy pods (DNS + egress proxy only);
	// checked and validated before a proxy-mode pod is created. "" ⇒ "<EgressPolicy>-proxy".
	EgressProxyPolicy string
}

// KubernetesDriver creates one hardened Pod per sandbox (docs/04 §5): RuntimeClass (microVM), no service account
// token, runAsNonRoot uid 10001, read-only root fs + memory-backed /tmp and $HOME, capabilities drop ALL, no
// privilege escalation, seccomp RuntimeDefault, requests = limits from the profile, activeDeadlineSeconds = TTL,
// image pinned by digest, egress label for the NetworkPolicy (proxy only). Exec uses pods/exec; Destroy deletes the pod.
type KubernetesDriver struct {
	cs   kubernetes.Interface
	ex   PodExecutor
	o    KubernetesOptions
	once sync.Once
	kern string
}

var runtimeClassRe = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]{0,61}[a-z0-9])?$`)

// NewKubernetesDriver creates the driver over a clientset and an exec transport.
func NewKubernetesDriver(cs kubernetes.Interface, ex PodExecutor, o KubernetesOptions) (*KubernetesDriver, error) {
	if cs == nil || ex == nil {
		return nil, herr.New(herr.BadInput, "kubernetes driver needs a clientset and a pod executor")
	}
	if o.Namespace == "" {
		o.Namespace = defaultK8sNamespace
	}
	if len(validation.IsDNS1123Label(o.Namespace)) > 0 {
		return nil, herr.New(herr.BadInput, "invalid kubernetes namespace %q", o.Namespace)
	}
	if o.RuntimeClass != "" && !runtimeClassRe.MatchString(o.RuntimeClass) {
		return nil, herr.New(herr.BadInput, "invalid runtime class %q", o.RuntimeClass)
	}
	if o.UID == 0 {
		o.UID = 10001
	}
	if o.TmpSizeMB == 0 {
		o.TmpSizeMB = 512
	}
	if o.PodPrefix == "" {
		o.PodPrefix = "msn-"
	}
	if o.PodStartTimeout == 0 {
		o.PodStartTimeout = 3 * time.Minute
	}
	if o.PollInterval == 0 {
		o.PollInterval = 500 * time.Millisecond
	}
	return &KubernetesDriver{cs: cs, ex: ex, o: o}, nil
}

// NewKubernetesDriverFromConfig connects with a kubeconfig file, or the in-cluster service account when empty.
func NewKubernetesDriverFromConfig(o KubernetesOptions, kubeconfig string) (*KubernetesDriver, error) {
	var cfg *rest.Config
	var err error
	if kubeconfig == "" {
		cfg, err = rest.InClusterConfig()
	} else {
		cfg, err = clientcmd.BuildConfigFromFlags("", kubeconfig)
	}
	if err != nil {
		return nil, fmt.Errorf("kubernetes config: %w", err)
	}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("kubernetes client: %w", err)
	}
	return NewKubernetesDriver(cs, &RemotePodExecutor{Config: cfg, Client: cs}, o)
}

// IsolationForRuntime maps a RuntimeClass handler (or name) to the isolation level it provides.
func IsolationForRuntime(handler string) Isolation {
	h := strings.ToLower(handler)
	switch {
	case strings.Contains(h, "kata"), strings.Contains(h, "firecracker"), strings.Contains(h, "cloud-hypervisor"):
		return IsolationMicroVM
	default: // runc, crun, runsc / gvisor, anything unknown: a (possibly sandboxed) container, never a microVM
		return IsolationContainer
	}
}

func (k *KubernetesDriver) Name() string {
	rc := k.o.RuntimeClass
	if rc == "" {
		rc = "default"
	}
	return "k8s/" + rc
}

// Isolation is the isolation the configured RuntimeClass name claims; ObserveRuntime confirms it from the handler.
func (k *KubernetesDriver) Isolation() Isolation { return IsolationForRuntime(k.o.RuntimeClass) }

// Kernel reports the runtime class and its handler (per-sandbox node details come from ObserveRuntime).
func (k *KubernetesDriver) Kernel(ctx context.Context) string {
	k.once.Do(func() {
		k.kern = "k8s/runtimeclass:" + k.o.RuntimeClass
		if k.o.RuntimeClass == "" {
			k.kern = "k8s/runtimeclass:default"
			return
		}
		if rc, err := k.cs.NodeV1().RuntimeClasses().Get(ctx, k.o.RuntimeClass, metav1.GetOptions{}); err == nil {
			k.kern += "/handler:" + rc.Handler
		}
	})
	return k.kern
}

// PodName returns the pod name of a sandbox (DNS-1123).
func (k *KubernetesDriver) PodName(sandboxID string) string {
	return k.o.PodPrefix + strings.ToLower(strings.ReplaceAll(sandboxID, "_", "-"))
}

// BuildPod is the pure hardening builder (unit-tested).
func BuildPod(req DriverCreateRequest, o KubernetesOptions, name string) (*corev1.Pod, error) {
	if !ImageDigestRe.MatchString(req.Image.Digest) {
		return nil, herr.New(herr.BadInput, "image must be pinned by sha256 digest")
	}
	if strings.ContainsAny(req.Image.Ref, "@ \t\n\x00") || req.Image.Ref == "" {
		return nil, herr.New(herr.BadInput, "unsafe image ref %q", req.Image.Ref)
	}
	for n, v := range map[string]string{"sandbox_id": req.SandboxID, "tenant_id": req.TenantID, "task_id": req.TaskID} {
		if !safeLabel.MatchString(v) {
			return nil, herr.New(herr.BadInput, "unsafe %s %q", n, v)
		}
	}
	if len(validation.IsDNS1123Subdomain(name)) > 0 || len(name) > 63 {
		return nil, herr.New(herr.BadInput, "invalid pod name %q", name)
	}
	for _, v := range []string{req.SandboxID, string(req.Profile.ID)} {
		if len(validation.IsValidLabelValue(v)) > 0 {
			return nil, herr.New(herr.BadInput, "invalid label value %q", v)
		}
	}
	uid := o.UID
	if uid == 0 {
		uid = 10001
	}
	tmp := o.TmpSizeMB
	if tmp == 0 {
		tmp = 512
	}
	env := FilterEnv(req.Env, req.Profile.EnvAllowlist)
	egress := "none"
	if req.Profile.NetworkMode == "proxy" && req.ProxyURL != "" {
		if strings.ContainsAny(req.ProxyURL, "\r\n\x00 ") {
			return nil, herr.New(herr.BadInput, "unsafe proxy configuration")
		}
		egress = "proxy"
		env["HTTP_PROXY"], env["HTTPS_PROXY"], env["NO_PROXY"] = req.ProxyURL, req.ProxyURL, ""
		env["http_proxy"], env["https_proxy"], env["no_proxy"] = req.ProxyURL, req.ProxyURL, ""
		if o.EgressCAConfigMap != "" {
			for k, v := range EgressCAEnv() {
				env[k] = v
			}
		}
	}
	for k, v := range req.HarnessEnv {
		env[k] = v
	}
	keys := make([]string, 0, len(env))
	for k, v := range env {
		if !safeEnvKey.MatchString(k) || strings.ContainsAny(v, "\r\n\x00") {
			return nil, herr.New(herr.BadInput, "unsafe env entry %q", k)
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	envVars := make([]corev1.EnvVar, 0, len(keys)+1)
	for _, k := range keys {
		envVars = append(envVars, corev1.EnvVar{Name: k, Value: env[k]})
	}
	if _, ok := env["HOME"]; !ok {
		envVars = append(envVars, corev1.EnvVar{Name: "HOME", Value: "/home/agent"})
	}

	memQ := resource.NewQuantity(req.Profile.MemoryMB<<20, resource.BinarySI)
	cpuQ := resource.NewMilliQuantity(int64(req.Profile.CPUs*1000), resource.DecimalSI)
	diskQ := resource.NewQuantity(req.Profile.DiskMB<<20, resource.BinarySI)
	res := corev1.ResourceList{corev1.ResourceCPU: *cpuQ, corev1.ResourceMemory: *memQ, corev1.ResourceEphemeralStorage: *diskQ}
	tmpQ := resource.NewQuantity(int64(tmp)<<20, resource.BinarySI)

	volumes := []corev1.Volume{
		{Name: "tmp", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{Medium: corev1.StorageMediumMemory, SizeLimit: tmpQ}}},
		{Name: "home", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{Medium: corev1.StorageMediumMemory, SizeLimit: tmpQ}}},
	}
	mounts := []corev1.VolumeMount{{Name: "tmp", MountPath: "/tmp"}, {Name: "home", MountPath: "/home/agent"}}
	if req.WorkspacePath != "" {
		sub, err := workspaceSubPath(o, req.WorkspacePath)
		if err != nil {
			return nil, err
		}
		volumes = append(volumes, corev1.Volume{Name: "workspace", VolumeSource: corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: o.WorkspaceClaim}}})
		mounts = append(mounts, corev1.VolumeMount{Name: "workspace", MountPath: Workdir, SubPath: sub, ReadOnly: req.Profile.ReadOnlyWorkspace})
	} else {
		volumes = append(volumes, corev1.Volume{Name: "workspace", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{SizeLimit: diskQ}}})
		mounts = append(mounts, corev1.VolumeMount{Name: "workspace", MountPath: Workdir})
	}
	if egress == "proxy" && o.EgressCAConfigMap != "" {
		volumes = append(volumes, corev1.Volume{Name: "egress-ca", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{
			LocalObjectReference: corev1.LocalObjectReference{Name: o.EgressCAConfigMap}, Items: []corev1.KeyToPath{{Key: "ca.pem", Path: "ca.pem"}}}}})
		mounts = append(mounts, corev1.VolumeMount{Name: "egress-ca", MountPath: EgressCAPath, SubPath: "ca.pem", ReadOnly: true})
	}

	f, t := false, true
	ttl := int64(req.Profile.TTL / time.Second)
	if ttl <= 0 {
		ttl = 3600
	}
	grace := int64(5)
	seccomp := &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault}
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: name,
			Labels: map[string]string{LabelManagedBy: ManagedByValue, LabelSandbox: req.SandboxID, LabelProfile: string(req.Profile.ID),
				LabelEgress: egress},
			Annotations: map[string]string{AnnotationTenant: req.TenantID, AnnotationTask: req.TaskID, AnnotationImage: req.Image.Digest},
		},
		Spec: corev1.PodSpec{
			RestartPolicy:                 corev1.RestartPolicyNever,
			AutomountServiceAccountToken:  &f,
			EnableServiceLinks:            &f,
			ServiceAccountName:            o.ServiceAccount,
			ActiveDeadlineSeconds:         &ttl,
			TerminationGracePeriodSeconds: &grace,
			HostNetwork:                   false, HostPID: false, HostIPC: false,
			SecurityContext: &corev1.PodSecurityContext{RunAsNonRoot: &t, RunAsUser: &uid, RunAsGroup: &uid, FSGroup: &uid, SeccompProfile: seccomp},
			Volumes:         volumes,
			Containers: []corev1.Container{{
				Name: sandboxContainer, Image: req.Image.Pinned(), ImagePullPolicy: corev1.PullIfNotPresent,
				Command: []string{"sleep"}, Args: []string{"infinity"}, WorkingDir: Workdir, Env: envVars, VolumeMounts: mounts,
				Resources: corev1.ResourceRequirements{Requests: res, Limits: res},
				SecurityContext: &corev1.SecurityContext{
					RunAsNonRoot: &t, RunAsUser: &uid, RunAsGroup: &uid, Privileged: &f, AllowPrivilegeEscalation: &f,
					ReadOnlyRootFilesystem: &t, Capabilities: &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}}, SeccompProfile: seccomp,
				},
				TerminationMessagePolicy: corev1.TerminationMessageReadFile,
			}},
		},
	}
	if o.RuntimeClass != "" && o.RuntimeClass != "runc" {
		rc := o.RuntimeClass
		pod.Spec.RuntimeClassName = &rc
	}
	for _, s := range o.ImagePullSecrets {
		pod.Spec.ImagePullSecrets = append(pod.Spec.ImagePullSecrets, corev1.LocalObjectReference{Name: s})
	}
	return pod, nil
}

// workspaceSubPath maps a runner host workspace to a subPath of the shared workspace claim.
func workspaceSubPath(o KubernetesOptions, hostPath string) (string, error) {
	if o.WorkspaceClaim == "" || o.WorkspaceRoot == "" {
		return "", herr.New(herr.PlatformBlocked, "kubernetes driver cannot mount a host workspace: configure MSN_HARNESS_K8S_WORKSPACE_PVC and MSN_HARNESS_WORKSPACE_ROOT")
	}
	root := strings.TrimSuffix(filepath.ToSlash(filepath.Clean(o.WorkspaceRoot)), "/")
	p := filepath.ToSlash(filepath.Clean(hostPath))
	sub, ok := strings.CutPrefix(p, root+"/")
	if !ok || sub == "" || strings.Contains(sub, "..") || strings.HasPrefix(sub, "/") || strings.ContainsAny(sub, ",=\x00\r\n") {
		return "", herr.New(herr.BadInput, "workspace %q is not under the workspace root", hostPath)
	}
	return sub, nil
}

func (k *KubernetesDriver) Create(ctx context.Context, req DriverCreateRequest) (string, error) {
	name := k.PodName(req.SandboxID)
	pod, err := BuildPod(req, k.o, name)
	if err != nil {
		return "", err
	}
	ns := k.o.Namespace
	if err := k.checkEgressPolicies(ctx, pod.Labels[LabelEgress] == "proxy"); err != nil {
		return "", err
	}
	if k.o.RuntimeClass != "" && k.o.RuntimeClass != "runc" {
		if _, err := k.cs.NodeV1().RuntimeClasses().Get(ctx, k.o.RuntimeClass, metav1.GetOptions{}); err != nil {
			return "", herr.Wrap(herr.PlatformBlocked, err, "RuntimeClass %s not available", k.o.RuntimeClass)
		}
	}
	if _, err := k.cs.CoreV1().Pods(ns).Create(ctx, pod, metav1.CreateOptions{}); err != nil {
		return "", herr.Wrap(herr.UpstreamBroken, err, "pod create")
	}
	if err := k.waitRunning(ctx, name); err != nil {
		_ = k.Destroy(context.Background(), name)
		return "", err
	}
	return name, nil
}

var fatalWaiting = map[string]bool{"ErrImagePull": true, "ImagePullBackOff": true, "InvalidImageName": true, "CreateContainerConfigError": true,
	"CreateContainerError": true, "RunContainerError": true, "CrashLoopBackOff": true}

func (k *KubernetesDriver) waitRunning(ctx context.Context, name string) error {
	ctx, cancel := context.WithTimeout(ctx, k.o.PodStartTimeout)
	defer cancel()
	tick := time.NewTicker(k.o.PollInterval)
	defer tick.Stop()
	for {
		p, err := k.cs.CoreV1().Pods(k.o.Namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil && ctx.Err() == nil {
			return herr.Wrap(herr.UpstreamBroken, err, "pod get")
		}
		if err == nil {
			switch p.Status.Phase {
			case corev1.PodRunning:
				return nil
			case corev1.PodFailed, corev1.PodSucceeded:
				return herr.New(herr.UpstreamBroken, "sandbox pod %s ended before start: %s %s", name, p.Status.Reason, p.Status.Message)
			}
			for _, cs := range p.Status.ContainerStatuses {
				if w := cs.State.Waiting; w != nil && fatalWaiting[w.Reason] {
					return herr.New(herr.PlatformBlocked, "sandbox pod %s cannot start: %s: %s", name, w.Reason, w.Message)
				}
			}
		}
		select {
		case <-ctx.Done():
			return herr.New(herr.Timeout, "sandbox pod %s not running after %s", name, k.o.PodStartTimeout)
		case <-tick.C:
		}
	}
}

// ObserveRuntime verifies the running pod is the hardened pod that was requested (an admission webhook or a
// mutated object must not be attested) and reports its RuntimeClass handler, node kernel and container runtime.
func (k *KubernetesDriver) ObserveRuntime(ctx context.Context, ref string) (RuntimeObservation, error) {
	p, err := k.cs.CoreV1().Pods(k.o.Namespace).Get(ctx, ref, metav1.GetOptions{})
	if err != nil {
		return RuntimeObservation{}, fmt.Errorf("pod %s: %w", ref, err)
	}
	if p.Status.Phase != corev1.PodRunning {
		return RuntimeObservation{}, fmt.Errorf("pod %s is %s, not Running", ref, p.Status.Phase)
	}
	if err := checkHardening(p); err != nil {
		return RuntimeObservation{}, err
	}
	want := ""
	if k.o.RuntimeClass != "runc" {
		want = k.o.RuntimeClass
	}
	got := ""
	if p.Spec.RuntimeClassName != nil {
		got = *p.Spec.RuntimeClassName
	}
	if got != want {
		return RuntimeObservation{}, fmt.Errorf("pod %s runs on runtime class %q, want %q", ref, got, want)
	}
	if d := p.Annotations[AnnotationImage]; d != "" {
		ok := false
		for _, cs := range p.Status.ContainerStatuses {
			if cs.Name == sandboxContainer && strings.HasSuffix(cs.ImageID, "@"+d) {
				ok = true
			}
		}
		if !ok {
			return RuntimeObservation{}, fmt.Errorf("pod %s is not running the pinned image digest %s", ref, d)
		}
	}
	handler := "runc"
	if got != "" {
		rc, err := k.cs.NodeV1().RuntimeClasses().Get(ctx, got, metav1.GetOptions{})
		if err != nil {
			return RuntimeObservation{}, fmt.Errorf("runtime class %s: %w", got, err)
		}
		handler = rc.Handler
	}
	kernel := fmt.Sprintf("k8s/runtimeclass:%s/handler:%s/node:%s", orDefault(got, "default"), handler, p.Spec.NodeName)
	// node details need `get nodes` (ClusterRole); without it the attestation still binds class + handler + node name
	if p.Spec.NodeName != "" {
		if n, err := k.cs.CoreV1().Nodes().Get(ctx, p.Spec.NodeName, metav1.GetOptions{}); err == nil {
			kernel += fmt.Sprintf("/kernel:%s/cri:%s", n.Status.NodeInfo.KernelVersion, n.Status.NodeInfo.ContainerRuntimeVersion)
		}
	}
	return RuntimeObservation{Isolation: IsolationForRuntime(handler), Kernel: kernel}, nil
}

func orDefault(s, d string) string {
	if s == "" {
		return d
	}
	return s
}

func checkHardening(p *corev1.Pod) error {
	s := p.Spec
	if s.AutomountServiceAccountToken == nil || *s.AutomountServiceAccountToken {
		return fmt.Errorf("pod %s mounts a service account token", p.Name)
	}
	if s.HostNetwork || s.HostPID || s.HostIPC {
		return fmt.Errorf("pod %s shares host namespaces", p.Name)
	}
	if len(s.Containers) != 1 || len(s.InitContainers) > 0 || len(s.EphemeralContainers) > 0 {
		return fmt.Errorf("pod %s has unexpected containers", p.Name)
	}
	for _, v := range s.Volumes {
		if v.HostPath != nil {
			return fmt.Errorf("pod %s mounts a host path", p.Name)
		}
	}
	c := s.Containers[0].SecurityContext
	if c == nil || c.Privileged == nil || *c.Privileged || c.AllowPrivilegeEscalation == nil || *c.AllowPrivilegeEscalation ||
		c.ReadOnlyRootFilesystem == nil || !*c.ReadOnlyRootFilesystem || c.RunAsNonRoot == nil || !*c.RunAsNonRoot ||
		c.Capabilities == nil || len(c.Capabilities.Add) > 0 || !dropsAll(c.Capabilities.Drop) {
		return fmt.Errorf("pod %s container security context is not hardened", p.Name)
	}
	return nil
}

func dropsAll(caps []corev1.Capability) bool {
	for _, c := range caps {
		if strings.EqualFold(string(c), "ALL") {
			return true
		}
	}
	return false
}

func (k *KubernetesDriver) Exec(ctx context.Context, ref string, argv []string, o ExecOptions) (ExecResult, error) {
	if len(argv) == 0 {
		return ExecResult{}, herr.New(herr.BadInput, "empty command")
	}
	if strings.ContainsAny(o.Cwd, "\r\n\x00") {
		return ExecResult{}, herr.New(herr.BadInput, "unsafe cwd")
	}
	var env []string
	for key, v := range o.Env {
		if !safeEnvKey.MatchString(key) || strings.ContainsAny(v, "\r\n\x00") {
			return ExecResult{}, herr.New(herr.BadInput, "unsafe env entry %q", key)
		}
		env = append(env, key+"="+v)
	}
	sort.Strings(env)
	pidFile := fmt.Sprintf("/tmp/.msn-exec-%d.pid", time.Now().UnixNano())
	cmd := argv
	// pods/exec has no cwd / env parameters: a tiny sh prologue records the pid (kill on cancel), cds and execs
	if k.o.KillableExec || (o.Cwd != "" && o.Cwd != Workdir) || len(env) > 0 {
		pf, cwd := "/dev/null", o.Cwd
		if k.o.KillableExec {
			pf = pidFile
		}
		if cwd == "" {
			cwd = Workdir
		}
		cmd = append([]string{"sh", "-c", `echo $$ > "$0"; cd "$1" || exit 126; shift; exec "$@"`, pf, cwd}, append(append([]string{"env"}, env...), argv...)...)
	}
	if o.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, o.Timeout)
		defer cancel()
	}
	code, err := k.ex.Exec(ctx, k.o.Namespace, ref, sandboxContainer, cmd, o.Stdin, orDiscard(o.Stdout), orDiscard(o.Stderr))
	res := ExecResult{ExitCode: code}
	if ctx.Err() != nil {
		res.Killed = true
		res.TimedOut = errors.Is(ctx.Err(), context.DeadlineExceeded)
		if res.ExitCode == 0 {
			res.ExitCode = 137
		}
		if k.o.KillableExec {
			k.killExec(ref, pidFile)
		}
		return res, nil
	}
	if err != nil {
		return res, herr.Wrap(herr.UpstreamBroken, err, "pod exec")
	}
	return res, nil
}

func (k *KubernetesDriver) killExec(ref, pidFile string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	script := fmt.Sprintf(`p=$(cat %s 2>/dev/null) && [ -n "$p" ] && kill -TERM "$p" 2>/dev/null; sleep 1; [ -n "$p" ] && kill -KILL "$p" 2>/dev/null; rm -f %s; true`, pidFile, pidFile)
	_, _ = k.ex.Exec(ctx, k.o.Namespace, ref, sandboxContainer, []string{"sh", "-c", script}, nil, io.Discard, io.Discard)
}

func (k *KubernetesDriver) Destroy(ctx context.Context, ref string) error {
	grace := int64(0)
	bg := metav1.DeletePropagationBackground
	err := k.cs.CoreV1().Pods(k.o.Namespace).Delete(ctx, ref, metav1.DeleteOptions{GracePeriodSeconds: &grace, PropagationPolicy: &bg})
	if err != nil && !apierrors.IsNotFound(err) {
		return herr.Wrap(herr.UpstreamBroken, err, "pod delete")
	}
	return nil
}

// RemotePodExecutor streams pods/exec over WebSocket (Kubernetes ≥ 1.30), falling back to SPDY.
type RemotePodExecutor struct {
	Config *rest.Config
	Client kubernetes.Interface
}

func (r *RemotePodExecutor) Exec(ctx context.Context, namespace, pod, container string, argv []string, stdin io.Reader, stdout, stderr io.Writer) (int, error) {
	req := r.Client.CoreV1().RESTClient().Post().Resource("pods").Namespace(namespace).Name(pod).SubResource("exec").
		VersionedParams(&corev1.PodExecOptions{Container: container, Command: argv, Stdin: stdin != nil, Stdout: true, Stderr: true}, scheme.ParameterCodec)
	spdy, err := remotecommand.NewSPDYExecutor(r.Config, "POST", req.URL())
	if err != nil {
		return 0, err
	}
	ws, err := remotecommand.NewWebSocketExecutor(r.Config, "GET", req.URL().String())
	if err != nil {
		return 0, err
	}
	ex, err := remotecommand.NewFallbackExecutor(ws, spdy, func(err error) bool { return httpstream.IsUpgradeFailure(err) || httpstream.IsHTTPSProxyError(err) })
	if err != nil {
		return 0, err
	}
	err = ex.StreamWithContext(ctx, remotecommand.StreamOptions{Stdin: stdin, Stdout: stdout, Stderr: stderr})
	var ee utilexec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitStatus(), nil
	}
	if err != nil {
		return 0, err
	}
	return 0, nil
}
