package browserqa

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	imgpng "image/png"
	"io"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/visual"
)

func solidPNG(t *testing.T, c color.NRGBA) []byte {
	t.Helper()
	m := image.NewNRGBA(image.Rect(0, 0, 40, 30))
	for y := 0; y < 30; y++ {
		for x := 0; x < 40; x++ {
			m.SetNRGBA(x, y, c)
		}
	}
	var b bytes.Buffer
	_ = imgpng.Encode(&b, m)
	return b.Bytes()
}

// runnerShot returns one real PNG (and a fake trace when asked) for every viewport.
func runnerShot(t *testing.T, shot []byte, seen *job) sandbox.FakeExecFunc {
	return func(_ []string, o sandbox.ExecOptions) sandbox.ExecResult {
		b, _ := io.ReadAll(o.Stdin)
		var j job
		_ = json.Unmarshal(b, &j)
		if seen != nil {
			*seen = j
		}
		var rs []map[string]any
		for _, vp := range j.Viewports {
			r := map[string]any{"viewport": vp, "passed": true, "failures": []string{}, "consoleErrors": []string{}, "screenshot": base64.StdEncoding.EncodeToString(shot)}
			if j.Trace {
				r["trace"] = base64.StdEncoding.EncodeToString([]byte("PK\x03\x04trace"))
			}
			rs = append(rs, r)
		}
		line, _ := json.Marshal(map[string]any{"results": rs})
		_, _ = o.Stdout.Write([]byte(ResultMarker + string(line) + "\n"))
		return sandbox.ExecResult{}
	}
}

func TestBrowserQAVisualRegressionAndTrace(t *testing.T) {
	white, black := solidPNG(t, color.NRGBA{255, 255, 255, 255}), solidPNG(t, color.NRGBA{0, 0, 0, 255})
	baselines := visual.FSStore{Root: t.TempDir()}
	ev := &clients.FakeEvidence{}
	run := func(shot []byte, spec *VisualSpec, trace bool) ([]Result, *job) {
		d := sandbox.NewFakeDriver()
		var j job
		d.Respond = runnerShot(t, shot, &j)
		r := newRunner(d, &EvidenceStore{Evidence: ev}, 1)
		r.Baselines = baselines
		res, err := r.Run(context.Background(), Request{URL: "https://preview.acme.dev/", TenantID: "t_acme", TaskID: "t_1", Viewports: []int{390},
			TimeoutMs: 30000, Visual: spec, Trace: trace})
		if err != nil {
			t.Fatal(err)
		}
		return res, &j
	}
	spec := &VisualSpec{BaselineKey: "product-card", CheckID: "visual", Threshold: 0.005, UpdateBaseline: true}
	// first run: baseline created, not a pass (not_run), the viewport itself still passes its own checks
	res, j := run(white, spec, true)
	if v := res[0].VisualDiff; v == nil || v.Status != visual.StatusBaselineCreated || v.Passed != nil || !res[0].Passed {
		t.Fatalf("%+v", res[0])
	}
	if !j.Trace || j.MaxTraceBytes == 0 || res[0].TraceRef == "" || res[0].VisualRef == "" {
		t.Fatalf("trace/visual refs: %+v job %+v", res[0], j)
	}
	// identical rerun passes
	res, _ = run(white, spec, false)
	if v := res[0].VisualDiff; v.Status != visual.StatusPassed || v.Passed == nil || !*v.Passed || !res[0].Passed || res[0].TraceRef != "" {
		t.Fatalf("%+v", res[0])
	}
	// regression fails the viewport
	res, _ = run(black, spec, false)
	if v := res[0].VisualDiff; v.Status != visual.StatusFailed || *v.Passed || res[0].Passed || len(res[0].Failures) != 1 {
		t.Fatalf("%+v", res[0])
	}
	// evidence: visual_diff records with the grader-facing fields
	var kinds []string
	var last map[string]any
	for _, rec := range ev.Records {
		m := rec.AsMap()
		kinds = append(kinds, m["kind"].(string))
		if m["kind"] == "visual_diff" {
			last = m["data"].(map[string]any)
		}
	}
	if last == nil || last["check_id"] != "visual" || last["status"] != "failed" || last["passed"] != false || last["attestation_id"] == "" {
		t.Fatalf("kinds %v last %v", kinds, last)
	}
	// no baseline store ⇒ not_run, never passed
	d := sandbox.NewFakeDriver()
	d.Respond = runnerShot(t, white, nil)
	r := newRunner(d, nil, 1)
	res2, err := r.Run(context.Background(), Request{URL: "https://preview.acme.dev/", TenantID: "t_acme", Viewports: []int{390}, TimeoutMs: 30000, Visual: spec})
	if err != nil || res2[0].VisualDiff.Passed != nil || res2[0].VisualDiff.Status != visual.StatusNotRun {
		t.Fatalf("%+v %v", res2[0], err)
	}
	// invalid visual spec ⇒ BAD_INPUT
	if _, err := r.Run(context.Background(), Request{URL: "https://preview.acme.dev/", TenantID: "t_acme", TimeoutMs: 30000,
		Visual: &VisualSpec{BaselineKey: "../x"}}); err == nil {
		t.Fatal("bad baseline key accepted")
	}
}
