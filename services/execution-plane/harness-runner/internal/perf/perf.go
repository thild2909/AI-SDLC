// Package perf is the `perf` declared-check kind: a k6 load script run INSIDE the attested sandbox by the harness
// (never by the agent), whose summary is parsed and compared with thresholds (p95/p99 latency, error rate, minimum
// request count / throughput). The result is evidence kind `perf`.
//
// Manifest entry (in .msn/checks*.json, next to plain command checks):
//
//	{"perf": {"kind": "perf", "script": "perf/checkout.js", "p95_ms": 500, "max_error_rate": 0.01,
//	          "vus": 10, "duration": "30s", "min_requests": 100}}
//
// Invariant: a run that produced no summary or no requests is NOT a pass (Passed == nil ⇒ not_run).
package perf

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// Kind is the manifest/evidence kind.
const Kind = "perf"

// Limits.
const (
	MaxVUs         = 500
	MaxDuration    = 15 * time.Minute
	DefaultTimeout = 20 * time.Minute
	summaryPath    = "/tmp/msn-perf-summary.json"
	maxSummary     = 4 << 20
)

// Spec of one perf check. Zero thresholds are not checked, but at least one latency or error-rate threshold is
// required (a perf check that asserts nothing proves nothing).
type Spec struct {
	CheckID      string  `json:"check_id,omitempty"`
	Script       string  `json:"script"`             // workspace-relative k6 script
	P95Ms        float64 `json:"p95_ms,omitempty"`   // http_req_duration p(95) ≤
	P99Ms        float64 `json:"p99_ms,omitempty"`   // http_req_duration p(99) ≤ (script must request p(99) in summaryTrendStats)
	MaxErrorRate float64 `json:"max_error_rate"`     // http_req_failed rate ≤ (0 = no failures allowed)
	MinRequests  int     `json:"min_requests"`       // http_reqs count ≥ (default 1)
	MinRPS       float64 `json:"min_rps,omitempty"`  // http_reqs rate ≥
	VUs          int     `json:"vus,omitempty"`      // overrides the script's options when set
	Duration     string  `json:"duration,omitempty"` // e.g. "30s"
}

var (
	scriptRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_./-]{0,254}\.(js|mjs|ts)$`)
	idRe     = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,128}$`)
)

// ParseSpec reads a manifest entry ({"kind":"perf", …}); ok is false when the entry is not a perf check.
func ParseSpec(id string, entry any) (Spec, bool, error) {
	m, isMap := entry.(map[string]any)
	if !isMap || m["kind"] != Kind {
		return Spec{}, false, nil
	}
	b, _ := json.Marshal(m)
	var s Spec
	dec := json.NewDecoder(bytes.NewReader(b))
	if err := dec.Decode(&s); err != nil {
		return Spec{}, true, fmt.Errorf("perf check %s: %w", id, err)
	}
	if s.CheckID == "" {
		s.CheckID = id
	}
	return s, true, s.Validate()
}

// Validate checks a spec.
func (s *Spec) Validate() error {
	clean := path.Clean(s.Script)
	switch {
	case !idRe.MatchString(s.CheckID):
		return errors.New("perf: invalid check id")
	case !scriptRe.MatchString(s.Script) || clean != s.Script || strings.HasPrefix(clean, "../") || strings.Contains(s.Script, "/../"):
		return fmt.Errorf("perf: script %q must be a workspace-relative .js/.mjs/.ts path", s.Script)
	case s.P95Ms <= 0 && s.P99Ms <= 0 && s.MaxErrorRate <= 0 && s.MinRPS <= 0:
		// MaxErrorRate 0 is a valid assertion only together with a latency threshold
		return errors.New("perf: declare at least one of p95_ms, p99_ms, max_error_rate, min_rps")
	case s.P95Ms < 0 || s.P99Ms < 0 || s.MaxErrorRate < 0 || s.MaxErrorRate > 1 || s.MinRPS < 0 || s.MinRequests < 0:
		return errors.New("perf: thresholds must be non-negative (max_error_rate ≤ 1)")
	case s.VUs < 0 || s.VUs > MaxVUs:
		return fmt.Errorf("perf: vus must be in [1, %d]", MaxVUs)
	}
	if s.Duration != "" {
		d, err := time.ParseDuration(s.Duration)
		if err != nil || d <= 0 || d > MaxDuration {
			return fmt.Errorf("perf: duration must be a Go/k6 duration ≤ %s", MaxDuration)
		}
	}
	if s.MinRequests == 0 {
		s.MinRequests = 1
	}
	return nil
}

