package activities

import (
	"context"
	"errors"
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc"
)

type fakeRegistrar struct {
	got  *platformv1.AddDelegatedTaskRequest
	resp *platformv1.AddDelegatedTaskResponse
	err  error
}

func (f *fakeRegistrar) AddDelegatedTask(_ context.Context, in *platformv1.AddDelegatedTaskRequest, _ ...grpc.CallOption) (*platformv1.AddDelegatedTaskResponse, error) {
	f.got = in
	return f.resp, f.err
}

func TestPlatformDelegatedTasksMapsRequestAndResponse(t *testing.T) {
	f := &fakeRegistrar{resp: &platformv1.AddDelegatedTaskResponse{TaskId: "t_dlg_1", Created: true}}
	out, err := (&PlatformDelegatedTasks{Work: f}).AddDelegatedTask(context.Background(), model.DelegatedTaskIn{
		Scope: model.Scope{TenantID: "acme", ProjectID: "p"}, WorkItemID: "wi-1", ParentTaskID: "t_1", DelegationID: "d1", Role: "qa", Title: "delegated: tests",
		OwnershipPaths: []string{"src/a/**"}, SideEffect: domain.SideEffect("SE1"), Depth: 2, Budget: domain.Budget{Tokens: 300, USD: 0.5, WallClockSec: 60, ToolCalls: 7},
		IdempotencyKey: "wf:d1", RequestedBy: "agent:developer"})
	if err != nil || out.TaskID != "t_dlg_1" {
		t.Fatalf("out=%+v err=%v", out, err)
	}
	g := f.got
	if g.GetScope().GetTenantId() != "acme" || g.GetScope().GetProjectId() != "p" || g.GetWorkItemId() != "wi-1" || g.GetParentTaskId() != "t_1" ||
		g.GetDelegationId() != "d1" || g.GetRole() != "qa" || g.GetIdempotencyKey() != "wf:d1" || g.GetRequestedBy() != "agent:developer" || g.GetDepth() != 2 {
		t.Fatalf("request mapped wrong: %+v", g)
	}
	if g.GetSideEffectClass() != commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1 || len(g.GetOwnershipPaths()) != 1 {
		t.Fatalf("side effect / paths: %v %v", g.GetSideEffectClass(), g.GetOwnershipPaths())
	}
	if b := g.GetBudget(); b.GetTokens() != 300 || b.GetUsd() != 0.5 || b.GetWallClockSec() != 60 || b.GetToolCalls() != 7 {
		t.Fatalf("budget: %+v", b)
	}
}

func TestPlatformDelegatedTasksPropagatesErrors(t *testing.T) {
	f := &fakeRegistrar{err: errors.New("unavailable")}
	if _, err := (&PlatformDelegatedTasks{Work: f}).AddDelegatedTask(context.Background(), model.DelegatedTaskIn{WorkItemID: "wi"}); err == nil {
		t.Fatal("expected error")
	}
}

func TestNewGRPCClientsWiresDelegatedTasks(t *testing.T) {
	c := NewGRPCClients(nil, nil)
	if _, ok := c.DelegatedTasks.(*PlatformDelegatedTasks); !ok {
		t.Fatalf("DelegatedTasks not wired: %T", c.DelegatedTasks)
	}
}
