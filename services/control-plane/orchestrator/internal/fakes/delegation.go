package fakes

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"google.golang.org/grpc"
)

// DelegatedTasks is the platform port fake: registers child tasks as task-<delegation id> (idempotent by key).
type DelegatedTasks struct {
	mu    sync.Mutex
	Added []model.DelegatedTaskIn
	byKey map[string]string
	Err   error
}

func (f *DelegatedTasks) AddDelegatedTask(_ context.Context, in model.DelegatedTaskIn) (model.DelegatedTaskOut, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return model.DelegatedTaskOut{}, f.Err
	}
	if f.byKey == nil {
		f.byKey = map[string]string{}
	}
	if id, ok := f.byKey[in.IdempotencyKey]; ok {
		return model.DelegatedTaskOut{TaskID: id}, nil
	}
	id := "task-" + in.DelegationID
	f.byKey[in.IdempotencyKey] = id
	f.Added = append(f.Added, in)
	return model.DelegatedTaskOut{TaskID: id}, nil
}

// Sessions is the HarnessService fake for delegated children. Outcome by goal keyword: "escalate" ⇒ escalated,
// "slow" ⇒ blocks until cancelled; else ready_for_verification with a head commit. Delay holds every outcome.
type Sessions struct {
	mu        sync.Mutex
	Started   []*harnessv1.StartTaskRequest
	Cancelled []string
	Delay     time.Duration
	goals     map[string]string
}

func (f *Sessions) StartTask(_ context.Context, in *harnessv1.StartTaskRequest, _ ...grpc.CallOption) (*harnessv1.TaskSession, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.goals == nil {
		f.goals = map[string]string{}
	}
	id := "sess-" + in.GetContract().GetTaskId()
	f.Started = append(f.Started, in)
	f.goals[id] = in.GetContract().GetGoal()
	return &harnessv1.TaskSession{SessionId: id, TaskId: in.GetContract().GetTaskId(), State: "running", FencingToken: in.GetFencingToken()}, nil
}

func (f *Sessions) AwaitOutcome(ctx context.Context, in *harnessv1.SessionRef, _ ...grpc.CallOption) (*harnessv1.TaskOutcome, error) {
	f.mu.Lock()
	goal, delay := f.goals[in.GetSessionId()], f.Delay
	f.mu.Unlock()
	if strings.Contains(goal, "slow") {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(delay):
	}
	if strings.Contains(goal, "escalate") {
		return &harnessv1.TaskOutcome{SessionId: in.GetSessionId(), Outcome: harnessv1.Outcome_OUTCOME_ESCALATED, Reason: "needs a human"}, nil
	}
	return &harnessv1.TaskOutcome{SessionId: in.GetSessionId(), Outcome: harnessv1.Outcome_OUTCOME_READY_FOR_VERIFICATION, Reason: "tests added",
		EvidenceIds: []string{"ev-" + in.GetSessionId()}, HeadCommit: fmt.Sprintf("%040d", len(in.GetSessionId())), Usage: &commonv1.Budget{Tokens: 10}}, nil
}

func (f *Sessions) Cancel(_ context.Context, in *harnessv1.CancelRequest, _ ...grpc.CallOption) (*harnessv1.Ack, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Cancelled = append(f.Cancelled, in.GetSession().GetSessionId())
	return &harnessv1.Ack{Ok: true}, nil
}
