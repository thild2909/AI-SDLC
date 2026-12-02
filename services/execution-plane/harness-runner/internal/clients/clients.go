// Package clients wraps the sibling services the harness calls, behind narrow interfaces (fakes in fake.go):
//   - msn.platform.v1.PolicyService / EvidenceService / WorkService / InboxService / EventService (TS platform)
//   - msn.tools.v1.ToolGateway (TS)
//   - msn.guard.v1.GuardService (Rust)
//   - msn.ai.v1.ContextService / MemoryService / AttributionService (Python)
package clients

import (
	"context"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	toolsv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/tools/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/structpb"
)

// Policy is the PDP (fail-closed phases: the caller treats errors as DENY).
type Policy interface {
	Evaluate(ctx context.Context, r *platformv1.PolicyRequest) (*platformv1.PolicyDecision, error)
}

// Evidence store + gates.
type Evidence interface {
	Record(ctx context.Context, r *platformv1.RecordEvidenceRequest) (*platformv1.EvidenceRef, error)
	EvaluateGates(ctx context.Context, r *platformv1.GatesRequest) (*platformv1.GatesResult, error)
}

// Inbox is the Human Inbox + intervention logger.
type Inbox interface {
	Ask(ctx context.Context, r *platformv1.AskRequest) (*platformv1.InboxItemRef, error)
	RequestApproval(ctx context.Context, r *platformv1.ApprovalRequest) (*platformv1.InboxItemRef, error)
	Escalate(ctx context.Context, r *platformv1.EscalateRequest) (*platformv1.InboxItemRef, error)
	RecordIntervention(ctx context.Context, iv *structpb.Struct) error
}

// Events is the hash-chained platform event log (outbox → NATS).
type Events interface {
	Append(ctx context.Context, e *commonv1.EventEnvelope) error
}

// Work validates leases (fencing tokens) held by this runner.
type Work interface {
	ValidateFencing(ctx context.Context, tenantID, taskID string, token int64) (bool, error)
}

// Tools is the Universal Tool Gateway.
type Tools interface {
	Catalog(ctx context.Context, r *toolsv1.CatalogRequest) (*toolsv1.CatalogResponse, error)
	Invoke(ctx context.Context, r *toolsv1.InvokeRequest) (*toolsv1.ToolEnvelope, error)
	Reconcile(ctx context.Context, r *toolsv1.ReconcileRequest) (*toolsv1.ToolEnvelope, error)
}

// Guard is the Rust security core.
type Guard interface {
	AnalyzeShell(ctx context.Context, r *guardv1.ShellRequest) (*guardv1.ShellAnalysis, error)
	AuditEntropy(ctx context.Context, r *guardv1.EntropyRequest) (*guardv1.EntropyReport, error)
}

// Context is the Context Engine.
type Context interface {
	Assemble(ctx context.Context, r *aiv1.AssembleRequest) (*aiv1.ContextPackage, error)
}

// Memory is the Memory Engine.
type Memory interface {
	Retrieve(ctx context.Context, r *aiv1.RetrieveRequest) (*aiv1.RetrieveResponse, error)
	CaptureTaskEnd(ctx context.Context, r *aiv1.CaptureRequest) (*aiv1.CaptureResponse, error)
}

// WorkingMemory is the Memory Engine's per-task working memory (MemoryService.CheckpointWorking / RestoreWorking /
// EndWorking): the harness checkpoints its working state before a context reset (compaction) and restores it after;
// EndWorking at task end. Optional: a Memory that does not implement it is skipped.
type WorkingMemory interface {
	CheckpointWorking(ctx context.Context, r *aiv1.WorkingCheckpointRequest) (*aiv1.WorkingCheckpoint, error)
	RestoreWorking(ctx context.Context, r *aiv1.WorkingRestoreRequest) (*aiv1.WorkingCheckpoint, error)
	EndWorking(ctx context.Context, r *aiv1.WorkingRestoreRequest) (*aiv1.ForgetResponse, error)
}

// Attribution is the Failure Attribution service.
type Attribution interface {
	Attribute(ctx context.Context, r *aiv1.AttributionRequest) (*aiv1.Attribution, error)
}

// Orchestrator is the OrchestratorService delegation API (agent self-delegation, docs/03 §5.1).
type Orchestrator interface {
	DelegateTask(ctx context.Context, r *orchestratorv1.DelegateTaskRequest) (*orchestratorv1.DelegateTaskResponse, error)
	GetDelegation(ctx context.Context, r *orchestratorv1.DelegationRef) (*orchestratorv1.Delegation, error)
	CancelDelegation(ctx context.Context, r *orchestratorv1.CancelDelegationRequest) (*orchestratorv1.Delegation, error)
}

// Set groups all clients.
type Set struct {
	Policy      Policy
	Evidence    Evidence
	Inbox       Inbox
	Events      Events
	Work        Work
	Tools       Tools
	Guard       Guard
	Context     Context
	Memory      Memory
	Attribution Attribution
	// Orchestrator: delegation requests of running agents (nil ⇒ agent.delegate is refused).
	Orchestrator Orchestrator
}

