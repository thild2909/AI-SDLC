package deploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// AwsEcsConfig is the `aws-ecs` target configuration: one ECS service whose task definition gets a new revision with
// the container image pinned by digest. AWS credentials come from a named profile (which may assume a role) whose
// NAME is a worker secret reference — never access keys in the config.
type AwsEcsConfig struct {
	Region           string `json:"region"`
	Cluster          string `json:"cluster"`
	Service          string `json:"service"`
	Container        string `json:"container"`
	Image            string `json:"image"`
	Artifact         string `json:"artifact,omitempty"`
	ProfileSecretRef string `json:"profileSecretRef"`
	DesiredCount     *int   `json:"desiredCount,omitempty"`
	WaitTimeoutSec   int    `json:"waitTimeoutSec,omitempty"`
	// RollbackStrategy: "previous-revision" (default: the task definition revision before the current one) |
	// "previous-image" (register a new revision with the previous release's digest).
	RollbackStrategy string `json:"rollbackStrategy,omitempty"`
	DryRun           bool   `json:"dryRun,omitempty"`
	VerifyFields
}

var (
	awsRegionRe = regexp.MustCompile(`^[a-z]{2}(-gov)?-[a-z]+-\d$`)
	ecsNameRe   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$`)
	taskDefRe   = regexp.MustCompile(`^(arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition/)?([A-Za-z0-9_-]{1,255}):(\d+)$`)
)

// AwsEcs drives the AWS CLI v2 (argv, no shell).
type AwsEcs struct {
	Runner  CommandRunner
	Secrets SecretResolver
	HTTP    *http.Client
	// TempDir for the register-task-definition input file (default os.TempDir()).
	TempDir string
}

func (AwsEcs) Name() string { return "aws-ecs" }

func parseEcs(raw json.RawMessage) (AwsEcsConfig, error) {
	var c AwsEcsConfig
	if err := strictDecode(raw, &c); err != nil {
		return c, err
	}
	bad := func(err error) (AwsEcsConfig, error) { return c, fmt.Errorf("invalid target config: %w", err) }
	if !awsRegionRe.MatchString(c.Region) {
		return bad(errors.New("region is required (e.g. eu-west-1)"))
	}
	for _, f := range []struct{ name, v string }{{"cluster", c.Cluster}, {"service", c.Service}, {"container", c.Container}} {
		if !ecsNameRe.MatchString(f.v) {
			return bad(fmt.Errorf("%s is required (letters, digits, _ -; max 255)", f.name))
		}
	}
	if err := validImageRepo(c.Image); err != nil {
		return bad(err)
	}
	if err := validSecretRef("profileSecretRef", c.ProfileSecretRef, true); err != nil {
		return bad(err)
	}
	if c.DesiredCount != nil && (*c.DesiredCount < 0 || *c.DesiredCount > 1000) {
		return bad(errors.New("desiredCount must be in [0,1000]"))
	}
	if c.WaitTimeoutSec < 0 || c.WaitTimeoutSec > 7200 {
		return bad(errors.New("waitTimeoutSec must be in [0,7200]"))
	}
	switch c.RollbackStrategy {
	case "":
		c.RollbackStrategy = "previous-revision"
	case "previous-revision", "previous-image":
	default:
		return bad(fmt.Errorf("rollbackStrategy %q: expected previous-revision | previous-image", c.RollbackStrategy))
	}
	if err := validOptionalHTTP(c.VerifyFields); err != nil {
		return bad(err)
	}
	return c, nil
}

func (AwsEcs) Validate(cfg json.RawMessage) error { _, err := parseEcs(cfg); return err }

type awsCLI struct {
	t   *toolset
	c   AwsEcsConfig
	env []string
}

func (a AwsEcs) client(c AwsEcsConfig, log Logger) (*awsCLI, error) {
	t := newToolset("aws-ecs", a.Runner, a.Secrets, c.DryRun, log)
	if err := t.need("aws"); err != nil {
		return nil, err
	}
	profile, err := t.secret("profileSecretRef", c.ProfileSecretRef)
	if err != nil {
		return nil, err
	}
	if !contextRe.MatchString(profile) {
		return nil, notConfigured("aws-ecs", "profileSecretRef %s does not resolve to an AWS profile name", c.ProfileSecretRef)
	}
	return &awsCLI{t: t, c: c, env: []string{"AWS_PROFILE=" + profile, "AWS_PAGER=", "AWS_REGION=" + c.Region}}, nil
}

// Preflight: valid config, aws CLI present, profile secret resolvable.
func (a AwsEcs) Preflight(_ context.Context, cfg json.RawMessage) error {
	c, err := parseEcs(cfg)
	if err != nil {
		return err
	}
	_, err = a.client(c, nil)
	return err
}

func (ac *awsCLI) run(ctx context.Context, readOnly, quiet bool, args ...string) (string, error) {
	full := append([]string{"ecs"}, args...)
	full = append(full, "--region", ac.c.Region, "--output", "json", "--no-cli-pager")
	return ac.t.run(ctx, Cmd{Name: "aws", Args: full, Env: ac.env, ReadOnly: readOnly, Quiet: quiet})
}

type ecsService struct {
	ServiceName    string `json:"serviceName"`
	Status         string `json:"status"`
	TaskDefinition string `json:"taskDefinition"`
	DesiredCount   int    `json:"desiredCount"`
	RunningCount   int    `json:"runningCount"`
	PendingCount   int    `json:"pendingCount"`
	Deployments    []struct {
		Status         string `json:"status"`
		TaskDefinition string `json:"taskDefinition"`
		RolloutState   string `json:"rolloutState"`
		RunningCount   int    `json:"runningCount"`
		DesiredCount   int    `json:"desiredCount"`
	} `json:"deployments"`
}

func (ac *awsCLI) describeService(ctx context.Context) (ecsService, error) {
	out, err := ac.run(ctx, true, true, "describe-services", "--cluster", ac.c.Cluster, "--services", ac.c.Service)
	if err != nil {
		return ecsService{}, err
	}
	var r struct {
		Services []ecsService `json:"services"`
		Failures []struct {
			Reason string `json:"reason"`
		} `json:"failures"`
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		return ecsService{}, fmt.Errorf("describe-services: unexpected output: %w", err)
	}
	if len(r.Services) == 0 {
		reason := "not found"
		if len(r.Failures) > 0 {
			reason = r.Failures[0].Reason
		}
		return ecsService{}, fmt.Errorf("ecs service %s/%s: %s", ac.c.Cluster, ac.c.Service, reason)
	}
	return r.Services[0], nil
}

func (ac *awsCLI) describeTaskDef(ctx context.Context, arn string) (map[string]any, error) {
	out, err := ac.run(ctx, true, true, "describe-task-definition", "--task-definition", arn)
	if err != nil {
		return nil, err
	}
	var r struct {
		TaskDefinition map[string]any `json:"taskDefinition"`
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil || r.TaskDefinition == nil {
		return nil, fmt.Errorf("describe-task-definition: unexpected output: %v", err)
	}
	return r.TaskDefinition, nil
}

// registerFields are the describe-task-definition fields accepted by register-task-definition.
var registerFields = []string{"family", "taskRoleArn", "executionRoleArn", "networkMode", "containerDefinitions", "volumes", "placementConstraints",
	"requiresCompatibilities", "cpu", "memory", "pidMode", "ipcMode", "proxyConfiguration", "inferenceAccelerators", "ephemeralStorage", "runtimePlatform"}

// registerInput copies a task definition with the container's image replaced (error when the container is absent).
func registerInput(td map[string]any, container, image string) (map[string]any, error) {
	in := map[string]any{}
	for _, f := range registerFields {
		if v, ok := td[f]; ok && v != nil {
			in[f] = v
		}
	}
	defs, _ := in["containerDefinitions"].([]any)
	found := false
	for _, d := range defs {
		m, ok := d.(map[string]any)
		if ok && m["name"] == container {
			m["image"] = image
			found = true
		}
	}
	if !found {
		return nil, fmt.Errorf("task definition has no container named %q", container)
	}
	return in, nil
}

func containerImage(td map[string]any, container string) string {
	defs, _ := td["containerDefinitions"].([]any)
	for _, d := range defs {
		if m, ok := d.(map[string]any); ok && m["name"] == container {
			s, _ := m["image"].(string)
			return s
		}
	}
	return ""
}

// registerWithImage registers a new task definition revision (current definition, image replaced) and returns its ARN.
func (a AwsEcs) registerWithImage(ctx context.Context, ac *awsCLI, currentArn, ref string) (string, error) {
	td, err := ac.describeTaskDef(ctx, currentArn)
	if err != nil {
		return "", err
	}
	in, err := registerInput(td, ac.c.Container, ref)
	if err != nil {
		return "", err
	}
	body, err := json.Marshal(in)
	if err != nil {
		return "", err
	}
	f, err := os.CreateTemp(a.TempDir, "msn-ecs-taskdef-*.json")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(body); err != nil {
		f.Close()
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	out, err := ac.run(ctx, false, true, "register-task-definition", "--cli-input-json", "file://"+f.Name())
	if err != nil {
		return "", err
	}
	if ac.t.dry {
		return "(dry-run new revision of " + currentArn + ")", nil
	}
	var r struct {
		TaskDefinition struct {
			TaskDefinitionArn string `json:"taskDefinitionArn"`
		} `json:"taskDefinition"`
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil || r.TaskDefinition.TaskDefinitionArn == "" {
		return "", fmt.Errorf("register-task-definition: unexpected output: %v", err)
	}
	ac.t.log("system", "registered "+r.TaskDefinition.TaskDefinitionArn)
	return r.TaskDefinition.TaskDefinitionArn, nil
}

func (ac *awsCLI) update(ctx context.Context, taskDef string, desired *int) error {
	args := []string{"update-service", "--cluster", ac.c.Cluster, "--service", ac.c.Service}
	if taskDef != "" {
		args = append(args, "--task-definition", taskDef)
	}
	if desired != nil {
		args = append(args, "--desired-count", strconv.Itoa(*desired))
	}
	_, err := ac.run(ctx, false, true, args...)
	return err
}

func (ac *awsCLI) waitStable(ctx context.Context) error {
	if ac.t.dry {
		ac.t.log("system", "[dry-run] services-stable not awaited")
		return nil
	}
	to := ac.c.WaitTimeoutSec
	if to == 0 {
		to = 900
	}
	cctx, cancel := context.WithTimeout(ctx, time.Duration(to)*time.Second)
	defer cancel()
	_, err := ac.run(cctx, true, false, "wait", "services-stable", "--cluster", ac.c.Cluster, "--services", ac.c.Service)
	if err != nil && cctx.Err() == context.DeadlineExceeded {
		return fmt.Errorf("ecs service %s not stable after %ds", ac.c.Service, to)
	}
	return err
}

// previousRevision: family:N → family:N-1.
func previousRevision(arn string) (string, error) {
	m := taskDefRe.FindStringSubmatch(arn)
	if m == nil {
		return "", fmt.Errorf("cannot parse task definition %q", arn)
	}
	n, _ := strconv.Atoi(m[3])
	if n <= 1 {
		return "", fmt.Errorf("task definition %s:%d has no previous revision", m[2], n)
	}
	return m[1] + m[2] + ":" + strconv.Itoa(n-1), nil
}

// Run: deploy → new task definition revision with repo@digest, update-service, wait services-stable; rollback →
// previous revision (or the previous release's digest), wait; undeploy → desired count 0.
func (a AwsEcs) Run(ctx context.Context, req Request, log Logger) error {
	c, err := parseEcs(req.Config)
	if err != nil {
		return err
	}
	ac, err := a.client(c, log)
	if err != nil {
		return err
	}
	if c.DryRun {
		log("system", "dry-run: mutating aws commands are logged, not executed")
	}
	switch req.Mode {
	case ModeDeploy:
		digest, err := imageDigest(req.Artifacts, c.Artifact, c.Image)
		if err != nil {
			return err
		}
		svc, err := ac.describeService(ctx)
		if err != nil {
			return err
		}
		log("system", "current task definition "+svc.TaskDefinition)
		arn, err := a.registerWithImage(ctx, ac, svc.TaskDefinition, c.Image+"@"+digest)
		if err != nil {
			return err
		}
		if err := ac.update(ctx, arn, c.DesiredCount); err != nil {
			return err
		}
		return ac.waitStable(ctx)
	case ModeRollback:
		svc, err := ac.describeService(ctx)
		if err != nil {
			return err
		}
		prevDigest, derr := imageDigest(req.Artifacts, c.Artifact, c.Image)
		if derr == nil {
			prevRef := c.Image + "@" + prevDigest
			if td, err := ac.describeTaskDef(ctx, svc.TaskDefinition); err == nil && containerImage(td, c.Container) == prevRef {
				log("system", "rollback: "+svc.TaskDefinition+" already runs "+prevRef)
				return ac.waitStable(ctx)
			}
			if c.RollbackStrategy == "previous-image" {
				arn, err := a.registerWithImage(ctx, ac, svc.TaskDefinition, prevRef)
				if err != nil {
					return err
				}
				if err := ac.update(ctx, arn, nil); err != nil {
					return err
				}
				return ac.waitStable(ctx)
			}
		} else if c.RollbackStrategy == "previous-image" {
			return fmt.Errorf("rollback (previous-image): %w", derr)
		}
		prev, err := previousRevision(svc.TaskDefinition)
		if err != nil {
			return err
		}
		log("system", "rollback: "+svc.TaskDefinition+" → "+prev)
		if err := ac.update(ctx, prev, nil); err != nil {
			return err
		}
		return ac.waitStable(ctx)
	case ModeUndeploy:
		zero := 0
		return ac.update(ctx, "", &zero)
	default:
		return fmt.Errorf("unknown mode %q", req.Mode)
	}
}

// Status describes the service (read-only): healthy = ACTIVE, one deployment (rollout completed), running = desired.
func (a AwsEcs) Status(ctx context.Context, cfg json.RawMessage, log Logger) (Status, error) {
	c, err := parseEcs(cfg)
	if err != nil {
		return Status{}, err
	}
	ac, err := a.client(c, log)
	if err != nil {
		return Status{}, err
	}
	ac.t.log = func(string, string) {}
	svc, err := ac.describeService(ctx)
	if err != nil {
		return Status{Summary: err.Error(), DryRun: c.DryRun}, nil
	}
	st := Status{Exists: true, Desired: svc.DesiredCount, Ready: svc.RunningCount, DryRun: c.DryRun,
		Detail: map[string]any{"status": svc.Status, "task_definition": svc.TaskDefinition, "pending": svc.PendingCount, "deployments": len(svc.Deployments)}}
	rollout := ""
	for _, d := range svc.Deployments {
		if d.Status == "PRIMARY" {
			rollout = d.RolloutState
		}
	}
	st.Detail["rollout_state"] = rollout
	st.Healthy = svc.Status == "ACTIVE" && svc.DesiredCount > 0 && svc.RunningCount >= svc.DesiredCount && len(svc.Deployments) == 1 && (rollout == "" || rollout == "COMPLETED")
	st.Summary = fmt.Sprintf("%s/%s %s: %d/%d running, %d deployment(s)%s", c.Cluster, c.Service, strings.ToLower(svc.Status), svc.RunningCount, svc.DesiredCount, len(svc.Deployments),
		map[bool]string{true: ", rollout " + strings.ToLower(rollout), false: ""}[rollout != ""])
	return st, nil
}

// Probe: HTTP when a URL is configured, else the service state.
func (a AwsEcs) Probe(ctx context.Context, cfg json.RawMessage, chk Check) ProbeResult {
	if chk.URL != "" {
		return httpProbe(ctx, a.HTTP, chk)
	}
	t0 := time.Now()
	r := statusProbe(a.Status(ctx, cfg, nil))
	r.LatencyMs = float64(time.Since(t0).Microseconds()) / 1000
	return r
}
