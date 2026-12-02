package deploy

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"
)

// fakeRunner records every command and answers from a script (no real docker/kubectl/aws is ever executed).
type fakeRunner struct {
	mu      sync.Mutex
	missing map[string]bool
	calls   []Cmd
	files   map[string]string // content of file:// arguments at call time
	respond func(c Cmd) (string, error)
}

func (f *fakeRunner) LookPath(name string) (string, error) {
	if f.missing[name] {
		return "", errors.New("not found")
	}
	return "/usr/bin/" + name, nil
}

func (f *fakeRunner) Run(_ context.Context, c Cmd, log Logger) (string, error) {
	f.mu.Lock()
	f.calls = append(f.calls, c)
	for _, a := range c.Args {
		if strings.HasPrefix(a, "file://") {
			b, _ := os.ReadFile(strings.TrimPrefix(a, "file://"))
			if f.files == nil {
				f.files = map[string]string{}
			}
			f.files[a] = string(b)
		}
	}
	f.mu.Unlock()
	if f.respond == nil {
		return "", nil
	}
	return f.respond(c)
}

// lines renders the calls as "bin arg arg …" (kubeconfig/region boilerplate included).
func (f *fakeRunner) lines() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, 0, len(f.calls))
	for _, c := range f.calls {
		out = append(out, c.Name+" "+strings.Join(c.Args, " "))
	}
	return out
}

func (f *fakeRunner) has(sub string) bool {
	for _, l := range f.lines() {
		if strings.Contains(l, sub) {
			return true
		}
	}
	return false
}

func secrets(m map[string]string) SecretResolver {
	return func(ref string) (string, bool) { v, ok := m[ref]; return v, ok }
}