// ---------------------------------------------------------------- gRPC implementations

func call[Req any, Resp any](ctx context.Context, timeout time.Duration, f func(context.Context, Req, ...grpc.CallOption) (Resp, error), r Req) (Resp, error) {
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	return f(ctx, r)
}

func errOf(e *commonv1.Error) error {
	if e == nil || e.Code == commonv1.ErrorCode_ERROR_CODE_UNSPECIFIED {
		return nil
	}
	return herr.New(herr.FromProto(e.Code), "%s", e.Message)
}

// GRPCPolicy wraps PolicyServiceClient.
type GRPCPolicy struct {
	C       platformv1.PolicyServiceClient
	Timeout time.Duration
}

func (g GRPCPolicy) Evaluate(ctx context.Context, r *platformv1.PolicyRequest) (*platformv1.PolicyDecision, error) {
	return call(ctx, g.Timeout, g.C.Evaluate, r)
}

// GRPCEvidence wraps EvidenceServiceClient.
type GRPCEvidence struct {
	C       platformv1.EvidenceServiceClient
	Timeout time.Duration
}

func (g GRPCEvidence) Record(ctx context.Context, r *platformv1.RecordEvidenceRequest) (*platformv1.EvidenceRef, error) {
	return call(ctx, g.Timeout, g.C.Record, r)
}
func (g GRPCEvidence) EvaluateGates(ctx context.Context, r *platformv1.GatesRequest) (*platformv1.GatesResult, error) {
	return call(ctx, g.Timeout, g.C.EvaluateGates, r)
}

// GRPCInbox wraps InboxServiceClient.
type GRPCInbox struct {
	C       platformv1.InboxServiceClient
	Timeout time.Duration
}

func (g GRPCInbox) Ask(ctx context.Context, r *platformv1.AskRequest) (*platformv1.InboxItemRef, error) {
	return call(ctx, g.Timeout, g.C.Ask, r)
}
func (g GRPCInbox) RequestApproval(ctx context.Context, r *platformv1.ApprovalRequest) (*platformv1.InboxItemRef, error) {
	return call(ctx, g.Timeout, g.C.RequestApproval, r)
}
func (g GRPCInbox) Escalate(ctx context.Context, r *platformv1.EscalateRequest) (*platformv1.InboxItemRef, error) {
	return call(ctx, g.Timeout, g.C.Escalate, r)
}
func (g GRPCInbox) RecordIntervention(ctx context.Context, iv *structpb.Struct) error {
	e, err := call(ctx, g.Timeout, g.C.RecordIntervention, iv)
	if err != nil {
		return err
	}
	return errOf(e)
}

// GRPCEvents wraps EventServiceClient.
type GRPCEvents struct {
	C       platformv1.EventServiceClient
	Timeout time.Duration
}

func (g GRPCEvents) Append(ctx context.Context, e *commonv1.EventEnvelope) error {
	_, err := call(ctx, g.Timeout, g.C.Append, e)
	return err
}

// GRPCWork wraps WorkServiceClient.
type GRPCWork struct {
	C       platformv1.WorkServiceClient
	Timeout time.Duration
}

func (g GRPCWork) ValidateFencing(ctx context.Context, tenantID, taskID string, token int64) (bool, error) {
	r, err := call(ctx, g.Timeout, g.C.ValidateFencing, &platformv1.ValidateFencingRequest{TenantId: tenantID, TaskId: taskID, FencingToken: token})
	if err != nil {
		return false, err
	}
	return r.GetValid(), nil
}

// Validate implements state.LeaseValidator.
func (g GRPCWork) Validate(ctx context.Context, tenantID, taskID string, token int64) (bool, error) {
	return g.ValidateFencing(ctx, tenantID, taskID, token)
}

// GRPCTools wraps ToolGatewayClient.
type GRPCTools struct {
	C       toolsv1.ToolGatewayClient
	Timeout time.Duration
}

func (g GRPCTools) Catalog(ctx context.Context, r *toolsv1.CatalogRequest) (*toolsv1.CatalogResponse, error) {
	return call(ctx, g.Timeout, g.C.Catalog, r)
}
func (g GRPCTools) Invoke(ctx context.Context, r *toolsv1.InvokeRequest) (*toolsv1.ToolEnvelope, error) {
	return call(ctx, g.Timeout, g.C.Invoke, r)
}
func (g GRPCTools) Reconcile(ctx context.Context, r *toolsv1.ReconcileRequest) (*toolsv1.ToolEnvelope, error) {
	return call(ctx, g.Timeout, g.C.Reconcile, r)
}

// GRPCGuard wraps GuardServiceClient.
type GRPCGuard struct {
	C       guardv1.GuardServiceClient
	Timeout time.Duration
}

func (g GRPCGuard) AnalyzeShell(ctx context.Context, r *guardv1.ShellRequest) (*guardv1.ShellAnalysis, error) {
	return call(ctx, g.Timeout, g.C.AnalyzeShell, r)
}
func (g GRPCGuard) AuditEntropy(ctx context.Context, r *guardv1.EntropyRequest) (*guardv1.EntropyReport, error) {
	return call(ctx, g.Timeout, g.C.AuditEntropy, r)
}

