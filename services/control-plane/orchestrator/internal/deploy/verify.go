package deploy

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"time"
)

// SmokeCheck is one configured smoke check.
type SmokeCheck struct {
	Name         string `json:"name"`
	URL          string `json:"url"`
	ExpectStatus int    `json:"expectStatus,omitempty"`
	Contains     string `json:"contains,omitempty"`
}

// CanaryConfig is the post-deploy observation window.
type CanaryConfig struct {
	WindowSec       int     `json:"windowSec"`
	IntervalSec     int     `json:"intervalSec,omitempty"`
	MinSuccessRatio float64 `json:"minSuccessRatio,omitempty"`
	MaxP95Ms        float64 `json:"maxP95Ms,omitempty"`
}

// VerifyFields are the verification settings shared by every driver config (embedded in each driver's config).
type VerifyFields struct {
	HealthURL         string        `json:"healthUrl,omitempty"`
	ExpectStatus      int           `json:"expectStatus,omitempty"`
	HealthTimeoutSec  int           `json:"healthTimeoutSec,omitempty"`
	HealthIntervalSec int           `json:"healthIntervalSec,omitempty"`
	Smoke             []SmokeCheck  `json:"smoke,omitempty"`
	Canary            *CanaryConfig `json:"canary,omitempty"`
}

// Defaults fills zero values.
func (v VerifyFields) Defaults() VerifyFields {
	if v.ExpectStatus == 0 {
		v.ExpectStatus = 200
	}
	if v.HealthTimeoutSec <= 0 {
		v.HealthTimeoutSec = 60
	}
	if v.HealthIntervalSec <= 0 {
		v.HealthIntervalSec = 2
	}
	c := CanaryConfig{WindowSec: 30, IntervalSec: 5, MinSuccessRatio: 0.95, MaxP95Ms: 2000}
	if v.Canary != nil {
		c.WindowSec = v.Canary.WindowSec
		if v.Canary.IntervalSec > 0 {
			c.IntervalSec = v.Canary.IntervalSec
		}
		if v.Canary.MinSuccessRatio > 0 {
			c.MinSuccessRatio = v.Canary.MinSuccessRatio
		}
		if v.Canary.MaxP95Ms > 0 {
			c.MaxP95Ms = v.Canary.MaxP95Ms
		}
	}
	v.Canary = &c
	for i := range v.Smoke {
		if v.Smoke[i].ExpectStatus == 0 {
			v.Smoke[i].ExpectStatus = 200
		}
	}
	return v
}

func (v VerifyFields) validate() error {
	if v.ExpectStatus != 0 && (v.ExpectStatus < 100 || v.ExpectStatus > 599) {
		return fmt.Errorf("expectStatus must be an HTTP status")
	}
	if v.HealthTimeoutSec < 0 || v.HealthIntervalSec < 0 {
		return fmt.Errorf("health timeouts must be ≥ 0")
	}
	for i, s := range v.Smoke {
		if s.Name == "" {
			return fmt.Errorf("smoke[%d].name is required", i)
		}
	}
	if c := v.Canary; c != nil {
		if c.WindowSec < 0 || c.IntervalSec < 0 || c.MaxP95Ms < 0 {
			return fmt.Errorf("canary values must be ≥ 0")
		}
		if c.MinSuccessRatio < 0 || c.MinSuccessRatio > 1 {
			return fmt.Errorf("canary.minSuccessRatio must be in [0,1]")
		}
	}
	return nil
}

// Evidence kinds produced by Verify (recorded by the platform as typed production evidence).
const (
	EvidenceSmoke     = "smoke"
	EvidenceCanary    = "canary"
	EvidenceTelemetry = "telemetry"
)

// KindResult is the verification result of one evidence kind. NotRun results are never recorded as passes.
type KindResult struct {
	Kind         string         `json:"kind"`
	Passed       bool           `json:"passed"`
	NotRun       bool           `json:"not_run,omitempty"`
	Examined     int            `json:"examined"`
	Total        int            `json:"total"`
	Observations map[string]any `json:"observations,omitempty"`
	Summary      string         `json:"summary"`
}

// Report is the whole verification.
type Report struct {
	Healthy bool         `json:"healthy"`
	Kinds   []KindResult `json:"kinds"`
}

