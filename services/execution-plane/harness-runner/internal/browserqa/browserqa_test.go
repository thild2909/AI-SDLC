package browserqa

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

var img = sandbox.ImageRef{Ref: "registry.msn.internal/browser-qa", Digest: "sha256:" + strings.Repeat("c", 64)}

var png = []byte("\x89PNG\r\n\x1a\nfake-png")

// runnerOK simulates the in-sandbox runner: reads the job from stdin and prints noise + the result line.
func runnerOK(t *testing.T, seen *job) sandbox.FakeExecFunc {
	return func(argv []string, o sandbox.ExecOptions) sandbox.ExecResult {
		if strings.Join(argv, " ") != "node "+RunnerScript {
			t.Errorf("argv %v", argv)
		}
		b, _ := io.ReadAll(o.Stdin)
		var j job
		if err := json.Unmarshal(b, &j); err != nil {
			t.Errorf("job: %v", err)
		}
		if seen != nil {
			*seen = j
		}
		var rs []map[string]any
		for i, vp := range j.Viewports {
			r := map[string]any{"viewport": vp, "passed": true, "failures": []string{}, "a11yViolations": 0, "consoleErrors": []string{},
				"screenshot": base64.StdEncoding.EncodeToString(png)}
			if i == 1 {
				r["passed"], r["failures"], r["a11yViolations"] = false, []string{"a11y serious: color-contrast (3 nodes)"}, 4
				r["consoleErrors"] = []string{strings.Repeat("x", 5000)}
			}
			if i == 2 {
				r["passed"], r["failures"] = true, []string{"step 2 (click): timeout"} // lies about passed
			}
			rs = append(rs, r)
		}
		line, _ := json.Marshal(map[string]any{"results": rs})
		_, _ = o.Stdout.Write([]byte("playwright noise\n" + ResultMarker + string(line) + "\n"))
		return sandbox.ExecResult{}
	}
}

func newRunner(d sandbox.Driver, store ScreenshotStore, conc int) *Runner {
	m := sandbox.NewManager(sandbox.ManagerOptions{Driver: d, Signer: sandbox.HMACSigner("k", []byte("s"))})
	return NewRunner(Runner{M: m, Image: img, PolicyBundleHash: "pb1", ProxyURL: "http://egress-proxy:3128", Store: store}, conc)
}