// GRPCContext wraps ContextServiceClient.
type GRPCContext struct {
	C       aiv1.ContextServiceClient
	Timeout time.Duration
}

func (g GRPCContext) Assemble(ctx context.Context, r *aiv1.AssembleRequest) (*aiv1.ContextPackage, error) {
	return call(ctx, g.Timeout, g.C.Assemble, r)
}

// GRPCMemory wraps MemoryServiceClient.
type GRPCMemory struct {
	C       aiv1.MemoryServiceClient
	Timeout time.Duration
}

func (g GRPCMemory) Retrieve(ctx context.Context, r *aiv1.RetrieveRequest) (*aiv1.RetrieveResponse, error) {
	return call(ctx, g.Timeout, g.C.Retrieve, r)
}
func (g GRPCMemory) CaptureTaskEnd(ctx context.Context, r *aiv1.CaptureRequest) (*aiv1.CaptureResponse, error) {
	return call(ctx, g.Timeout, g.C.CaptureTaskEnd, r)
}
func (g GRPCMemory) CheckpointWorking(ctx context.Context, r *aiv1.WorkingCheckpointRequest) (*aiv1.WorkingCheckpoint, error) {
	return call(ctx, g.Timeout, g.C.CheckpointWorking, r)
}
func (g GRPCMemory) RestoreWorking(ctx context.Context, r *aiv1.WorkingRestoreRequest) (*aiv1.WorkingCheckpoint, error) {
	return call(ctx, g.Timeout, g.C.RestoreWorking, r)
}
func (g GRPCMemory) EndWorking(ctx context.Context, r *aiv1.WorkingRestoreRequest) (*aiv1.ForgetResponse, error) {
	return call(ctx, g.Timeout, g.C.EndWorking, r)
}

// GRPCAttribution wraps AttributionServiceClient.
type GRPCAttribution struct {
	C       aiv1.AttributionServiceClient
	Timeout time.Duration
}

func (g GRPCAttribution) Attribute(ctx context.Context, r *aiv1.AttributionRequest) (*aiv1.Attribution, error) {
	return call(ctx, g.Timeout, g.C.Attribute, r)
}

// GRPCOrchestrator wraps OrchestratorServiceClient (delegation subset).
type GRPCOrchestrator struct {
	C       orchestratorv1.OrchestratorServiceClient
	Timeout time.Duration
}

func (g GRPCOrchestrator) DelegateTask(ctx context.Context, r *orchestratorv1.DelegateTaskRequest) (*orchestratorv1.DelegateTaskResponse, error) {
	return call(ctx, g.Timeout, g.C.DelegateTask, r)
}
func (g GRPCOrchestrator) GetDelegation(ctx context.Context, r *orchestratorv1.DelegationRef) (*orchestratorv1.Delegation, error) {
	return call(ctx, g.Timeout, g.C.GetDelegation, r)
}
func (g GRPCOrchestrator) CancelDelegation(ctx context.Context, r *orchestratorv1.CancelDelegationRequest) (*orchestratorv1.Delegation, error) {
	return call(ctx, g.Timeout, g.C.CancelDelegation, r)
}

// Conns are the gRPC connections to siblings.
type Conns struct {
	Platform, Tools, Guard, AI *grpc.ClientConn
	// Orchestrator (optional): agent self-delegation.
	Orchestrator *grpc.ClientConn
}

// FromConns builds a Set from connections with a default per-call timeout.
func FromConns(c Conns, timeout time.Duration) *Set {
	s := &Set{}
	if c.Platform != nil {
		s.Policy = GRPCPolicy{platformv1.NewPolicyServiceClient(c.Platform), timeout}
		s.Evidence = GRPCEvidence{platformv1.NewEvidenceServiceClient(c.Platform), timeout}
		s.Inbox = GRPCInbox{platformv1.NewInboxServiceClient(c.Platform), timeout}
		s.Events = GRPCEvents{platformv1.NewEventServiceClient(c.Platform), timeout}
		s.Work = GRPCWork{platformv1.NewWorkServiceClient(c.Platform), timeout}
	}
	if c.Tools != nil {
		s.Tools = GRPCTools{toolsv1.NewToolGatewayClient(c.Tools), 5 * timeout}
	}
	if c.Guard != nil {
		s.Guard = GRPCGuard{guardv1.NewGuardServiceClient(c.Guard), timeout}
	}
	if c.AI != nil {
		s.Context = GRPCContext{aiv1.NewContextServiceClient(c.AI), 3 * timeout}
		s.Memory = GRPCMemory{aiv1.NewMemoryServiceClient(c.AI), timeout}
		s.Attribution = GRPCAttribution{aiv1.NewAttributionServiceClient(c.AI), 3 * timeout}
	}
	if c.Orchestrator != nil {
		s.Orchestrator = GRPCOrchestrator{orchestratorv1.NewOrchestratorServiceClient(c.Orchestrator), timeout}
	}
	return s
}
