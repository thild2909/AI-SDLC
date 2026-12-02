// Package browserqa is the harness side of capability `browser.qa` (docs/11 §14.5): the Tool Gateway's
// HttpPlaywrightRunner POSTs {endpoint}/v1/browser-qa; the harness provisions an attested `browser-qa` sandbox
// (Playwright image), runs the bundled runner script (Node + Playwright + axe-core) inside it with the job as JSON
// on stdin, parses the single result line, stores screenshots as evidence and returns per-viewport results.
//
// Invariants: no attested sandbox ⇒ no browser (HTTP 412 → gateway SANDBOX_NOT_ATTESTED); egress only to the target
// URL host (bound into the attested egress rules, and enforced again by request interception in the browser);
// page content (failures, console errors) is untrusted data and is clipped; the whole call honours timeoutMs.
package browserqa

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/visual"
)

// RunnerScript is the runner baked into the browser-qa image (sandbox-images/browser-qa).
const RunnerScript = "/opt/msn/browser-qa/runner.mjs"

// ResultMarker prefixes the runner's single JSON result line on stdout.
const ResultMarker = "MSN_BROWSER_QA_RESULT "

// Limits (aligned with the gateway's zod schema for browser.playwright_qa).
const (
	MaxURL           = 2000
	MaxSteps         = 100
	MaxViewports     = 6
	MinViewport      = 200
	MaxViewport      = 4000
	MaxSelector      = 500
	MaxValue         = 5000
	DefaultTimeout   = 120 * time.Second
	MinTimeout       = 5 * time.Second
	MaxTimeout       = 10 * time.Minute
	maxFailures      = 50
	maxTextLen       = 2000
	defaultMaxOutput = 48 << 20
	defaultMaxShot   = 4 << 20
	defaultMaxTrace  = 16 << 20
)

// DefaultViewports when the request names none.
var DefaultViewports = []int{390, 768, 1440}

// Step is one scripted browser action.
type Step struct {
	Action   string `json:"action"`
	Selector string `json:"selector,omitempty"`
	Value    string `json:"value,omitempty"`
}

// Request mirrors BrowserQaRequest (tool-gateway src/connectors/playwright.ts).
type Request struct {
	URL       string `json:"url"`
	Steps     []Step `json:"steps,omitempty"`
	Viewports []int  `json:"viewports,omitempty"`
	A11y      *bool  `json:"a11y,omitempty"`
	TenantID  string `json:"tenantId"`
	TaskID    string `json:"taskId,omitempty"`
	TimeoutMs int    `json:"timeoutMs"`
	// Optional extensions (the gateway may add them; older gateways omit them):
	// Trace records a Playwright trace per viewport (artifact ref in Result.TraceRef).
	Trace bool `json:"trace,omitempty"`
	// Visual compares each viewport's screenshot with the tenant's stored baseline (evidence kind visual_diff).
	Visual *VisualSpec `json:"visual,omitempty"`
}

// VisualSpec requests a visual regression check (bench hard-check kind visual_diff).
type VisualSpec struct {
	BaselineKey    string  `json:"baselineKey"`              // <tenant>/<baselineKey>/<viewport>.png in the baseline store
	CheckID        string  `json:"checkId,omitempty"`        // hard-check id (default "visual")
	Threshold      float64 `json:"threshold,omitempty"`      // fraction of differing pixels allowed (default 0.001)
	PixelTolerance int     `json:"pixelTolerance,omitempty"` // per-channel delta treated as equal (default 16)
	UpdateBaseline bool    `json:"updateBaseline,omitempty"` // store the screenshot when no baseline exists (never a pass)
}

// Result mirrors BrowserQaResult.
type Result struct {
	Viewport       int      `json:"viewport"`
	Passed         bool     `json:"passed"`
	Failures       []string `json:"failures"`
	A11yViolations *int     `json:"a11yViolations,omitempty"`
	ScreenshotRef  string   `json:"screenshotRef,omitempty"`
	ConsoleErrors  []string `json:"consoleErrors,omitempty"`
	TraceRef       string   `json:"traceRef,omitempty"`
	// VisualDiff is set when the request asked for a visual check; VisualDiff.Passed nil ⇒ not_run (never a pass).
	VisualDiff *visual.Result `json:"visualDiff,omitempty"`
	VisualRef  string         `json:"visualRef,omitempty"` // evidence ref of the visual_diff record
}

// Response is the HTTP body.
type Response struct {
	Results []Result `json:"results"`
}