func post(t *testing.T, h http.Handler, body any, hdr ...string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	b, _ := json.Marshal(body)
	q := httptest.NewRequest(http.MethodPost, "/v1/browser-qa", bytes.NewReader(b))
	if len(hdr) == 2 {
		q.Header.Set(hdr[0], hdr[1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, q)
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w, out
}

func baseReq() map[string]any {
	return map[string]any{"url": "https://preview-42.apps.example.com/login", "tenantId": "t_acme", "taskId": "t_101", "timeoutMs": 180000,
		"viewports": []int{390, 768, 1440}, "a11y": true,
		"steps": []map[string]any{{"action": "fill", "selector": "#email", "value": "a@b.c"}, {"action": "click", "selector": "button[type=submit]"},
			{"action": "expect_text", "value": "Welcome"}}}
}

func TestBrowserQASuccess(t *testing.T) {
	d := sandbox.NewFakeDriver()
	var j job
	d.Respond = runnerOK(t, &j)
	ev := &clients.FakeEvidence{}
	r := newRunner(d, &EvidenceStore{Evidence: ev}, 2)
	w, out := post(t, Handler(r, ""), baseReq())
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	var resp Response
	_ = json.Unmarshal(w.Body.Bytes(), &resp)
	if len(resp.Results) != 3 {
		t.Fatal(out)
	}
	if !resp.Results[0].Passed || resp.Results[0].ScreenshotRef != "evidence:ev_1" || *resp.Results[0].A11yViolations != 0 {
		t.Fatalf("%+v", resp.Results[0])
	}
	if resp.Results[1].Passed || *resp.Results[1].A11yViolations != 4 || len(resp.Results[1].ConsoleErrors[0]) > maxTextLen+5 {
		t.Fatalf("%+v", resp.Results[1])
	}
	if resp.Results[2].Passed {
		t.Fatal("passed must be recomputed from failures")
	}
	// job: egress restricted to the target host, budget below the request timeout
	if len(j.AllowedHosts) != 1 || j.AllowedHosts[0] != "preview-42.apps.example.com" || j.TimeoutMs <= 0 || j.TimeoutMs >= 180000 || !j.A11y || len(j.Steps) != 3 {
		t.Fatalf("%+v", j)
	}
	// attested browser-qa sandbox with egress bound to the host, destroyed afterwards
	c := d.Created[0]
	if c.Profile.ID != sandbox.BrowserQA || c.Image != img || c.TenantID != "t_acme" || c.ProxyURL == "" {
		t.Fatalf("%+v", c)
	}
	if len(d.Destroyed) != 1 {
		t.Fatal("sandbox not destroyed")
	}
	rec := ev.Records[0].AsMap()
	data := rec["data"].(map[string]any)
	if rec["kind"] != "browser_qa_screenshot" || data["png_base64"] == "" || data["attestation_id"] == "" || data["viewport"].(float64) != 390 {
		t.Fatal(rec)
	}
}

func TestBrowserQAScreenshotRefWithoutStore(t *testing.T) {
	d := sandbox.NewFakeDriver()
	d.Respond = runnerOK(t, nil)
	res, err := newRunner(d, nil, 1).Run(context.Background(), Request{URL: "http://preview.local:8080/", TenantID: "t1", Viewports: []int{390}, TimeoutMs: 30000})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(res[0].ScreenshotRef, "sha256:") || len(res[0].ScreenshotRef) != 7+64 {
		t.Fatal(res[0].ScreenshotRef)
	}
}

type observeFails struct{ *sandbox.FakeDriver }

func (observeFails) ObserveRuntime(context.Context, string) (sandbox.RuntimeObservation, error) {
	return sandbox.RuntimeObservation{}, errors.New("pod runs on runtime class \"\", want \"kata\"")
}

func TestBrowserQANotAttested412(t *testing.T) {
	// driver weaker than the profile minimum (browser-qa requires microvm)
	weak := sandbox.NewFakeDriver()
	weak.IsolationV = sandbox.IsolationContainer
	w, out := post(t, Handler(newRunner(weak, nil, 1), ""), baseReq())
	if w.Code != http.StatusPreconditionFailed || out["error"].(map[string]any)["code"] != "SANDBOX_NOT_ATTESTED" || len(weak.Created) != 0 {
		t.Fatal(w.Code, out)
	}
	// runtime observation fails at attestation ⇒ 412, nothing executed, sandbox destroyed
	of := observeFails{sandbox.NewFakeDriver()}
	w, out = post(t, Handler(newRunner(of, nil, 1), ""), baseReq())
	if w.Code != http.StatusPreconditionFailed || of.ExecCount() != 0 || len(of.Destroyed) != 1 {
		t.Fatal(w.Code, out)
	}
	// no pinned image
	d := sandbox.NewFakeDriver()
	r := newRunner(d, nil, 1)
	r.Image = sandbox.ImageRef{Ref: "mcr.microsoft.com/playwright", Digest: ""}
	if w, _ := post(t, Handler(r, ""), baseReq()); w.Code != http.StatusPreconditionFailed {
		t.Fatal(w.Code)
	}
}

func TestBrowserQATimeout(t *testing.T) {
	d := sandbox.NewFakeDriver()
	d.Respond = func(argv []string, o sandbox.ExecOptions) sandbox.ExecResult {
		if o.Timeout <= 0 || o.Timeout > 6*time.Second {
			t.Errorf("exec timeout %s", o.Timeout)
		}
		return sandbox.ExecResult{ExitCode: 137, TimedOut: true, Killed: true}
	}
	q := baseReq()
	q["timeoutMs"] = 6000
	w, out := post(t, Handler(newRunner(d, nil, 1), ""), q)
	if w.Code != http.StatusGatewayTimeout || out["error"].(map[string]any)["code"] != "TIMEOUT" || len(d.Destroyed) != 1 {
		t.Fatal(w.Code, out)
	}
}

func TestBrowserQABadInput(t *testing.T) {
	d := sandbox.NewFakeDriver()
	h := Handler(newRunner(d, nil, 1), "")
	cases := map[string]func(m map[string]any){
		"no url":          func(m map[string]any) { delete(m, "url") },
		"ftp":             func(m map[string]any) { m["url"] = "ftp://x.example.com/" },
		"credentials":     func(m map[string]any) { m["url"] = "https://u:p@x.example.com/" },
		"metadata":        func(m map[string]any) { m["url"] = "http://169.254.169.254/latest" },
		"loopback":        func(m map[string]any) { m["url"] = "http://localhost:3000/" },
		"no tenant":       func(m map[string]any) { delete(m, "tenantId") },
		"viewport range":  func(m map[string]any) { m["viewports"] = []int{100} },
		"too many vps":    func(m map[string]any) { m["viewports"] = []int{300, 400, 500, 600, 700, 800, 900} },
		"unknown action":  func(m map[string]any) { m["steps"] = []map[string]any{{"action": "eval", "value": "alert(1)"}} },
		"click no sel":    func(m map[string]any) { m["steps"] = []map[string]any{{"action": "click"}} },
		"goto off host":   func(m map[string]any) { m["steps"] = []map[string]any{{"action": "goto", "value": "https://evil.example.net/"}} },
		"timeout too low": func(m map[string]any) { m["timeoutMs"] = 100 },
	}
	for name, mut := range cases {
		q := baseReq()
		mut(q)
		if w, out := post(t, h, q); w.Code != http.StatusBadRequest || out["error"].(map[string]any)["code"] != "BAD_INPUT" {
			t.Errorf("%s: %d %v", name, w.Code, out)
		}
	}
	q := httptest.NewRequest(http.MethodPost, "/v1/browser-qa", strings.NewReader("{not json"))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, q)
	if w.Code != http.StatusBadRequest {
		t.Fatal(w.Code)
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/browser-qa", nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatal(w.Code)
	}
	if len(d.Created) != 0 {
		t.Fatal("sandbox created for bad input")
	}
}

func TestBrowserQARunnerFailures(t *testing.T) {
	d := sandbox.NewFakeDriver()
	d.Respond = func(argv []string, o sandbox.ExecOptions) sandbox.ExecResult {
		_, _ = o.Stderr.Write([]byte("Error: browserType.launch: Executable doesn't exist"))
		return sandbox.ExecResult{ExitCode: 1}
	}
	if w, _ := post(t, Handler(newRunner(d, nil, 1), ""), baseReq()); w.Code != http.StatusBadGateway {
		t.Fatal(w.Code)
	}
	// a viewport the runner did not report fails instead of being dropped
	d2 := sandbox.NewFakeDriver()
	d2.Respond = func(argv []string, o sandbox.ExecOptions) sandbox.ExecResult {
		_, _ = o.Stdout.Write([]byte(ResultMarker + `{"results":[{"viewport":390,"passed":true,"failures":[]}]}` + "\n"))
		return sandbox.ExecResult{}
	}
	res, err := newRunner(d2, nil, 1).Run(context.Background(), Request{URL: "https://p.example.com", TenantID: "t1", Viewports: []int{390, 768}, TimeoutMs: 30000})
	if err != nil || !res[0].Passed || res[1].Passed || len(res[1].Failures) != 1 {
		t.Fatal(res, err)
	}
}

func TestBrowserQAAuthAndBusy(t *testing.T) {
	release := make(chan struct{})
	started := make(chan struct{})
	d := sandbox.NewFakeDriver()
	d.Respond = func(argv []string, o sandbox.ExecOptions) sandbox.ExecResult {
		close(started)
		<-release
		_, _ = o.Stdout.Write([]byte(ResultMarker + `{"results":[]}` + "\n"))
		return sandbox.ExecResult{}
	}
	h := Handler(newRunner(d, nil, 1), "s3cret")
	if w, _ := post(t, h, baseReq()); w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code)
	}
	done := make(chan int)
	go func() { w, _ := post(t, h, baseReq(), "Authorization", "Bearer s3cret"); done <- w.Code }()
	<-started
	if w, _ := post(t, h, baseReq(), "Authorization", "Bearer s3cret"); w.Code != http.StatusTooManyRequests {
		t.Fatal("capacity not enforced", w.Code)
	}
	close(release)
	if c := <-done; c != 200 {
		t.Fatal(c)
	}
}