// Argv is the k6 command run in the sandbox (workspace cwd).
func (s Spec) Argv() []string {
	a := []string{"k6", "run", "--quiet", "--no-color", "--summary-export", summaryPath, "--summary-trend-stats", "avg,min,med,max,p(90),p(95),p(99)"}
	if s.VUs > 0 {
		a = append(a, "--vus", fmt.Sprint(s.VUs))
	}
	if s.Duration != "" {
		a = append(a, "--duration", s.Duration)
	}
	return append(a, "--", s.Script)
}

// Result of a perf check (evidence kind perf). Passed nil ⇒ not_run.
type Result struct {
	CheckID    string             `json:"check_id"`
	Script     string             `json:"script"`
	Passed     *bool              `json:"passed"`
	Status     string             `json:"status"` // passed | failed | not_run
	Metrics    Metrics            `json:"metrics"`
	Thresholds map[string]float64 `json:"thresholds"`
	Violations []string           `json:"violations,omitempty"`
	K6Exit     int                `json:"k6_exit_code"`
	Message    string             `json:"message,omitempty"`
}

// Metrics extracted from the k6 summary.
type Metrics struct {
	Requests  int      `json:"requests"`
	RPS       float64  `json:"rps"`
	AvgMs     float64  `json:"avg_ms"`
	MedMs     float64  `json:"med_ms"`
	P90Ms     float64  `json:"p90_ms"`
	P95Ms     float64  `json:"p95_ms"`
	P99Ms     *float64 `json:"p99_ms,omitempty"`
	MaxMs     float64  `json:"max_ms"`
	ErrorRate float64  `json:"error_rate"`
	Checks    *float64 `json:"checks_pass_rate,omitempty"`
}

// metric reads either the --summary-export shape ({"p(95)": x}) or the handleSummary shape ({"values": {...}}).
func metric(all map[string]map[string]any, name string) map[string]float64 {
	raw, ok := all[name]
	if !ok {
		return nil
	}
	if v, ok := raw["values"].(map[string]any); ok {
		raw = v
	}
	out := map[string]float64{}
	for k, v := range raw {
		if f, ok := v.(float64); ok && !math.IsNaN(f) && !math.IsInf(f, 0) {
			out[k] = f
		}
	}
	return out
}