// job is the runner script's stdin.
type job struct {
	URL                string   `json:"url"`
	Steps              []Step   `json:"steps"`
	Viewports          []int    `json:"viewports"`
	A11y               bool     `json:"a11y"`
	TimeoutMs          int64    `json:"timeoutMs"`
	AllowedHosts       []string `json:"allowedHosts"`
	MaxScreenshotBytes int      `json:"maxScreenshotBytes"`
	Trace              bool     `json:"trace,omitempty"`
	MaxTraceBytes      int      `json:"maxTraceBytes,omitempty"`
}

// runnerResult is one viewport in the runner's output line.
type runnerResult struct {
	Viewport       int      `json:"viewport"`
	Passed         bool     `json:"passed"`
	Failures       []string `json:"failures"`
	A11yViolations *int     `json:"a11yViolations"`
	ConsoleErrors  []string `json:"consoleErrors"`
	Screenshot     string   `json:"screenshot"` // base64 PNG
	Trace          string   `json:"trace"`      // base64 Playwright trace zip
}

var (
	safeID   = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,128}$`)
	safeHost = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	actions  = map[string]bool{"goto": true, "click": true, "fill": true, "expect_text": true, "screenshot": true}
)

// Validate normalises (defaults) and validates a request. Errors are BAD_INPUT.
func Validate(r *Request) (host string, err error) {
	bad := func(f string, a ...any) (string, error) { return "", herr.New(herr.BadInput, f, a...) }
	if r.URL == "" || len(r.URL) > MaxURL {
		return bad("url is required (≤ %d chars)", MaxURL)
	}
	u, err := url.Parse(r.URL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.Opaque != "" {
		return bad("url must be an absolute http(s) URL")
	}
	if u.User != nil {
		return bad("url must not carry credentials")
	}
	host = strings.ToLower(u.Hostname())
	if !safeHost.MatchString(host) || blockedHost(host) {
		return bad("url host %q is not allowed", host)
	}
	if !safeID.MatchString(r.TenantID) {
		return bad("tenantId is required")
	}
	if r.TaskID != "" && !safeID.MatchString(r.TaskID) {
		return bad("taskId is invalid")
	}
	if len(r.Viewports) == 0 {
		r.Viewports = append([]int(nil), DefaultViewports...)
	}
	if len(r.Viewports) > MaxViewports {
		return bad("at most %d viewports", MaxViewports)
	}
	seen := map[int]bool{}
	vps := r.Viewports[:0:0]
	for _, v := range r.Viewports {
		if v < MinViewport || v > MaxViewport {
			return bad("viewport %d out of range [%d, %d]", v, MinViewport, MaxViewport)
		}
		if !seen[v] {
			seen[v] = true
			vps = append(vps, v)
		}
	}
	r.Viewports = vps
	if len(r.Steps) > MaxSteps {
		return bad("at most %d steps", MaxSteps)
	}
	for i, s := range r.Steps {
		if !actions[s.Action] {
			return bad("step %d: unknown action %q", i+1, s.Action)
		}
		if len(s.Selector) > MaxSelector || len(s.Value) > MaxValue {
			return bad("step %d: selector ≤ %d and value ≤ %d chars", i+1, MaxSelector, MaxValue)
		}
		switch s.Action {
		case "click", "fill":
			if s.Selector == "" {
				return bad("step %d: %s needs a selector", i+1, s.Action)
			}
		case "expect_text":
			if s.Value == "" {
				return bad("step %d: expect_text needs a value", i+1)
			}
		case "goto":
			if s.Value != "" {
				g, err := url.Parse(s.Value)
				if err != nil || (g.Scheme != "http" && g.Scheme != "https") || g.User != nil || !strings.EqualFold(g.Hostname(), host) {
					return bad("step %d: goto must stay on %s", i+1, host)
				}
			}
		}
	}
	if r.A11y == nil {
		t := true
		r.A11y = &t
	}
	if v := r.Visual; v != nil {
		if !visual.ValidKey(v.BaselineKey) {
			return bad("visual.baselineKey is invalid")
		}
		if v.CheckID != "" && !safeID.MatchString(v.CheckID) {
			return bad("visual.checkId is invalid")
		}
		if v.Threshold < 0 || v.Threshold >= 1 || v.PixelTolerance < -1 || v.PixelTolerance > 255 {
			return bad("visual.threshold must be in [0, 1) and pixelTolerance in [-1, 255]")
		}
	}
	switch {
	case r.TimeoutMs == 0:
		r.TimeoutMs = int(DefaultTimeout / time.Millisecond)
	case r.TimeoutMs < int(MinTimeout/time.Millisecond):
		return bad("timeoutMs must be ≥ %d", MinTimeout/time.Millisecond)
	case r.TimeoutMs > int(MaxTimeout/time.Millisecond):
		r.TimeoutMs = int(MaxTimeout / time.Millisecond)
	}
	return host, nil
}

// blockedHost refuses loopback, link-local (cloud metadata) and unspecified targets; the egress proxy is the
// authoritative control, this only stops obvious SSRF before a sandbox is spent on it.
func blockedHost(h string) bool {
	if h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasPrefix(h, "metadata.") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() || ip.IsMulticast()
	}
	return false
}

// ScreenshotStore persists a screenshot and returns its reference.
type ScreenshotStore interface {
	PutScreenshot(ctx context.Context, s Screenshot) (ref string, err error)
}

// ArtifactStore (optional, implemented by EvidenceStore) persists traces and visual_diff results.
type ArtifactStore interface {
	PutTrace(ctx context.Context, s Screenshot, traceZip []byte) (ref string, err error)
	PutVisualDiff(ctx context.Context, s Screenshot, r visual.Result) (ref string, err error)
}

// Screenshot of one viewport, bound to the sandbox attestation that produced it.
type Screenshot struct {
	TenantID      string
	TaskID        string
	URL           string
	Viewport      int
	PNG           []byte
	SHA256        string
	SandboxID     string
	AttestationID string
}

// Logger is the subset of slog used here.
type Logger interface {
	Warn(msg string, args ...any)
}

// Runner executes browser QA jobs in attested sandboxes.
type Runner struct {
	M                *sandbox.Manager
	Image            sandbox.ImageRef // pinned browser-qa image (MSN_HARNESS_IMAGE_BROWSER_QA)
	PolicyBundleHash string
	ProxyURL         string
	Store            ScreenshotStore // nil ⇒ content-addressed refs (sha256:<hex>) only
	Baselines        visual.Store    // visual regression baselines (MSN_HARNESS_VISUAL_BASELINES); nil ⇒ visual checks not_run
	Log              Logger
	MaxOutputBytes   int
	MaxShotBytes     int
	MaxTraceBytes    int
	sem              chan struct{}
}

// NewRunner creates a runner allowing `concurrency` parallel sandboxes.
func NewRunner(r Runner, concurrency int) *Runner {
	if concurrency < 1 {
		concurrency = 1
	}
	r.sem = make(chan struct{}, concurrency)
	if r.MaxOutputBytes == 0 {
		r.MaxOutputBytes = defaultMaxOutput
	}
	if r.MaxShotBytes == 0 {
		r.MaxShotBytes = defaultMaxShot
	}
	if r.MaxTraceBytes == 0 {
		r.MaxTraceBytes = defaultMaxTrace
	}
	return &r
}

// Run validates req, provisions + attests a browser-qa sandbox, runs the job and returns per-viewport results.
func (r *Runner) Run(ctx context.Context, req Request) ([]Result, error) {
	host, err := Validate(&req)
	if err != nil {
		return nil, err
	}
	if r.M == nil {
		return nil, herr.New(herr.SandboxNotAttested, "no sandbox manager configured")
	}
	if !sandbox.ImageDigestRe.MatchString(r.Image.Digest) {
		return nil, herr.New(herr.SandboxNotAttested, "no pinned browser-qa image configured (MSN_HARNESS_IMAGE_BROWSER_QA)")
	}
	if err := r.M.CanProvision(sandbox.BrowserQA, r.Image, false); err != nil {
		return nil, herr.Wrap(herr.SandboxNotAttested, err, "browser-qa sandbox cannot be attested")
	}
	select {
	case r.sem <- struct{}{}:
		defer func() { <-r.sem }()
	default:
		return nil, herr.New(herr.Busy, "browser QA capacity exhausted")
	}
	deadline := time.Now().Add(time.Duration(req.TimeoutMs) * time.Millisecond)
	ctx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()

	taskID := req.TaskID
	if taskID == "" {
		taskID = "browser-qa"
	}
	box, err := r.M.Create(ctx, sandbox.Spec{TenantID: req.TenantID, TaskID: taskID, ProfileID: sandbox.BrowserQA, Image: r.Image,
		PolicyBundleHash: r.PolicyBundleHash, EgressVars: map[string]string{"previewHost": host}, ProxyURL: r.ProxyURL,
		Env: map[string]string{"PLAYWRIGHT_BROWSERS_PATH": "/ms-playwright"}})
	if err != nil {
		if ctx.Err() != nil {
			return nil, herr.New(herr.Timeout, "browser QA timed out while provisioning the sandbox")
		}
		if c := herr.CodeOf(err); c == herr.PlatformBlocked {
			return nil, herr.Wrap(herr.SandboxNotAttested, err, "browser-qa sandbox refused")
		}
		return nil, err
	}
	defer func() {
		dctx, dcancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer dcancel()
		if derr := r.M.Destroy(dctx, box.SandboxID); derr != nil && r.Log != nil {
			r.Log.Warn("browser-qa sandbox destroy failed", "sandbox", box.SandboxID, "err", derr)
		}
	}()
	att, err := r.M.Attest(ctx, box.SandboxID)
	if err != nil {
		return nil, herr.Wrap(herr.SandboxNotAttested, err, "browser-qa sandbox not attested")
	}
	remaining := time.Until(deadline)
	if remaining < 2*time.Second {
		return nil, herr.New(herr.Timeout, "browser QA timed out while provisioning the sandbox")
	}
	in, _ := json.Marshal(job{URL: req.URL, Steps: nonNil(req.Steps), Viewports: req.Viewports, A11y: *req.A11y,
		// the script gets a slightly smaller budget so it can still report partial results before the hard kill
		TimeoutMs: (remaining - time.Second).Milliseconds(), AllowedHosts: []string{host}, MaxScreenshotBytes: r.MaxShotBytes,
		Trace: req.Trace, MaxTraceBytes: r.MaxTraceBytes})
	out := &capWriter{max: r.MaxOutputBytes}
	var errb capWriter
	errb.max = 64 << 10
	res, err := r.M.Exec(ctx, box.SandboxID, []string{"node", RunnerScript}, sandbox.ExecOptions{Stdin: bytes.NewReader(in), Stdout: out, Stderr: &errb, Timeout: remaining})
	if err != nil {
		if ctx.Err() != nil {
			return nil, herr.New(herr.Timeout, "browser QA exceeded %dms", req.TimeoutMs)
		}
		return nil, err
	}
	if res.TimedOut || (res.Killed && ctx.Err() != nil) {
		return nil, herr.New(herr.Timeout, "browser QA exceeded %dms", req.TimeoutMs)
	}
	if out.overflow {
		return nil, herr.New(herr.UpstreamBroken, "browser runner output exceeded %d bytes", r.MaxOutputBytes)
	}
	rr, perr := parseOutput(out.buf.String())
	if perr != nil {
		if res.ExitCode == 2 {
			return nil, herr.New(herr.BadInput, "browser runner rejected the job: %s", clip(strings.TrimSpace(errb.buf.String()), 300))
		}
		return nil, herr.New(herr.UpstreamBroken, "browser runner failed (exit %d): %s; stderr: %s", res.ExitCode, perr.Error(), clip(strings.TrimSpace(errb.buf.String()), 300))
	}
	return r.results(ctx, req, rr, box.SandboxID, att.AttestationID), nil
}

func nonNil(s []Step) []Step {
	if s == nil {
		return []Step{}
	}
	return s
}

func parseOutput(stdout string) ([]runnerResult, error) {
	lines := strings.Split(stdout, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		l := strings.TrimRight(lines[i], "\r")
		if body, ok := strings.CutPrefix(l, ResultMarker); ok {
			var o struct {
				Results []runnerResult `json:"results"`
			}
			if err := json.Unmarshal([]byte(body), &o); err != nil {
				return nil, herr.New(herr.UpstreamBroken, "malformed result line: %v", err)
			}
			return o.Results, nil
		}
	}
	return nil, herr.New(herr.UpstreamBroken, "no result line")
}

// results maps the runner output onto the requested viewports (a viewport the runner did not report fails; values
// from the page are clipped data) and stores screenshots.
func (r *Runner) results(ctx context.Context, req Request, rr []runnerResult, sandboxID, attID string) []Result {
	byVP := map[int]runnerResult{}
	for _, x := range rr {
		if _, dup := byVP[x.Viewport]; !dup {
			byVP[x.Viewport] = x
		}
	}
	out := make([]Result, 0, len(req.Viewports))
	for _, vp := range req.Viewports {
		x, ok := byVP[vp]
		if !ok {
			out = append(out, Result{Viewport: vp, Passed: false, Failures: []string{"runner reported no result for this viewport"}})
			continue
		}
		res := Result{Viewport: vp, Failures: clipAll(x.Failures), ConsoleErrors: clipAll(x.ConsoleErrors)}
		if res.Failures == nil {
			res.Failures = []string{}
		}
		if *req.A11y && x.A11yViolations != nil {
			n := *x.A11yViolations
			res.A11yViolations = &n
		}
		// passed is recomputed, never trusted: no failures reported
		res.Passed = x.Passed && len(res.Failures) == 0
		var png []byte
		if x.Screenshot != "" {
			png, res.ScreenshotRef = r.storeShot(ctx, req, vp, x.Screenshot, sandboxID, attID)
		}
		meta := Screenshot{TenantID: req.TenantID, TaskID: req.TaskID, URL: req.URL, Viewport: vp, SandboxID: sandboxID, AttestationID: attID}
		if x.Trace != "" && req.Trace {
			res.TraceRef = r.storeTrace(ctx, meta, x.Trace)
		}
		if req.Visual != nil {
			v := r.visualCheck(ctx, req, meta, png)
			res.VisualDiff = &v.res
			res.VisualRef = v.ref
			if v.res.Passed != nil && !*v.res.Passed {
				res.Passed = false
				res.Failures = append(res.Failures, "visual regression: "+v.res.Message)
			}
		}
		out = append(out, res)
	}
	return out
}

func (r *Runner) storeShot(ctx context.Context, req Request, vp int, b64, sandboxID, attID string) ([]byte, string) {
	png, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(png) == 0 || len(png) > r.MaxShotBytes {
		return nil, ""
	}
	sum := sha256.Sum256(png)
	sha := hex.EncodeToString(sum[:])
	ref := "sha256:" + sha
	if r.Store == nil {
		return png, ref
	}
	// the store call gets its own short budget: the job deadline may be nearly spent
	sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	id, err := r.Store.PutScreenshot(sctx, Screenshot{TenantID: req.TenantID, TaskID: req.TaskID, URL: req.URL, Viewport: vp, PNG: png, SHA256: sha,
		SandboxID: sandboxID, AttestationID: attID})
	if err != nil {
		if r.Log != nil {
			r.Log.Warn("browser-qa screenshot store failed", "err", err, "viewport", vp)
		}
		return png, ref
	}
	return png, id
}

func (r *Runner) artifacts() ArtifactStore {
	a, _ := r.Store.(ArtifactStore)
	return a
}

// storeTrace keeps a Playwright trace as an artifact (evidence when the store supports it, else a content hash).
func (r *Runner) storeTrace(ctx context.Context, meta Screenshot, b64 string) string {
	zip, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(zip) == 0 || len(zip) > r.MaxTraceBytes {
		return ""
	}
	sum := sha256.Sum256(zip)
	ref := "sha256:" + hex.EncodeToString(sum[:])
	a := r.artifacts()
	if a == nil {
		return ref
	}
	sctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	id, err := a.PutTrace(sctx, meta, zip)
	if err != nil {
		if r.Log != nil {
			r.Log.Warn("browser-qa trace store failed", "err", err, "viewport", meta.Viewport)
		}
		return ref
	}
	return id
}

type visualOutcome struct {
	res visual.Result
	ref string
}

// visualCheck compares the viewport screenshot with the tenant baseline and records a visual_diff evidence.
func (r *Runner) visualCheck(ctx context.Context, req Request, meta Screenshot, png []byte) visualOutcome {
	v := req.Visual
	vctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	res := visual.Check(vctx, r.Baselines, visual.Spec{TenantID: req.TenantID, CheckID: v.CheckID, BaselineKey: v.BaselineKey,
		Threshold: v.Threshold, PixelTolerance: v.PixelTolerance, UpdateBaseline: v.UpdateBaseline}, meta.Viewport, png)
	out := visualOutcome{res: res}
	if a := r.artifacts(); a != nil {
		ref, err := a.PutVisualDiff(vctx, meta, res)
		if err != nil {
			if r.Log != nil {
				r.Log.Warn("browser-qa visual_diff evidence failed", "err", err, "viewport", meta.Viewport)
			}
		} else {
			out.ref = ref
		}
	}
	return out
}

func clipAll(xs []string) []string {
	if len(xs) == 0 {
		return nil
	}
	if len(xs) > maxFailures {
		xs = xs[:maxFailures]
	}
	out := make([]string, len(xs))
	for i, x := range xs {
		out[i] = clip(x, maxTextLen)
	}
	return out
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

type capWriter struct {
	buf      bytes.Buffer
	max      int
	overflow bool
}

func (c *capWriter) Write(p []byte) (int, error) {
	if c.buf.Len()+len(p) > c.max {
		c.overflow = true
		room := c.max - c.buf.Len()
		if room > 0 {
			c.buf.Write(p[:room])
		}
		return len(p), nil
	}
	return c.buf.Write(p)
}
