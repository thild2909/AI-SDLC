package activities

import (
	"context"
	"testing"
	"time"

	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc"
)

type fakePreviews struct {
	replies []*platformv1.ResultPreviewResponse
	calls   int
}

func (f *fakePreviews) PrepareResultPreview(_ context.Context, _ *platformv1.ResultPreviewRequest, _ ...grpc.CallOption) (*platformv1.ResultPreviewResponse, error) {
	i := f.calls
	if i >= len(f.replies) {
		i = len(f.replies) - 1
	}
	f.calls++
	return f.replies[i], nil
}

func TestAwaitResultPreviewPollsUntilItRunsOrFails(t *testing.T) {
	building := &platformv1.ResultPreviewResponse{Configured: true, CanRun: true, Status: "building", PreviewId: "p1"}
	pending := &platformv1.ResultPreviewResponse{Configured: true, Pending: true}
	ready := &platformv1.ResultPreviewResponse{Configured: true, CanRun: true, Status: "ready", PreviewId: "p1", Url: "https://p1.preview.example.dev/"}
	failed := &platformv1.ResultPreviewResponse{Configured: true, CanRun: true, Status: "failed", Error: "build failed", Logs: "npm ERR!"}
	var slept time.Duration
	nap := func(_ context.Context, d time.Duration) error { slept += d; return nil }
	in := model.ResultPreviewIn{WorkItemID: "wi", HeadCommit: "abc1234", Timeout: time.Minute, Poll: 10 * time.Second}

	f := &fakePreviews{replies: []*platformv1.ResultPreviewResponse{pending, building, building, ready}}
	out, err := (&Activities{C: Clients{Previews: f}, Sleep: nap}).AwaitResultPreview(context.Background(), in)
	if err != nil || out.Status != "ready" || out.URL == "" || f.calls != 4 {
		t.Fatalf("ready: %+v err=%v calls=%d", out, err, f.calls)
	}
	f = &fakePreviews{replies: []*platformv1.ResultPreviewResponse{building, failed}}
	if out, _ = (&Activities{C: Clients{Previews: f}, Sleep: nap}).AwaitResultPreview(context.Background(), in); out.Status != "failed" || out.Logs != "npm ERR!" {
		t.Fatalf("failed: %+v", out)
	}
	slept = 0
	f = &fakePreviews{replies: []*platformv1.ResultPreviewResponse{building}}
	if out, _ = (&Activities{C: Clients{Previews: f}, Sleep: nap}).AwaitResultPreview(context.Background(), in); !out.TimedOut || slept != time.Minute {
		t.Fatalf("timeout: %+v slept %v", out, slept)
	}
	if out, _ = (&Activities{}).AwaitResultPreview(context.Background(), in); out.Configured {
		t.Fatalf("unwired client must report not configured: %+v", out)
	}
}