// ParseSummary extracts Metrics from k6 summary JSON.
func ParseSummary(raw []byte) (Metrics, error) {
	var doc struct {
		Metrics map[string]map[string]any `json:"metrics"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return Metrics{}, fmt.Errorf("k6 summary is not JSON: %w", err)
	}
	if len(doc.Metrics) == 0 {
		return Metrics{}, errors.New("k6 summary has no metrics")
	}
	var m Metrics
	reqs := metric(doc.Metrics, "http_reqs")
	if reqs == nil {
		return m, errors.New("k6 summary has no http_reqs (the script made no HTTP requests)")
	}
	m.Requests, m.RPS = int(reqs["count"]), reqs["rate"]
	if d := metric(doc.Metrics, "http_req_duration"); d != nil {
		m.AvgMs, m.MedMs, m.P90Ms, m.P95Ms, m.MaxMs = d["avg"], d["med"], d["p(90)"], d["p(95)"], d["max"]
		if v, ok := d["p(99)"]; ok {
			m.P99Ms = &v
		}
	}
	if f := metric(doc.Metrics, "http_req_failed"); f != nil {
		if v, ok := f["value"]; ok {
			m.ErrorRate = v
		} else if v, ok := f["rate"]; ok {
			m.ErrorRate = v
		}
	}
	if c := metric(doc.Metrics, "checks"); c != nil {
		if v, ok := c["value"]; ok {
			m.Checks = &v
		} else if v, ok := c["rate"]; ok {
			m.Checks = &v
		}
	}
	return m, nil
}

// Evaluate compares metrics with the spec thresholds.
func Evaluate(s Spec, m Metrics, k6Exit int) Result {
	r := Result{CheckID: s.CheckID, Script: s.Script, Metrics: m, K6Exit: k6Exit, Status: "not_run",
		Thresholds: map[string]float64{"max_error_rate": s.MaxErrorRate, "min_requests": float64(s.MinRequests)}}
	for k, v := range map[string]float64{"p95_ms": s.P95Ms, "p99_ms": s.P99Ms, "min_rps": s.MinRPS} {
		if v > 0 {
			r.Thresholds[k] = v
		}
	}
	if m.Requests == 0 {
		r.Message = "the script made no HTTP requests"
		return r
	}
	if s.P99Ms > 0 && m.P99Ms == nil {
		r.Message = "p99 threshold declared but the summary has no p(99)"
		return r
	}
	var v []string
	if m.Requests < s.MinRequests {
		v = append(v, fmt.Sprintf("requests %d < min_requests %d", m.Requests, s.MinRequests))
	}
	if s.P95Ms > 0 && m.P95Ms > s.P95Ms {
		v = append(v, fmt.Sprintf("p95 %.1fms > %.1fms", m.P95Ms, s.P95Ms))
	}
	if s.P99Ms > 0 && *m.P99Ms > s.P99Ms {
		v = append(v, fmt.Sprintf("p99 %.1fms > %.1fms", *m.P99Ms, s.P99Ms))
	}
	if m.ErrorRate > s.MaxErrorRate {
		v = append(v, fmt.Sprintf("error rate %.4f > %.4f", m.ErrorRate, s.MaxErrorRate))
	}
	if s.MinRPS > 0 && m.RPS < s.MinRPS {
		v = append(v, fmt.Sprintf("throughput %.2f rps < %.2f", m.RPS, s.MinRPS))
	}
	passed := len(v) == 0
	r.Passed, r.Violations = &passed, v
	if passed {
		r.Status = "passed"
	} else {
		r.Status, r.Message = "failed", strings.Join(v, "; ")
	}
	return r
}

// Execer runs a command in an attested sandbox (sandbox.Manager).
type Execer interface {
	Exec(ctx context.Context, id string, argv []string, o sandbox.ExecOptions) (sandbox.ExecResult, error)
}

type capBuf struct {
	b   bytes.Buffer
	max int
}

func (c *capBuf) Write(p []byte) (int, error) {
	if room := c.max - c.b.Len(); room > 0 {
		if len(p) > room {
			c.b.Write(p[:room])
		} else {
			c.b.Write(p)
		}
	}
	return len(p), nil
}

// Run executes the perf check in the sandbox: k6 run (exit 99 = k6's own thresholds crossed: the summary is still
// evaluated), then reads the summary file. Every failure to produce a summary is not_run.
func Run(ctx context.Context, ex Execer, sandboxID string, s Spec, timeout time.Duration) Result {
	if err := s.Validate(); err != nil {
		return Result{CheckID: s.CheckID, Script: s.Script, Status: "not_run", Message: err.Error()}
	}
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	var so, se capBuf
	so.max, se.max = 64<<10, 64<<10
	res, err := ex.Exec(ctx, sandboxID, s.Argv(), sandbox.ExecOptions{Cwd: "/workspace", Stdout: &so, Stderr: &se, Timeout: timeout})
	notRun := func(msg string) Result {
		return Result{CheckID: s.CheckID, Script: s.Script, Status: "not_run", K6Exit: res.ExitCode, Message: msg}
	}
	if err != nil {
		return notRun("k6 could not run: " + err.Error())
	}
	if res.TimedOut {
		return notRun(fmt.Sprintf("k6 timed out after %s", timeout))
	}
	if res.ExitCode != 0 && res.ExitCode != 99 {
		return notRun(fmt.Sprintf("k6 exited %d: %s", res.ExitCode, tail(se.b.String(), 500)))
	}
	var sum capBuf
	sum.max = maxSummary
	cr, err := ex.Exec(ctx, sandboxID, []string{"cat", summaryPath}, sandbox.ExecOptions{Stdout: &sum, Stderr: io.Discard, Timeout: 30 * time.Second})
	if err != nil || cr.ExitCode != 0 {
		return notRun("k6 wrote no summary")
	}
	m, err := ParseSummary(sum.b.Bytes())
	if err != nil {
		return notRun(err.Error())
	}
	return Evaluate(s, m, res.ExitCode)
}

func tail(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}

// Evidence is the payload recorded through the platform EvidenceService (kind perf).
func (r Result) Evidence(taskID string, at time.Time) map[string]any {
	b, _ := json.Marshal(r)
	var data map[string]any
	_ = json.Unmarshal(b, &data)
	return map[string]any{"kind": Kind, "task_id": taskID, "produced_by": "harness", "data": data, "at": at.UTC().Format(time.RFC3339Nano)}
}
