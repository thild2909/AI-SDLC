package deploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

// KubernetesConfig is the `kubernetes` target configuration: one Deployment in a namespace whose container image is
// set to the release image pinned by digest. The cluster credentials come from a kubeconfig FILE named by a worker
// secret reference (never inline); `context` selects the kubeconfig context.
type KubernetesConfig struct {
	Namespace           string   `json:"namespace"`
	Deployment          string   `json:"deployment"`
	Container           string   `json:"container"`
	Image               string   `json:"image"`
	Artifact            string   `json:"artifact,omitempty"`
	KubeconfigSecretRef string   `json:"kubeconfigSecretRef"`
	Context             string   `json:"context,omitempty"`
	Manifests           []string `json:"manifests,omitempty"`
	Replicas            *int     `json:"replicas,omitempty"`
	RolloutTimeoutSec   int      `json:"rolloutTimeoutSec,omitempty"`
	// RollbackStrategy: "undo" (default: kubectl rollout undo) | "previous-image" (set the previous release's digest).
	RollbackStrategy string `json:"rollbackStrategy,omitempty"`
	DryRun           bool   `json:"dryRun,omitempty"`
	VerifyFields
}

// Kubernetes drives kubectl (argv, no shell).
type Kubernetes struct {
	Runner  CommandRunner
	Secrets SecretResolver
	HTTP    *http.Client
	// Stat checks that the kubeconfig file exists (default os.Stat; tests inject).
	Stat func(string) error
}

func (Kubernetes) Name() string { return "kubernetes" }

func parseKubernetes(raw json.RawMessage) (KubernetesConfig, error) {
	var c KubernetesConfig
	if err := strictDecode(raw, &c); err != nil {
		return c, err
	}
	bad := func(err error) (KubernetesConfig, error) { return c, fmt.Errorf("invalid target config: %w", err) }
	for _, f := range []struct{ name, v string }{{"namespace", c.Namespace}, {"deployment", c.Deployment}, {"container", c.Container}} {
		if !k8sNameRe.MatchString(f.v) {
			return bad(fmt.Errorf("%s is required (DNS-1123 label: lower-case letters, digits, -; max 63)", f.name))
		}
	}
	if err := validImageRepo(c.Image); err != nil {
		return bad(err)
	}
	if err := validSecretRef("kubeconfigSecretRef", c.KubeconfigSecretRef, true); err != nil {
		return bad(err)
	}
	if c.Context != "" && !contextRe.MatchString(c.Context) {
		return bad(errors.New("context: invalid kubeconfig context name"))
	}
	if len(c.Manifests) > 32 {
		return bad(errors.New("manifests: at most 32"))
	}
	for i, m := range c.Manifests {
		if strings.TrimSpace(m) == "" || strings.HasPrefix(m, "-") || strings.Contains(m, "://") {
			return bad(fmt.Errorf("manifests[%d]: a manifest file path on the worker is required", i))
		}
	}
	if c.Replicas != nil && (*c.Replicas < 0 || *c.Replicas > 1000) {
		return bad(errors.New("replicas must be in [0,1000]"))
	}
	if c.RolloutTimeoutSec < 0 || c.RolloutTimeoutSec > 7200 {
		return bad(errors.New("rolloutTimeoutSec must be in [0,7200]"))
	}
	switch c.RollbackStrategy {
	case "":
		c.RollbackStrategy = "undo"
	case "undo", "previous-image":
	default:
		return bad(fmt.Errorf("rollbackStrategy %q: expected undo | previous-image", c.RollbackStrategy))
	}
	if err := validOptionalHTTP(c.VerifyFields); err != nil {
		return bad(err)
	}
	return c, nil
}

func (Kubernetes) Validate(cfg json.RawMessage) error { _, err := parseKubernetes(cfg); return err }

func (k Kubernetes) tools(c KubernetesConfig, log Logger) *toolset {
	return newToolset("kubernetes", k.Runner, k.Secrets, c.DryRun, log)
}

// kubeconfig resolves the kubeconfig path (not_configured when unresolved or missing).
func (k Kubernetes) kubeconfig(t *toolset, c KubernetesConfig) (string, error) {
	path, err := t.secret("kubeconfigSecretRef", c.KubeconfigSecretRef)
	if err != nil {
		return "", err
	}
	stat := k.Stat
	if stat == nil {
		stat = func(p string) error { _, err := os.Stat(p); return err }
	}
	if err := stat(path); err != nil {
		return "", notConfigured("kubernetes", "kubeconfig of %s is not readable on this worker", c.KubeconfigSecretRef)
	}
	return path, nil
}

