package deploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
)

// Noop outcomes (scripted failures).
const (
	OutcomeSucceed      = "succeed"
	OutcomeFailDeploy   = "fail_deploy"
	OutcomeFailHealth   = "fail_health"
	OutcomeFailSmoke    = "fail_smoke"
	OutcomeFailCanary   = "fail_canary"
	OutcomeFailRollback = "fail_rollback"
)

// NoopConfig is the `noop` (recorded) target configuration.
type NoopConfig struct {
	Outcome  string `json:"outcome,omitempty"`
	LogLines int    `json:"logLines,omitempty"`
	VerifyFields
}

// Call is one recorded driver interaction.
type Call struct {
	Op           string    `json:"op"` // run | probe
	Mode         Mode      `json:"mode,omitempty"`
	DeploymentID string    `json:"deployment_id,omitempty"`
	Version      string    `json:"version,omitempty"`
	Kind         CheckKind `json:"kind,omitempty"`
	Check        string    `json:"check,omitempty"`
	OK           bool      `json:"ok"`
}

// Recorder keeps every call of the noop driver (process-wide; tests inspect and reset it).
type Recorder struct {
	mu    sync.Mutex
	calls []Call
}

// DefaultRecorder is used by deploy.Default().
var DefaultRecorder = &Recorder{}

func (r *Recorder) add(c Call) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, c)
}

// Calls returns a copy of the recorded calls.
func (r *Recorder) Calls() []Call {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Call{}, r.calls...)
}

// Runs returns the recorded runs (optionally only for one deployment id).
func (r *Recorder) Runs(deploymentID string) []Call {
	var out []Call
	for _, c := range r.Calls() {
		if c.Op == "run" && (deploymentID == "" || c.DeploymentID == deploymentID) {
			out = append(out, c)
		}
	}
	return out
}

// Reset clears the recorder.
func (r *Recorder) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = nil
}

// Noop simulates a target: never executes anything and never touches the network.
type Noop struct{ Rec *Recorder }

func (Noop) Name() string { return "noop" }

func parseNoop(raw json.RawMessage) (NoopConfig, error) {
	var c NoopConfig
	if err := strictDecode(raw, &c); err != nil {
		return c, err
	}
	switch c.Outcome {
	case "":
		c.Outcome = OutcomeSucceed
	case OutcomeSucceed, OutcomeFailDeploy, OutcomeFailHealth, OutcomeFailSmoke, OutcomeFailCanary, OutcomeFailRollback:
	default:
		return c, fmt.Errorf("invalid target config: unknown outcome %q", c.Outcome)
	}
	if c.LogLines < 0 || c.LogLines > 10000 {
		return c, errors.New("invalid target config: logLines must be in [0,10000]")
	}
	if c.LogLines == 0 {
		c.LogLines = 3
	}
	if err := c.VerifyFields.validate(); err != nil {
		return c, fmt.Errorf("invalid target config: %w", err)
	}
	return c, nil
}

func (Noop) Validate(cfg json.RawMessage) error { _, err := parseNoop(cfg); return err }

func (n Noop) rec() *Recorder {
	if n.Rec == nil {
		return DefaultRecorder
	}
	return n.Rec
}

func (n Noop) Run(ctx context.Context, req Request, log Logger) error {
	c, err := parseNoop(req.Config)
	if err != nil {
		return err
	}
	fail := (req.Mode == ModeDeploy && c.Outcome == OutcomeFailDeploy) || (req.Mode != ModeDeploy && c.Outcome == OutcomeFailRollback)
	for i := 1; i <= c.LogLines; i++ {
		log("stdout", fmt.Sprintf("[noop] %s %s step %d/%d", req.Mode, req.Version, i, c.LogLines))
	}
	n.rec().add(Call{Op: "run", Mode: req.Mode, DeploymentID: req.DeploymentID, Version: req.Version, OK: !fail})
	if fail {
		log("stderr", fmt.Sprintf("[noop] simulated %s failure", req.Mode))
		return fmt.Errorf("simulated %s failure (noop outcome %s)", req.Mode, c.Outcome)
	}
	return ctx.Err()
}

func (n Noop) Probe(_ context.Context, cfg json.RawMessage, chk Check) ProbeResult {
	c, err := parseNoop(cfg)
	if err != nil {
		return ProbeResult{Error: err.Error()}
	}
	ok := true
	switch {
	case chk.Kind == KindHealth && c.Outcome == OutcomeFailHealth,
		chk.Kind == KindSmoke && c.Outcome == OutcomeFailSmoke,
		chk.Kind == KindCanary && c.Outcome == OutcomeFailCanary,
		chk.Kind == KindRollbackHealth && c.Outcome == OutcomeFailRollback:
		ok = false
	}
	n.rec().add(Call{Op: "probe", Kind: chk.Kind, Check: chk.Name, OK: ok})
	if !ok {
		return ProbeResult{Status: 503, LatencyMs: 5, Error: "simulated failure (HTTP 503)"}
	}
	return ProbeResult{OK: true, Status: 200, LatencyMs: 5}
}
