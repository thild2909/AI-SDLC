package service

import (
	"context"
	"testing"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/browserqa"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/visual"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

type fakeBQA struct {
	got []browserqa.Request
	res []browserqa.Result
	err error
}

func (f *fakeBQA) Run(_ context.Context, r browserqa.Request) ([]browserqa.Result, error) {
	f.got = append(f.got, r)
	return f.res, f.err
}

func TestRunBrowserQaDelegatesToTheRunner(t *testing.T) {
	n, pass := 2, false
	f := &fakeBQA{res: []browserqa.Result{{Viewport: 390, Passed: false, Failures: []string{"a11y"}, A11yViolations: &n, ScreenshotRef: "evidence:s1",
		VisualDiff: &visual.Result{CheckID: "visual", Viewport: 390, Status: "failed", Passed: &pass, DiffRatio: 0.2}, VisualRef: "evidence:v1"}}}
	s := &Service{BrowserQA: f}
	out, err := s.RunBrowserQa(context.Background(), &harnessv1.BrowserQaRequest{Url: "http://app:3000/", TenantId: "t1", TaskId: "T-1", TimeoutMs: 30000,
		Viewports: []int32{390}, A11Y: proto.Bool(false), Trace: true, Steps: []*harnessv1.BrowserQaStep{{Action: "click", Selector: "#go"}},
		Visual: &harnessv1.BrowserQaVisualSpec{BaselineKey: "home", Threshold: 0.01}})
	if err != nil {
		t.Fatal(err)
	}
	g := f.got[0]
	if g.URL != "http://app:3000/" || g.TenantID != "t1" || g.TaskID != "T-1" || g.TimeoutMs != 30000 || len(g.Viewports) != 1 || g.A11y == nil || *g.A11y ||
		!g.Trace || len(g.Steps) != 1 || g.Steps[0].Selector != "#go" || g.Visual == nil || g.Visual.BaselineKey != "home" {
		t.Fatalf("request %+v", g)
	}
	r := out.Results[0]
	if r.Viewport != 390 || r.Passed || r.GetA11YViolations() != 2 || r.ScreenshotRef != "evidence:s1" || r.VisualDiff.GetPassed() || r.VisualDiff.Passed == nil || r.VisualRef != "evidence:v1" {
		t.Fatalf("result %+v", r)
	}
	// a11y unset ⇒ nil (runner default true)
	if _, err := s.RunBrowserQa(context.Background(), &harnessv1.BrowserQaRequest{Url: "http://x/", TenantId: "t1"}); err != nil || f.got[1].A11y != nil {
		t.Fatalf("a11y default: %v %+v", err, f.got[1])
	}
}

func TestRunBrowserQaErrorCodes(t *testing.T) {
	for code, want := range map[herr.Code]codes.Code{
		herr.BadInput: codes.InvalidArgument, herr.SandboxNotAttested: codes.FailedPrecondition, herr.Busy: codes.ResourceExhausted,
		herr.Timeout: codes.DeadlineExceeded, herr.PolicyDeny: codes.PermissionDenied, herr.UpstreamBroken: codes.Unavailable,
	} {
		s := &Service{BrowserQA: &fakeBQA{err: herr.New(code, "boom")}}
		_, err := s.RunBrowserQa(context.Background(), &harnessv1.BrowserQaRequest{Url: "http://x/", TenantId: "t1"})
		if status.Code(err) != want {
			t.Fatalf("%s → %v, want %v", code, status.Code(err), want)
		}
	}
	if _, err := (&Service{}).RunBrowserQa(context.Background(), &harnessv1.BrowserQaRequest{}); status.Code(err) != codes.Unavailable {
		t.Fatalf("not configured: %v", err)
	}
	// bearer token, as on POST /v1/browser-qa
	s := &Service{BrowserQA: &fakeBQA{}, BrowserQAToken: "secret-token"}
	if _, err := s.RunBrowserQa(context.Background(), &harnessv1.BrowserQaRequest{}); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("missing token: %v", err)
	}
	ctx := metadata.NewIncomingContext(context.Background(), metadata.Pairs("authorization", "Bearer secret-token"))
	if _, err := s.RunBrowserQa(ctx, &harnessv1.BrowserQaRequest{}); err != nil {
		t.Fatal(err)
	}
}