// Passed: healthy and every kind that ran passed (and at least smoke ran).
func (r Report) Passed() bool {
	if !r.Healthy {
		return false
	}
	ran := 0
	for _, k := range r.Kinds {
		if k.NotRun {
			continue
		}
		ran++
		if !k.Passed {
			return false
		}
	}
	return ran > 0
}

// FailureSummary lists the failed kinds.
func (r Report) FailureSummary() string {
	out := ""
	for _, k := range r.Kinds {
		if !k.Passed {
			if out != "" {
				out += "; "
			}
			out += k.Kind + ": " + k.Summary
		}
	}
	return out
}

// Verifier runs the verification; Sleep and Heartbeat are injectable (tests).
type Verifier struct {
	Sleep     func(ctx context.Context, d time.Duration) error
	Heartbeat func(details any)
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// ParseVerify reads the shared verification fields from any driver config (lenient: driver fields are ignored).
func ParseVerify(cfg json.RawMessage) (VerifyFields, error) {
	var v VerifyFields
	if len(cfg) > 0 {
		if err := json.Unmarshal(cfg, &v); err != nil {
			return v, fmt.Errorf("invalid target config: %w", err)
		}
	}
	return v.Defaults(), nil
}

// WaitHealthy polls the health check until it passes or the health timeout elapses.
func (vf Verifier) WaitHealthy(ctx context.Context, d Driver, cfg json.RawMessage, kind CheckKind) (bool, []ProbeResult, error) {
	v, err := ParseVerify(cfg)
	if err != nil {
		return false, nil, err
	}
	sleep := vf.Sleep
	if sleep == nil {
		sleep = sleepCtx
	}
	var probes []ProbeResult
	deadline := time.Duration(v.HealthTimeoutSec) * time.Second
	var waited time.Duration
	for {
		p := d.Probe(ctx, cfg, Check{Kind: kind, Name: "health", URL: v.HealthURL, ExpectStatus: v.ExpectStatus, Timeout: 5 * time.Second})
		probes = append(probes, p)
		vf.beat(map[string]any{"phase": string(kind), "probes": len(probes)})
		if p.OK {
			return true, probes, nil
		}
		step := time.Duration(v.HealthIntervalSec) * time.Second
		if waited+step > deadline {
			return false, probes, nil
		}
		if err := sleep(ctx, step); err != nil {
			return false, probes, err
		}
		waited += step
	}
}

func (vf Verifier) beat(d any) {
	if vf.Heartbeat != nil {
		vf.Heartbeat(d)
	}
}

// Verify: wait for health → smoke checks → canary window sampling → telemetry statistics.
func (vf Verifier) Verify(ctx context.Context, d Driver, cfg json.RawMessage) (Report, error) {
	v, err := ParseVerify(cfg)
	if err != nil {
		return Report{}, err
	}
	sleep := vf.Sleep
	if sleep == nil {
		sleep = sleepCtx
	}
	healthy, hp, err := vf.WaitHealthy(ctx, d, cfg, KindHealth)
	if err != nil {
		return Report{}, err
	}
	rep := Report{Healthy: healthy}
	if !healthy {
		last := hp[len(hp)-1]
		rep.Kinds = []KindResult{
			{Kind: EvidenceSmoke, Passed: false, Examined: len(hp), Total: len(hp), Observations: map[string]any{"health_probes": len(hp), "last_status": last.Status, "last_error": last.Error},
				Summary: fmt.Sprintf("target never became healthy within %ds (%d probes, last: %s)", v.HealthTimeoutSec, len(hp), describe(last))},
			{Kind: EvidenceCanary, NotRun: true, Summary: "not run: target unhealthy"},
			{Kind: EvidenceTelemetry, NotRun: true, Summary: "not run: target unhealthy"},
		}
		return rep, nil
	}

	// ---- smoke
	checks := v.Smoke
	if len(checks) == 0 {
		checks = []SmokeCheck{{Name: "health", URL: v.HealthURL, ExpectStatus: v.ExpectStatus}}
	}
	var samples []ProbeResult
	smokeOK, failed := 0, []string{}
	perCheck := []any{}
	for _, c := range checks {
		p := d.Probe(ctx, cfg, Check{Kind: KindSmoke, Name: c.Name, URL: c.URL, ExpectStatus: c.ExpectStatus, Contains: c.Contains, Timeout: 10 * time.Second})
		samples = append(samples, p)
		perCheck = append(perCheck, map[string]any{"name": c.Name, "ok": p.OK, "status": p.Status, "latency_ms": round(p.LatencyMs), "error": p.Error})
		if p.OK {
			smokeOK++
		} else {
			failed = append(failed, c.Name+" ("+describe(p)+")")
		}
	}
	vf.beat(map[string]any{"phase": "smoke", "checks": len(checks)})
	smoke := KindResult{Kind: EvidenceSmoke, Passed: smokeOK == len(checks), Examined: len(checks), Total: len(checks), Observations: map[string]any{"checks": perCheck}}
	if smoke.Passed {
		smoke.Summary = fmt.Sprintf("%d/%d smoke checks passed", smokeOK, len(checks))
	} else {
		smoke.Summary = fmt.Sprintf("%d/%d smoke checks failed: %v", len(failed), len(checks), failed)
	}
	rep.Kinds = append(rep.Kinds, smoke)

	// ---- canary window
	c := *v.Canary
	n := 1
	if c.WindowSec > 0 && c.IntervalSec > 0 {
		n = c.WindowSec / c.IntervalSec
		if n < 1 {
			n = 1
		}
	}
	var canary []ProbeResult
	for i := 0; i < n; i++ {
		if i > 0 {
			if err := sleep(ctx, time.Duration(c.IntervalSec)*time.Second); err != nil {
				return rep, err
			}
		}
		p := d.Probe(ctx, cfg, Check{Kind: KindCanary, Name: "canary", URL: v.HealthURL, ExpectStatus: v.ExpectStatus, Timeout: 5 * time.Second})
		canary = append(canary, p)
		vf.beat(map[string]any{"phase": "canary", "sample": i + 1, "of": n})
	}
	cs := stats(canary)
	cr := KindResult{Kind: EvidenceCanary, Examined: len(canary), Total: n, Observations: cs.m(), Passed: cs.successRatio >= c.MinSuccessRatio && cs.p95 <= c.MaxP95Ms}
	cr.Observations["min_success_ratio"], cr.Observations["max_p95_ms"], cr.Observations["window_sec"] = c.MinSuccessRatio, c.MaxP95Ms, c.WindowSec
	cr.Summary = fmt.Sprintf("canary %d samples over %ds: success %.2f (min %.2f), p95 %.0fms (max %.0fms)", len(canary), c.WindowSec, cs.successRatio, c.MinSuccessRatio, cs.p95, c.MaxP95Ms)
	rep.Kinds = append(rep.Kinds, cr)

	// ---- telemetry (every request observed once the target reported healthy; warm-up probes are reported apart)
	all := append(append([]ProbeResult{}, samples...), canary...)
	ts := stats(all)
	tr := KindResult{Kind: EvidenceTelemetry, Examined: len(all), Total: len(all), Observations: ts.m(), Passed: ts.errorRate <= 1-c.MinSuccessRatio+1e-9 && ts.p95 <= c.MaxP95Ms}
	tr.Observations["warmup_probes"] = len(hp)
	tr.Summary = fmt.Sprintf("telemetry %d requests: error rate %.3f, p50 %.0fms, p95 %.0fms (after %d warm-up health probes)", len(all), ts.errorRate, ts.p50, ts.p95, len(hp))
	rep.Kinds = append(rep.Kinds, tr)
	return rep, nil
}

type stat struct{ successRatio, errorRate, p50, p95, max float64 }

func (s stat) m() map[string]any {
	return map[string]any{"success_ratio": round(s.successRatio), "error_rate": round(s.errorRate), "p50_ms": round(s.p50), "p95_ms": round(s.p95), "max_ms": round(s.max)}
}

func stats(ps []ProbeResult) stat {
	if len(ps) == 0 {
		return stat{}
	}
	ok := 0
	lat := make([]float64, 0, len(ps))
	for _, p := range ps {
		if p.OK {
			ok++
		}
		lat = append(lat, p.LatencyMs)
	}
	sort.Float64s(lat)
	pct := func(q float64) float64 {
		i := int(math.Ceil(q*float64(len(lat)))) - 1
		if i < 0 {
			i = 0
		}
		return lat[i]
	}
	r := float64(ok) / float64(len(ps))
	return stat{successRatio: r, errorRate: 1 - r, p50: pct(0.5), p95: pct(0.95), max: lat[len(lat)-1]}
}

func round(f float64) float64 { return math.Round(f*1000) / 1000 }

func describe(p ProbeResult) string {
	if p.Error != "" {
		return p.Error
	}
	return fmt.Sprintf("HTTP %d", p.Status)
}
