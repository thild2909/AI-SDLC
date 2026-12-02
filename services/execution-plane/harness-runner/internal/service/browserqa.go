package service

import (
	"context"
	"crypto/subtle"
	"net/http"
	"strings"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/browserqa"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/visual"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

// BrowserQARunner runs one browser QA request (browserqa.Runner; fakes in tests).
type BrowserQARunner interface {
	Run(ctx context.Context, req browserqa.Request) ([]browserqa.Result, error)
}

// RunBrowserQa is the gRPC twin of POST /v1/browser-qa: same runner, validation and evidence; the HTTP status of the
// harness error code (browserqa.StatusFor) maps to the gRPC code the Tool Gateway's GrpcPlaywrightRunner understands.
func (s *Service) RunBrowserQa(ctx context.Context, req *harnessv1.BrowserQaRequest) (*harnessv1.BrowserQaResponse, error) {
	if s.BrowserQA == nil {
		return nil, status.Error(codes.Unavailable, "UPSTREAM_TRANSIENT: browser QA is not configured on this runner")
	}
	if s.BrowserQAToken != "" && !bearerOK(ctx, s.BrowserQAToken) {
		return nil, status.Error(codes.PermissionDenied, "PERMISSION_DENIED: unauthorized")
	}
	results, err := s.BrowserQA.Run(ctx, browserQARequest(req))
	if err != nil {
		code := herr.CodeOf(err)
		return nil, status.Error(BrowserQAGRPCCode(browserqa.StatusFor(code)), string(code)+": "+clip(err.Error(), 1000))
	}
	out := &harnessv1.BrowserQaResponse{Results: make([]*harnessv1.BrowserQaResult, 0, len(results))}
	for _, r := range results {
		out.Results = append(out.Results, browserQAResult(r))
	}
	return out, nil
}

// BrowserQAGRPCCode maps the browser-qa HTTP status to a gRPC code: 400 → INVALID_ARGUMENT, 412 → FAILED_PRECONDITION
// (sandbox not attested), 429 → RESOURCE_EXHAUSTED (busy), 504 → DEADLINE_EXCEEDED, 403 → PERMISSION_DENIED,
// 502 → UNAVAILABLE, else INTERNAL.
func BrowserQAGRPCCode(httpStatus int) codes.Code {
	switch httpStatus {
	case http.StatusBadRequest:
		return codes.InvalidArgument
	case http.StatusPreconditionFailed:
		return codes.FailedPrecondition
	case http.StatusTooManyRequests:
		return codes.ResourceExhausted
	case http.StatusGatewayTimeout:
		return codes.DeadlineExceeded
	case http.StatusForbidden, http.StatusUnauthorized:
		return codes.PermissionDenied
	case http.StatusBadGateway:
		return codes.Unavailable
	}
	return codes.Internal
}

func bearerOK(ctx context.Context, token string) bool {
	md, _ := metadata.FromIncomingContext(ctx)
	for _, v := range md.Get("authorization") {
		if got, ok := strings.CutPrefix(v, "Bearer "); ok && subtle.ConstantTimeCompare([]byte(got), []byte(token)) == 1 {
			return true
		}
	}
	return false
}

func browserQARequest(p *harnessv1.BrowserQaRequest) browserqa.Request {
	r := browserqa.Request{URL: p.GetUrl(), TenantID: p.GetTenantId(), TaskID: p.GetTaskId(), TimeoutMs: int(p.GetTimeoutMs()), Trace: p.GetTrace()}
	for _, st := range p.GetSteps() {
		r.Steps = append(r.Steps, browserqa.Step{Action: st.GetAction(), Selector: st.GetSelector(), Value: st.GetValue()})
	}
	for _, v := range p.GetViewports() {
		r.Viewports = append(r.Viewports, int(v))
	}
	if p.A11Y != nil {
		a := p.GetA11Y()
		r.A11y = &a
	}
	if v := p.GetVisual(); v != nil {
		r.Visual = &browserqa.VisualSpec{BaselineKey: v.GetBaselineKey(), CheckID: v.GetCheckId(), Threshold: v.GetThreshold(),
			PixelTolerance: int(v.GetPixelTolerance()), UpdateBaseline: v.GetUpdateBaseline()}
	}
	return r
}

func browserQAResult(r browserqa.Result) *harnessv1.BrowserQaResult {
	out := &harnessv1.BrowserQaResult{Viewport: int32(r.Viewport), Passed: r.Passed, Failures: r.Failures, ScreenshotRef: r.ScreenshotRef,
		ConsoleErrors: r.ConsoleErrors, TraceRef: r.TraceRef, VisualRef: r.VisualRef}
	if out.Failures == nil {
		out.Failures = []string{}
	}
	if r.A11yViolations != nil {
		n := int32(*r.A11yViolations)
		out.A11YViolations = &n
	}
	if v := r.VisualDiff; v != nil {
		out.VisualDiff = visualResultPB(v)
	}
	return out
}

func visualResultPB(v *visual.Result) *harnessv1.BrowserQaVisualResult {
	return &harnessv1.BrowserQaVisualResult{CheckId: v.CheckID, BaselineKey: v.BaselineKey, Viewport: int32(v.Viewport), Status: string(v.Status),
		Passed: v.Passed, DiffRatio: v.DiffRatio, DiffPixels: int64(v.DiffPixels), TotalPixels: int64(v.TotalPixels), Threshold: v.Threshold,
		PixelTolerance: int32(v.PixelTolerance), SizeMismatch: v.SizeMismatch, CurrentSha256: v.CurrentSHA256, BaselineSha256: v.BaselineSHA256,
		DiffRef: v.DiffRef, Message: v.Message}
}