const (
	dgA = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	dgB = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

func req(mode Mode, conf json.RawMessage, arts ...Artifact) Request {
	return Request{Mode: mode, ReleaseID: "rel_1", Version: "1.2.0", Environment: "staging", DeploymentID: "dep_1", Artifacts: arts, RollbackToVersion: "1.1.0", Config: conf}
}

// ------------------------------------------------------------------------------------------------ docker

func dockerCfg(t *testing.T, extra map[string]any) json.RawMessage {
	m := map[string]any{"image": "ghcr.io/acme/api", "containerName": "api", "ports": []string{"8080:80"}, "env": map[string]string{"B": "2", "A": "1"}}
	for k, v := range extra {
		m[k] = v
	}
	return cfg(t, m)
}

func TestDockerValidate(t *testing.T) {
	d := Docker{}
	require.NoError(t, d.Validate(dockerCfg(t, nil)))
	require.ErrorContains(t, d.Validate(dockerCfg(t, map[string]any{"image": "ghcr.io/acme/api:1.0"})), "without tag")
	require.ErrorContains(t, d.Validate(dockerCfg(t, map[string]any{"image": "ghcr.io/acme/api@" + dgA})), "without tag")
	require.ErrorContains(t, d.Validate(dockerCfg(t, map[string]any{"containerName": "--privileged"})), "containerName")
	require.ErrorContains(t, d.Validate(dockerCfg(t, map[string]any{"ports": []string{"80; rm -rf /"}})), "ports[0]")
	require.ErrorContains(t, d.Validate(dockerCfg(t, map[string]any{"env": map[string]string{"MSN_X": "1"}})), "reserved")
	require.ErrorContains(t, d.Validate(dockerCfg(t, map[string]any{"envFileSecretRef": "AKIA/secret+value"})), "secret reference")
	require.ErrorContains(t, d.Validate(dockerCfg(t, map[string]any{"password": "x"})), "unknown field")
	require.ErrorContains(t, d.Validate(dockerCfg(t, map[string]any{"healthUrl": "ftp://x"})), "healthUrl")
}

func TestDockerDeployPullsByDigestAndReplacesContainer(t *testing.T) {
	f := &fakeRunner{respond: func(c Cmd) (string, error) { return "", nil }} // container exists (inspect ok)
	d := Docker{Runner: f, Secrets: secrets(map[string]string{"API_ENV": "/etc/msn/api.env"})}
	var l logs
	err := d.Run(context.Background(), req(ModeDeploy, dockerCfg(t, map[string]any{"envFileSecretRef": "API_ENV"}), Artifact{Name: "api", Digest: dgA}), l.log)
	require.NoError(t, err)
	got := f.lines()
	require.Equal(t, "docker pull ghcr.io/acme/api@"+dgA, got[0])
	require.Contains(t, got[1], "container inspect")
	require.Equal(t, "docker rm -f api-msn-prev", got[2])
	require.Equal(t, "docker rename api api-msn-prev", got[3])
	require.Equal(t, "docker stop api-msn-prev", got[4])
	run := got[5]
	require.True(t, strings.HasPrefix(run, "docker run --detach --name api --restart unless-stopped --label msn.release=rel_1"), run)
	require.Contains(t, run, "--publish 8080:80 --env A=1 --env B=2 --env-file /etc/msn/api.env ghcr.io/acme/api@"+dgA)
	for _, c := range f.calls {
		require.Equal(t, "docker", c.Name) // argv only: never sh -c
	}
}

func TestDockerFailedRunRestoresPreviousContainer(t *testing.T) {
	f := &fakeRunner{respond: func(c Cmd) (string, error) {
		if c.Args[0] == "run" {
			return "", errors.New("port already allocated")
		}
		return "", nil
	}}
	err := Docker{Runner: f}.Run(context.Background(), req(ModeDeploy, dockerCfg(t, nil), Artifact{Name: "api", Digest: dgA}), func(string, string) {})
	require.ErrorContains(t, err, "port already allocated")
	got := f.lines()
	require.Equal(t, []string{"docker rm -f api", "docker rename api-msn-prev api", "docker start api"}, got[len(got)-3:])
}

func TestDockerRollbackUsesPreviousDigestOrKeptContainer(t *testing.T) {
	f := &fakeRunner{}
	require.NoError(t, Docker{Runner: f}.Run(context.Background(), req(ModeRollback, dockerCfg(t, nil), Artifact{Name: "api", Digest: dgB}), func(string, string) {}))
	require.True(t, f.has("docker pull ghcr.io/acme/api@"+dgB))

	f2 := &fakeRunner{}
	require.NoError(t, Docker{Runner: f2}.Run(context.Background(), req(ModeRollback, dockerCfg(t, nil)), func(string, string) {}))
	require.True(t, f2.has("docker rename api-msn-prev api"))
	require.True(t, f2.has("docker start api"))
	require.False(t, f2.has("pull"))

	f3 := &fakeRunner{respond: func(c Cmd) (string, error) {
		if c.Args[0] == "container" {
			return "", errors.New("no such container")
		}
		return "", nil
	}}
	require.ErrorContains(t, Docker{Runner: f3}.Run(context.Background(), req(ModeRollback, dockerCfg(t, nil)), func(string, string) {}), "rollback impossible")
}

func TestDockerDeployNeedsDigest(t *testing.T) {
	f := &fakeRunner{}
	err := Docker{Runner: f}.Run(context.Background(), req(ModeDeploy, dockerCfg(t, nil)), func(string, string) {})
	require.ErrorContains(t, err, "no artifacts")
	err = Docker{Runner: f}.Run(context.Background(), req(ModeDeploy, dockerCfg(t, nil), Artifact{Name: "web", Digest: dgA}, Artifact{Name: "worker", Digest: dgB}), func(string, string) {})
	require.ErrorContains(t, err, "set artifact")
	require.NoError(t, Docker{Runner: f}.Run(context.Background(), req(ModeDeploy, dockerCfg(t, map[string]any{"artifact": "worker"}), Artifact{Name: "web", Digest: dgA}, Artifact{Name: "worker", Digest: dgB}), func(string, string) {}))
	require.True(t, f.has("@"+dgB))
}

func TestDockerDryRunOnlyReads(t *testing.T) {
	f := &fakeRunner{}
	var l logs
	require.NoError(t, Docker{Runner: f}.Run(context.Background(), req(ModeDeploy, dockerCfg(t, map[string]any{"dryRun": true}), Artifact{Name: "api", Digest: dgA}), l.log))
	for _, c := range f.calls {
		require.True(t, c.ReadOnly, c.String())
	}
	require.Contains(t, l.text(), "[dry-run] would exec docker [\"pull\"")
	require.Contains(t, l.text(), "[dry-run] would exec docker [\"run\"")
}

func TestDockerNotConfigured(t *testing.T) {
	f := &fakeRunner{missing: map[string]bool{"docker": true}}
	d := Docker{Runner: f}
	err := d.Preflight(context.Background(), dockerCfg(t, nil))
	require.ErrorIs(t, err, ErrNotConfigured)
	require.ErrorContains(t, err, "docker binary not found")
	require.ErrorIs(t, d.Run(context.Background(), req(ModeDeploy, dockerCfg(t, nil), Artifact{Name: "api", Digest: dgA}), func(string, string) {}), ErrNotConfigured)
	require.Empty(t, f.calls)
	err = Docker{Runner: &fakeRunner{}, Secrets: secrets(nil)}.Preflight(context.Background(), dockerCfg(t, map[string]any{"envFileSecretRef": "API_ENV"}))
	require.ErrorIs(t, err, ErrNotConfigured)
	require.ErrorContains(t, err, "MSN_DEPLOY_SECRET_API_ENV")
	// probing an unconfigured target never panics
	r := d.Probe(context.Background(), dockerCfg(t, nil), Check{Kind: KindHealth})
	require.False(t, r.OK)
	require.Contains(t, r.Error, "not_configured")
}

func TestDockerStatusProbe(t *testing.T) {
	f := &fakeRunner{respond: func(c Cmd) (string, error) {
		return `[{"Image":"sha256:1","Config":{"Image":"ghcr.io/acme/api@` + dgA + `"},"State":{"Status":"running","Running":true,"Health":{"Status":"healthy"}}}]`, nil
	}}
	d := Docker{Runner: f}
	st, err := d.Status(context.Background(), dockerCfg(t, nil), nil)
	require.NoError(t, err)
	require.True(t, st.Healthy)
	require.Equal(t, "ghcr.io/acme/api@"+dgA, st.Image)
	require.True(t, d.Probe(context.Background(), dockerCfg(t, nil), Check{Kind: KindHealth}).OK)

	f.respond = func(c Cmd) (string, error) {
		return `[{"Config":{"Image":"x"},"State":{"Status":"running","Running":true,"Health":{"Status":"unhealthy"}}}]`, nil
	}
	require.False(t, d.Probe(context.Background(), dockerCfg(t, nil), Check{Kind: KindHealth}).OK)
}

// ------------------------------------------------------------------------------------------------ kubernetes

func k8sCfg(t *testing.T, extra map[string]any) json.RawMessage {
	m := map[string]any{"namespace": "shop", "deployment": "api", "container": "api", "image": "registry.example.com/shop/api", "kubeconfigSecretRef": "PROD_KUBECONFIG", "context": "prod-eu"}
	for k, v := range extra {
		m[k] = v
	}
	return cfg(t, m)
}

func k8sDriver(f *fakeRunner) Kubernetes {
	return Kubernetes{Runner: f, Secrets: secrets(map[string]string{"PROD_KUBECONFIG": "/secrets/kube/prod"}), Stat: func(string) error { return nil }}
}

func TestKubernetesValidate(t *testing.T) {
	k := Kubernetes{}
	require.NoError(t, k.Validate(k8sCfg(t, nil)))
	require.ErrorContains(t, k.Validate(k8sCfg(t, map[string]any{"kubeconfigSecretRef": ""})), "kubeconfigSecretRef is required")
	require.ErrorContains(t, k.Validate(k8sCfg(t, map[string]any{"kubeconfigSecretRef": "apiVersion: v1\nclusters: []"})), "secret reference")
	require.ErrorContains(t, k.Validate(k8sCfg(t, map[string]any{"kubeconfig": "inline"})), "unknown field")
	require.ErrorContains(t, k.Validate(k8sCfg(t, map[string]any{"namespace": "Bad_NS"})), "namespace")
	require.ErrorContains(t, k.Validate(k8sCfg(t, map[string]any{"replicas": -1})), "replicas")
	require.ErrorContains(t, k.Validate(k8sCfg(t, map[string]any{"rollbackStrategy": "delete"})), "rollbackStrategy")
	require.ErrorContains(t, k.Validate(k8sCfg(t, map[string]any{"manifests": []string{"--server=evil"}})), "manifests[0]")
}

func TestKubernetesDeploySetsImageAndWaitsForRollout(t *testing.T) {
	f := &fakeRunner{}
	err := k8sDriver(f).Run(context.Background(), req(ModeDeploy, k8sCfg(t, map[string]any{"replicas": 3, "manifests": []string{"k8s/api.yaml"}}), Artifact{Name: "api", Digest: dgA}), func(string, string) {})
	require.NoError(t, err)
	base := "kubectl --kubeconfig /secrets/kube/prod --context prod-eu --namespace shop "
	require.Equal(t, []string{
		base + "apply --filename k8s/api.yaml",
		base + "scale deployment/api --replicas=3",
		base + "set image deployment/api api=registry.example.com/shop/api@" + dgA,
		base + "annotate deployment/api --overwrite kubernetes.io/change-cause=msn release 1.2.0 (dep_1)",
		base + "rollout status deployment/api --timeout=600s",
	}, f.lines())
}

func TestKubernetesRollback(t *testing.T) {
	cur := "registry.example.com/shop/api@" + dgA
	f := &fakeRunner{respond: func(c Cmd) (string, error) {
		if c.Args[6] == "get" {
			return `{"spec":{"template":{"spec":{"containers":[{"name":"api","image":"` + cur + `"}]}}}}`, nil
		}
		return "", nil
	}}
	// default strategy: rollout undo
	require.NoError(t, k8sDriver(f).Run(context.Background(), req(ModeRollback, k8sCfg(t, nil), Artifact{Name: "api", Digest: dgB}), func(string, string) {}))
	require.True(t, f.has("rollout undo deployment/api"))
	require.True(t, f.has("rollout status deployment/api"))

	// already on the previous image (the failed deploy never changed it): no undo
	cur = "registry.example.com/shop/api@" + dgB
	f.calls = nil
	require.NoError(t, k8sDriver(f).Run(context.Background(), req(ModeRollback, k8sCfg(t, nil), Artifact{Name: "api", Digest: dgB}), func(string, string) {}))
	require.False(t, f.has("rollout undo"))

	// previous-image strategy: set image to the previous digest
	cur = "registry.example.com/shop/api@" + dgA
	f.calls = nil
	require.NoError(t, k8sDriver(f).Run(context.Background(), req(ModeRollback, k8sCfg(t, map[string]any{"rollbackStrategy": "previous-image"}), Artifact{Name: "api", Digest: dgB}), func(string, string) {}))
	require.True(t, f.has("set image deployment/api api=registry.example.com/shop/api@"+dgB))
	require.False(t, f.has("rollout undo"))

	// undeploy scales to zero
	f.calls = nil
	require.NoError(t, k8sDriver(f).Run(context.Background(), req(ModeUndeploy, k8sCfg(t, nil)), func(string, string) {}))
	require.True(t, f.has("scale deployment/api --replicas=0"))
}

func TestKubernetesNotConfiguredAndDryRun(t *testing.T) {
	err := Kubernetes{Runner: &fakeRunner{missing: map[string]bool{"kubectl": true}}}.Preflight(context.Background(), k8sCfg(t, nil))
	require.ErrorIs(t, err, ErrNotConfigured)
	err = Kubernetes{Runner: &fakeRunner{}, Secrets: secrets(nil)}.Preflight(context.Background(), k8sCfg(t, nil))
	require.ErrorIs(t, err, ErrNotConfigured)
	err = Kubernetes{Runner: &fakeRunner{}, Secrets: secrets(map[string]string{"PROD_KUBECONFIG": "/nope"}), Stat: func(string) error { return os.ErrNotExist }}.Preflight(context.Background(), k8sCfg(t, nil))
	require.ErrorIs(t, err, ErrNotConfigured)
	require.ErrorContains(t, err, "kubeconfig of PROD_KUBECONFIG is not readable")
	require.NotContains(t, err.Error(), "/nope") // the secret value is never echoed

	f := &fakeRunner{}
	var l logs
	require.NoError(t, k8sDriver(f).Run(context.Background(), req(ModeDeploy, k8sCfg(t, map[string]any{"dryRun": true}), Artifact{Name: "api", Digest: dgA}), l.log))
	require.Empty(t, f.calls)
	require.Contains(t, l.text(), "[dry-run] would exec kubectl")
	require.Contains(t, l.text(), "set")
}

func TestKubernetesStatusProbe(t *testing.T) {
	body := `{"metadata":{"generation":4},"spec":{"replicas":3,"template":{"spec":{"containers":[{"name":"api","image":"x@` + dgA + `"}]}}},
	  "status":{"observedGeneration":4,"replicas":3,"readyReplicas":3,"updatedReplicas":3,"availableReplicas":3}}`
	f := &fakeRunner{respond: func(c Cmd) (string, error) { return body, nil }}
	k := k8sDriver(f)
	st, err := k.Status(context.Background(), k8sCfg(t, nil), nil)
	require.NoError(t, err)
	require.True(t, st.Healthy, st.Summary)
	require.Equal(t, 3, st.Desired)
	require.True(t, k.Probe(context.Background(), k8sCfg(t, nil), Check{Kind: KindHealth}).OK)
	body = strings.Replace(body, `"readyReplicas":3`, `"readyReplicas":1`, 1)
	p := k.Probe(context.Background(), k8sCfg(t, nil), Check{Kind: KindHealth})
	require.False(t, p.OK)
	require.Contains(t, p.Error, "1/3 ready")
}

// ------------------------------------------------------------------------------------------------ aws-ecs

func ecsCfg(t *testing.T, extra map[string]any) json.RawMessage {
	m := map[string]any{"region": "eu-west-1", "cluster": "prod", "service": "api", "container": "api", "image": "123456789012.dkr.ecr.eu-west-1.amazonaws.com/api", "profileSecretRef": "ECS_DEPLOYER"}
	for k, v := range extra {
		m[k] = v
	}
	return cfg(t, m)
}

const curTD = "arn:aws:ecs:eu-west-1:123456789012:task-definition/api:7"

func ecsFake(curImage *string) *fakeRunner {
	return &fakeRunner{respond: func(c Cmd) (string, error) {
		switch c.Args[1] {
		case "describe-services":
			return `{"services":[{"serviceName":"api","status":"ACTIVE","taskDefinition":"` + curTD + `","desiredCount":2,"runningCount":2,"deployments":[{"status":"PRIMARY","rolloutState":"COMPLETED"}]}],"failures":[]}`, nil
		case "describe-task-definition":
			return `{"taskDefinition":{"taskDefinitionArn":"` + curTD + `","family":"api","revision":7,"status":"ACTIVE","networkMode":"awsvpc","cpu":"256","memory":"512",
			  "containerDefinitions":[{"name":"api","image":"` + *curImage + `","essential":true},{"name":"sidecar","image":"envoy:1"}],"registeredAt":"2026-01-01","compatibilities":["FARGATE"]}}`, nil
		case "register-task-definition":
			return `{"taskDefinition":{"taskDefinitionArn":"arn:aws:ecs:eu-west-1:123456789012:task-definition/api:8"}}`, nil
		}
		return "{}", nil
	}}
}

func ecsDriver(f *fakeRunner, t *testing.T) AwsEcs {
	return AwsEcs{Runner: f, Secrets: secrets(map[string]string{"ECS_DEPLOYER": "deployer-prod"}), TempDir: t.TempDir()}
}

func TestEcsValidate(t *testing.T) {
	a := AwsEcs{}
	require.NoError(t, a.Validate(ecsCfg(t, nil)))
	require.ErrorContains(t, a.Validate(ecsCfg(t, map[string]any{"region": "mars"})), "region")
	require.ErrorContains(t, a.Validate(ecsCfg(t, map[string]any{"profileSecretRef": ""})), "profileSecretRef is required")
	require.ErrorContains(t, a.Validate(ecsCfg(t, map[string]any{"accessKeyId": "AKIA…"})), "unknown field")
	require.ErrorContains(t, a.Validate(ecsCfg(t, map[string]any{"desiredCount": 5000})), "desiredCount")
	require.ErrorContains(t, a.Validate(ecsCfg(t, map[string]any{"rollbackStrategy": "nuke"})), "rollbackStrategy")
}

func TestEcsDeployRegistersRevisionAndWaits(t *testing.T) {
	img := "123456789012.dkr.ecr.eu-west-1.amazonaws.com/api@" + dgB
	f := ecsFake(&img)
	err := ecsDriver(f, t).Run(context.Background(), req(ModeDeploy, ecsCfg(t, map[string]any{"desiredCount": 3}), Artifact{Name: "api", Digest: dgA}), func(string, string) {})
	require.NoError(t, err)
	got := f.lines()
	require.Len(t, got, 5)
	require.Contains(t, got[0], "aws ecs describe-services --cluster prod --services api --region eu-west-1 --output json --no-cli-pager")
	require.Contains(t, got[1], "describe-task-definition --task-definition "+curTD)
	require.Contains(t, got[2], "register-task-definition --cli-input-json file://")
	require.Contains(t, got[3], "update-service --cluster prod --service api --task-definition arn:aws:ecs:eu-west-1:123456789012:task-definition/api:8 --desired-count 3")
	require.Contains(t, got[4], "wait services-stable --cluster prod --services api")
	for _, c := range f.calls {
		require.Contains(t, c.Env, "AWS_PROFILE=deployer-prod")
	}
	// the registered definition: image replaced for the target container only, read-only fields dropped
	var body string
	for _, v := range f.files {
		body = v
	}
	var in map[string]any
	require.NoError(t, json.Unmarshal([]byte(body), &in))
	require.Equal(t, "api", in["family"])
	require.NotContains(t, in, "revision")
	require.NotContains(t, in, "taskDefinitionArn")
	require.NotContains(t, in, "compatibilities")
	defs := in["containerDefinitions"].([]any)
	require.Equal(t, "123456789012.dkr.ecr.eu-west-1.amazonaws.com/api@"+dgA, defs[0].(map[string]any)["image"])
	require.Equal(t, "envoy:1", defs[1].(map[string]any)["image"])
}

func TestEcsRollbackToPreviousRevision(t *testing.T) {
	img := "123456789012.dkr.ecr.eu-west-1.amazonaws.com/api@" + dgA // the failed release is live
	f := ecsFake(&img)
	require.NoError(t, ecsDriver(f, t).Run(context.Background(), req(ModeRollback, ecsCfg(t, nil), Artifact{Name: "api", Digest: dgB}), func(string, string) {}))
	require.True(t, f.has("update-service --cluster prod --service api --task-definition arn:aws:ecs:eu-west-1:123456789012:task-definition/api:6"))
	require.False(t, f.has("register-task-definition"))

	// already on the previous image: just wait for stability
	img = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/api@" + dgB
	f.calls = nil
	require.NoError(t, ecsDriver(f, t).Run(context.Background(), req(ModeRollback, ecsCfg(t, nil), Artifact{Name: "api", Digest: dgB}), func(string, string) {}))
	require.False(t, f.has("update-service"))
	require.True(t, f.has("wait services-stable"))

	// previous-image strategy registers a revision with the previous digest
	img = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/api@" + dgA
	f.calls = nil
	require.NoError(t, ecsDriver(f, t).Run(context.Background(), req(ModeRollback, ecsCfg(t, map[string]any{"rollbackStrategy": "previous-image"}), Artifact{Name: "api", Digest: dgB}), func(string, string) {}))
	require.True(t, f.has("register-task-definition"))

	_, err := previousRevision("arn:aws:ecs:eu-west-1:123456789012:task-definition/api:1")
	require.ErrorContains(t, err, "no previous revision")
}

func TestEcsNotConfiguredDryRunAndStatus(t *testing.T) {
	err := AwsEcs{Runner: &fakeRunner{missing: map[string]bool{"aws": true}}}.Preflight(context.Background(), ecsCfg(t, nil))
	require.ErrorIs(t, err, ErrNotConfigured)
	require.ErrorContains(t, err, "aws binary not found")
	err = AwsEcs{Runner: &fakeRunner{}, Secrets: secrets(nil)}.Preflight(context.Background(), ecsCfg(t, nil))
	require.ErrorIs(t, err, ErrNotConfigured)

	img := "x@" + dgB
	f := ecsFake(&img)
	var l logs
	require.NoError(t, ecsDriver(f, t).Run(context.Background(), req(ModeDeploy, ecsCfg(t, map[string]any{"dryRun": true}), Artifact{Name: "api", Digest: dgA}), l.log))
	for _, c := range f.calls {
		require.True(t, c.ReadOnly, c.String())
	}
	require.Contains(t, l.text(), "[dry-run] would exec aws [\"ecs\" \"register-task-definition\"")
	require.Contains(t, l.text(), "[dry-run] would exec aws [\"ecs\" \"update-service\"")

	st, err := ecsDriver(f, t).Status(context.Background(), ecsCfg(t, nil), nil)
	require.NoError(t, err)
	require.True(t, st.Healthy, st.Summary)
	require.True(t, ecsDriver(f, t).Probe(context.Background(), ecsCfg(t, nil), Check{Kind: KindHealth}).OK)
}

func TestDefaultRegistryHasCloudDrivers(t *testing.T) {
	r := Default()
	for _, n := range []string{"local-process", "noop", "docker", "kubernetes", "aws-ecs"} {
		d, err := r.Get(n)
		require.NoError(t, err)
		require.Equal(t, n, d.Name())
	}
	for _, n := range []string{"docker", "kubernetes", "aws-ecs"} {
		d, _ := r.Get(n)
		_, ok := d.(Preflighter)
		require.True(t, ok, n)
		_, ok = d.(Statuser)
		require.True(t, ok, n)
	}
}
