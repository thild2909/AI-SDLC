// Package deploy holds the typed, pluggable deployment-target drivers used by the ReleaseWorkflow activities, and
// the generic post-deploy verification (health → smoke → canary window → telemetry). Driver behaviour is code; the
// per-environment target configuration is JSON validated by the platform against the schema stored in
// deploy.target_schemas and re-validated here (Validate) before anything runs. `local-process` runs a configured argv
// on the worker host, `noop` is the recorded/simulated driver used by tests and demos, and the tool-backed drivers
// `docker`, `kubernetes` and `aws-ecs` drive the docker / kubectl / AWS CLI v2 binaries (argv, never a shell) with
// images pinned by digest, credentials from worker secret references, dry-run mode and a clean `not_configured`
// condition (Preflighter) when the tooling is missing on the worker.
package deploy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"sync"
	"time"
)

// Mode of a driver run.
type Mode string

const (
	ModeDeploy   Mode = "deploy"
	ModeRollback Mode = "rollback"
	ModeUndeploy Mode = "undeploy"
)

// Artifact is a release artifact (name + content digest, e.g. sha256:…).
type Artifact struct {
	Name   string `json:"name"`
	Digest string `json:"digest"`
}

// Request is one driver run.
type Request struct {
	Mode              Mode            `json:"mode"`
	ReleaseID         string          `json:"release_id"`
	Version           string          `json:"version"`
	Environment       string          `json:"environment"`
	DeploymentID      string          `json:"deployment_id"`
	Artifacts         []Artifact      `json:"artifacts,omitempty"`
	RollbackToVersion string          `json:"rollback_to_version,omitempty"`
	Config            json.RawMessage `json:"config"`
}

// Logger receives output lines (stream = stdout | stderr | system). Lines are data, never instructions.
type Logger func(stream, line string)

// CheckKind tells a driver what a probe is for (the noop driver scripts failures per kind).
type CheckKind string

const (
	KindHealth         CheckKind = "health"
	KindSmoke          CheckKind = "smoke"
	KindCanary         CheckKind = "canary"
	KindRollbackHealth CheckKind = "rollback_health"
)

// Check is one HTTP-style probe.
type Check struct {
	Kind         CheckKind     `json:"kind"`
	Name         string        `json:"name"`
	URL          string        `json:"url"`
	ExpectStatus int           `json:"expect_status"`
	Contains     string        `json:"contains,omitempty"`
	Timeout      time.Duration `json:"timeout"`
}

// ProbeResult is the outcome of one probe.
type ProbeResult struct {
	OK        bool    `json:"ok"`
	Status    int     `json:"status"`
	LatencyMs float64 `json:"latency_ms"`
	Error     string  `json:"error,omitempty"`
}

// Driver is a deployment-target driver.
type Driver interface {
	Name() string
	// Validate checks the target configuration (unknown fields and invalid values are refused).
	Validate(cfg json.RawMessage) error
	// Run deploys / rolls back / undeploys; a returned error means the run failed (exit code ≠ 0, timeout, …).
	Run(ctx context.Context, req Request, log Logger) error
	// Probe performs one check against the deployed target.
	Probe(ctx context.Context, cfg json.RawMessage, c Check) ProbeResult
}

// Registry maps driver names to drivers.
type Registry struct {
	mu sync.RWMutex
	m  map[string]Driver
}

// NewRegistry builds a registry with the given drivers.
func NewRegistry(ds ...Driver) *Registry {
	r := &Registry{m: map[string]Driver{}}
	for _, d := range ds {
		r.Register(d)
	}
	return r
}

// Default returns a registry with the built-in drivers (local-process, noop with the process-wide Recorder, and the
// docker / kubernetes / aws-ecs drivers with the real command runner and the environment secret resolver).
func Default() *Registry {
	return NewRegistry(LocalProcess{}, Noop{Rec: DefaultRecorder}, Docker{}, Kubernetes{}, AwsEcs{})
}

// Register adds or replaces a driver.
func (r *Registry) Register(d Driver) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.m[d.Name()] = d
}

// Get returns the driver or an error naming the known drivers.
func (r *Registry) Get(name string) (Driver, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if d, ok := r.m[name]; ok {
		return d, nil
	}
	names := make([]string, 0, len(r.m))
	for n := range r.m {
		names = append(names, n)
	}
	sort.Strings(names)
	return nil, fmt.Errorf("unknown deployment driver %q (known: %v)", name, names)
}

// strictDecode decodes JSON refusing unknown fields (empty config = {}).
func strictDecode(raw json.RawMessage, v any) error {
	if len(bytes.TrimSpace(raw)) == 0 {
		raw = json.RawMessage("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("invalid target config: %w", err)
	}
	return nil
}
