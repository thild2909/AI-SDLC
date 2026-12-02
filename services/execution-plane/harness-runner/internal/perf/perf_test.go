package perf

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// k6 --summary-export shape (trimmed real output).
const summaryExport = `{"root_group":{"name":"","path":"","id":"d41d8cd98f00b204e9800998ecf8427e","groups":{},"checks":{}},
"metrics":{
 "http_req_duration":{"avg":120.5,"min":80.1,"med":110.2,"max":900.3,"p(90)":180.7,"p(95)":240.9,"p(99)":610.0,"thresholds":{"p(95)<500":false}},
 "http_req_failed":{"passes":3,"fails":297,"value":0.01},
 "http_reqs":{"count":300,"rate":9.98},
 "checks":{"passes":299,"fails":1,"value":0.9966},
 "iterations":{"count":300,"rate":9.98}}}`

// handleSummary(data) shape (k6 ≥ 0.30, JSON output of the end-of-test summary).
const handleSummaryShape = `{"metrics":{
 "http_req_duration":{"type":"trend","contains":"time","values":{"avg":50,"min":10,"med":45,"max":300,"p(90)":90,"p(95)":700}},
 "http_req_failed":{"type":"rate","contains":"default","values":{"rate":0.2,"passes":20,"fails":80}},
 "http_reqs":{"type":"counter","contains":"default","values":{"count":100,"rate":3.3}}}}`

func TestParseSummaryShapes(t *testing.T) {
	m, err := ParseSummary([]byte(summaryExport))
	if err != nil {
		t.Fatal(err)
	}
	if m.Requests != 300 || m.P95Ms != 240.9 || m.P99Ms == nil || *m.P99Ms != 610 || m.ErrorRate != 0.01 || m.Checks == nil || m.RPS != 9.98 {
		t.Fatalf("%+v", m)
	}
	m, err = ParseSummary([]byte(handleSummaryShape))
	if err != nil || m.Requests != 100 || m.P95Ms != 700 || m.ErrorRate != 0.2 || m.P99Ms != nil {
		t.Fatalf("%+v %v", m, err)
	}
	for _, bad := range []string{"nope", `{"metrics":{}}`, `{"metrics":{"iterations":{"count":1}}}`} {
		if _, err := ParseSummary([]byte(bad)); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

func TestEvaluate(t *testing.T) {
	m, _ := ParseSummary([]byte(summaryExport))
	s := Spec{CheckID: "perf", Script: "perf/load.js", P95Ms: 500, MaxErrorRate: 0.02}
	if err := s.Validate(); err != nil {
		t.Fatal(err)
	}
	r := Evaluate(s, m, 0)
	if r.Passed == nil || !*r.Passed || r.Status != "passed" || r.Thresholds["p95_ms"] != 500 {
		t.Fatalf("%+v", r)
	}
	s.P95Ms, s.MaxErrorRate, s.P99Ms = 200, 0.005, 500
	r = Evaluate(s, m, 99)
	if r.Passed == nil || *r.Passed || len(r.Violations) != 3 || !strings.Contains(r.Message, "p95 240.9ms > 200.0ms") {
		t.Fatalf("%+v", r)
	}
	// zero requests ⇒ not_run, never passed
	if r := Evaluate(s, Metrics{}, 0); r.Passed != nil || r.Status != "not_run" {
		t.Fatalf("%+v", r)
	}
	// p99 asked but absent ⇒ not_run
	m2, _ := ParseSummary([]byte(handleSummaryShape))
	if r := Evaluate(Spec{CheckID: "p", Script: "a.js", P99Ms: 100, MinRequests: 1}, m2, 0); r.Passed != nil {
		t.Fatalf("%+v", r)
	}
}

func TestParseSpecValidation(t *testing.T) {
	var entry any
	_ = json.Unmarshal([]byte(`{"kind":"perf","script":"perf/checkout.js","p95_ms":500,"max_error_rate":0.01,"vus":10,"duration":"30s"}`), &entry)
	s, ok, err := ParseSpec("perf:checkout", entry)
	if !ok || err != nil || s.CheckID != "perf:checkout" || s.MinRequests != 1 {
		t.Fatal(s, ok, err)
	}
	if strings.Join(s.Argv(), " ") != "k6 run --quiet --no-color --summary-export /tmp/msn-perf-summary.json --summary-trend-stats avg,min,med,max,p(90),p(95),p(99) --vus 10 --duration 30s -- perf/checkout.js" {
		t.Fatal(s.Argv())
	}
	if _, ok, _ := ParseSpec("lint", "npx eslint ."); ok {
		t.Fatal("string entry is not a perf check")
	}
	for _, bad := range []string{
		`{"kind":"perf","script":"../etc/passwd.js","p95_ms":1}`,
		`{"kind":"perf","script":"/abs/x.js","p95_ms":1}`,
		`{"kind":"perf","script":"x.sh","p95_ms":1}`,
		`{"kind":"perf","script":"x.js"}`,
		`{"kind":"perf","script":"x.js","p95_ms":1,"vus":100000}`,
		`{"kind":"perf","script":"x.js","p95_ms":1,"duration":"10h"}`,
		`{"kind":"perf","script":"x.js","p95_ms":1,"max_error_rate":2}`,
		`{"kind":"perf","script":"x.js; rm -rf /","p95_ms":1}`,
	} {
		_ = json.Unmarshal([]byte(bad), &entry)
		if _, _, err := ParseSpec("perf", entry); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

type fakeExec struct {
	argv    [][]string
	k6Exit  int
	summary string
	err     error
}

func (f *fakeExec) Exec(_ context.Context, _ string, argv []string, o sandbox.ExecOptions) (sandbox.ExecResult, error) {
	f.argv = append(f.argv, argv)
	if f.err != nil {
		return sandbox.ExecResult{}, f.err
	}
	if argv[0] == "k6" {
		return sandbox.ExecResult{ExitCode: f.k6Exit}, nil
	}
	if f.summary == "" {
		return sandbox.ExecResult{ExitCode: 1}, nil
	}
	_, _ = o.Stdout.Write([]byte(f.summary))
	return sandbox.ExecResult{}, nil
}

func TestRunInSandbox(t *testing.T) {
	s := Spec{CheckID: "perf", Script: "perf/load.js", P95Ms: 200, MaxErrorRate: 0.05}
	// k6 exit 99 (own thresholds crossed) still yields an evaluated failure
	f := &fakeExec{k6Exit: 99, summary: summaryExport}
	r := Run(context.Background(), f, "sbx_1", s, time.Minute)
	if r.Passed == nil || *r.Passed || r.K6Exit != 99 || len(f.argv) != 2 || f.argv[1][0] != "cat" {
		t.Fatalf("%+v %v", r, f.argv)
	}
	ev := r.Evidence("t_1", time.Unix(0, 0))
	if ev["kind"] != "perf" || ev["data"].(map[string]any)["status"] != "failed" {
		t.Fatal(ev)
	}
	// k6 crashed / no summary / exec refused ⇒ not_run
	for _, f := range []*fakeExec{{k6Exit: 107}, {k6Exit: 0}, {err: context.DeadlineExceeded}} {
		if r := Run(context.Background(), f, "sbx_1", s, time.Minute); r.Passed != nil || r.Status != "not_run" {
			t.Fatalf("%+v", r)
		}
	}
	// pass
	f = &fakeExec{summary: summaryExport}
	s.P95Ms = 500
	if r := Run(context.Background(), f, "sbx_1", s, time.Minute); r.Passed == nil || !*r.Passed {
		t.Fatalf("%+v", r)
	}
}