// Preflight: valid config, kubectl present, kubeconfig secret resolvable to an existing file.
func (k Kubernetes) Preflight(_ context.Context, cfg json.RawMessage) error {
	c, err := parseKubernetes(cfg)
	if err != nil {
		return err
	}
	t := k.tools(c, nil)
	if err := t.need("kubectl"); err != nil {
		return err
	}
	_, err = k.kubeconfig(t, c)
	return err
}

type kubectl struct {
	t    *toolset
	base []string
	c    KubernetesConfig
}

func (k Kubernetes) client(c KubernetesConfig, log Logger) (*kubectl, error) {
	t := k.tools(c, log)
	if err := t.need("kubectl"); err != nil {
		return nil, err
	}
	path, err := k.kubeconfig(t, c)
	if err != nil {
		return nil, err
	}
	base := []string{"--kubeconfig", path}
	if c.Context != "" {
		base = append(base, "--context", c.Context)
	}
	base = append(base, "--namespace", c.Namespace)
	return &kubectl{t: t, base: base, c: c}, nil
}

func (kc *kubectl) run(ctx context.Context, readOnly, quiet bool, args ...string) (string, error) {
	return kc.t.run(ctx, Cmd{Name: "kubectl", Args: append(append([]string{}, kc.base...), args...), ReadOnly: readOnly, Quiet: quiet})
}

func (kc *kubectl) target() string { return "deployment/" + kc.c.Deployment }

func (kc *kubectl) rolloutStatus(ctx context.Context) error {
	to := kc.c.RolloutTimeoutSec
	if to == 0 {
		to = 600
	}
	if kc.t.dry {
		kc.t.log("system", "[dry-run] rollout status not awaited")
		return nil
	}
	_, err := kc.run(ctx, true, false, "rollout", "status", kc.target(), "--timeout="+strconv.Itoa(to)+"s")
	return err
}

func (kc *kubectl) setImage(ctx context.Context, ref, version, deploymentID string) error {
	if _, err := kc.run(ctx, false, false, "set", "image", kc.target(), kc.c.Container+"="+ref); err != nil {
		return err
	}
	_, err := kc.run(ctx, false, false, "annotate", kc.target(), "--overwrite", fmt.Sprintf("kubernetes.io/change-cause=msn release %s (%s)", version, deploymentID))
	return err
}

// Run: deploy → apply manifests, scale (when replicas is set), set image, rollout status; rollback → rollout undo
// (or the previous digest), rollout status; undeploy → scale to 0.
func (k Kubernetes) Run(ctx context.Context, req Request, log Logger) error {
	c, err := parseKubernetes(req.Config)
	if err != nil {
		return err
	}
	kc, err := k.client(c, log)
	if err != nil {
		return err
	}
	if c.DryRun {
		log("system", "dry-run: mutating kubectl commands are logged, not executed")
	}
	switch req.Mode {
	case ModeDeploy:
		digest, err := imageDigest(req.Artifacts, c.Artifact, c.Image)
		if err != nil {
			return err
		}
		for _, m := range c.Manifests {
			if _, err := kc.run(ctx, false, false, "apply", "--filename", m); err != nil {
				return err
			}
		}
		if c.Replicas != nil {
			if _, err := kc.run(ctx, false, false, "scale", kc.target(), "--replicas="+strconv.Itoa(*c.Replicas)); err != nil {
				return err
			}
		}
		if err := kc.setImage(ctx, c.Image+"@"+digest, req.Version, req.DeploymentID); err != nil {
			return err
		}
		return kc.rolloutStatus(ctx)
	case ModeRollback:
		prevDigest, derr := imageDigest(req.Artifacts, c.Artifact, c.Image)
		if derr == nil {
			prevRef := c.Image + "@" + prevDigest
			if cur, err := k.currentImage(ctx, kc); err == nil && cur == prevRef {
				log("system", "rollback: "+c.Deployment+" already runs "+prevRef)
				return kc.rolloutStatus(ctx)
			}
			if c.RollbackStrategy == "previous-image" {
				if err := kc.setImage(ctx, prevRef, req.RollbackToVersion, req.DeploymentID); err != nil {
					return err
				}
				return kc.rolloutStatus(ctx)
			}
		} else if c.RollbackStrategy == "previous-image" {
			return fmt.Errorf("rollback (previous-image): %w", derr)
		}
		if _, err := kc.run(ctx, false, false, "rollout", "undo", kc.target()); err != nil {
			return err
		}
		return kc.rolloutStatus(ctx)
	case ModeUndeploy:
		_, err := kc.run(ctx, false, false, "scale", kc.target(), "--replicas=0")
		return err
	default:
		return fmt.Errorf("unknown mode %q", req.Mode)
	}
}

type k8sDeployment struct {
	Metadata struct {
		Generation int64 `json:"generation"`
	} `json:"metadata"`
	Spec struct {
		Replicas *int `json:"replicas"`
		Template struct {
			Spec struct {
				Containers []struct {
					Name  string `json:"name"`
					Image string `json:"image"`
				} `json:"containers"`
			} `json:"spec"`
		} `json:"template"`
	} `json:"spec"`
	Status struct {
		ObservedGeneration  int64 `json:"observedGeneration"`
		Replicas            int   `json:"replicas"`
		ReadyReplicas       int   `json:"readyReplicas"`
		UpdatedReplicas     int   `json:"updatedReplicas"`
		AvailableReplicas   int   `json:"availableReplicas"`
		UnavailableReplicas int   `json:"unavailableReplicas"`
	} `json:"status"`
}

func (k Kubernetes) get(ctx context.Context, kc *kubectl) (k8sDeployment, error) {
	var dep k8sDeployment
	out, err := kc.t.runner.Run(ctx, Cmd{Name: "kubectl", Args: append(append([]string{}, kc.base...), "get", kc.target(), "--output=json"), ReadOnly: true, Quiet: true}, nil)
	if err != nil {
		return dep, err
	}
	if err := json.Unmarshal([]byte(out), &dep); err != nil {
		return dep, fmt.Errorf("kubectl get: unexpected output: %w", err)
	}
	return dep, nil
}

func (k Kubernetes) currentImage(ctx context.Context, kc *kubectl) (string, error) {
	dep, err := k.get(ctx, kc)
	if err != nil {
		return "", err
	}
	for _, ct := range dep.Spec.Template.Spec.Containers {
		if ct.Name == kc.c.Container {
			return ct.Image, nil
		}
	}
	return "", fmt.Errorf("container %s not found in %s", kc.c.Container, kc.c.Deployment)
}

// Status reads the Deployment (read-only): healthy = rollout observed and every desired replica updated + ready.
func (k Kubernetes) Status(ctx context.Context, cfg json.RawMessage, log Logger) (Status, error) {
	c, err := parseKubernetes(cfg)
	if err != nil {
		return Status{}, err
	}
	kc, err := k.client(c, log)
	if err != nil {
		return Status{}, err
	}
	dep, err := k.get(ctx, kc)
	if err != nil {
		return Status{Summary: "deployment " + c.Deployment + " not readable: " + err.Error(), DryRun: c.DryRun}, nil
	}
	desired := 1
	if dep.Spec.Replicas != nil {
		desired = *dep.Spec.Replicas
	}
	st := Status{Exists: true, Desired: desired, Ready: dep.Status.ReadyReplicas, DryRun: c.DryRun,
		Detail: map[string]any{"updated": dep.Status.UpdatedReplicas, "available": dep.Status.AvailableReplicas, "unavailable": dep.Status.UnavailableReplicas,
			"generation": dep.Metadata.Generation, "observed_generation": dep.Status.ObservedGeneration}}
	for _, ct := range dep.Spec.Template.Spec.Containers {
		if ct.Name == c.Container {
			st.Image = ct.Image
		}
	}
	st.Healthy = dep.Status.ObservedGeneration >= dep.Metadata.Generation && desired > 0 &&
		dep.Status.UpdatedReplicas >= desired && dep.Status.ReadyReplicas >= desired && dep.Status.AvailableReplicas >= desired && dep.Status.Replicas == dep.Status.UpdatedReplicas
	st.Summary = fmt.Sprintf("%s/%s: %d/%d ready, %d updated", c.Namespace, c.Deployment, dep.Status.ReadyReplicas, desired, dep.Status.UpdatedReplicas)
	return st, nil
}

// Probe: HTTP when a URL is configured, else the Deployment's rollout state.
func (k Kubernetes) Probe(ctx context.Context, cfg json.RawMessage, chk Check) ProbeResult {
	if chk.URL != "" {
		return httpProbe(ctx, k.HTTP, chk)
	}
	t0 := time.Now()
	r := statusProbe(k.Status(ctx, cfg, nil))
	r.LatencyMs = float64(time.Since(t0).Microseconds()) / 1000
	return r
}
