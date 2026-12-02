package model

import (
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/deploy"
)

// Release workflows (deployments module).
const (
	ReleaseWorkflowName  = "ReleaseWorkflow"
	RollbackWorkflowName = "RollbackWorkflow"
	// SignalRollback asks a running ReleaseWorkflow to roll back (manual, one click in the console).
	SignalRollback = "rollback"
	// SignalReleaseVerified is sent by ReleaseWorkflow to WorkItemLifecycle after a successful deployment (internal).
	SignalReleaseVerified = "release_verified"
	// SignalReleaseRolledBack is sent by ReleaseWorkflow to WorkItemLifecycle when a deployment of a release containing
	// the work item was rolled back (internal): the item really was rolled back and goes back for rework.
	SignalReleaseRolledBack = "release_rolled_back"
	ReleaseActor            = "system:release-workflow"
)

// ReleaseSignals are the facade signals accepted for release / rollback workflows.
var ReleaseSignals = []string{SignalApprovalDecided, SignalCancel, SignalRollback}

// ReleaseWorkflowID is the id of the ReleaseWorkflow of one deployment run.
func ReleaseWorkflowID(tenantID, deploymentID string) string {
	return "rel-" + tenantID + "-" + deploymentID
}

// RollbackWorkflowID is the id of a manual RollbackWorkflow for a deployment run.
func RollbackWorkflowID(tenantID, deploymentID string) string {
	return "rb-" + tenantID + "-" + deploymentID
}

// Release statuses (ReleaseResult.Status; mirror the platform release statuses).
const (
	RelPendingApproval = "pending_approval"
	RelApproved        = "approved"
	RelRejected        = "rejected"
	RelDeploying       = "deploying"
	RelVerifying       = "verifying"
	RelReleased        = "released"
	RelFailed          = "failed"
	RelRolledBack      = "rolled_back"
	RelCancelled       = "cancelled"
	RelExpired         = "expired" // approval timed out (platform status: rejected)
)

// Release phases.
const (
	RelPhasePrepare  = "preparing"
	RelPhaseFrozen   = "frozen"
	RelPhaseApproval = "awaiting_approval"
	RelPhaseDeploy   = "deploying"
	RelPhaseVerify   = "verifying"
	RelPhaseRollback = "rolling_back"
	RelPhaseDone     = "done"
)

// ReleaseOptions tune the release workflow (copied into the input at start).
type ReleaseOptions struct {
	ApprovalTimeout time.Duration `json:"approval_timeout"`
	FreezeMaxWait   time.Duration `json:"freeze_max_wait"`
	VerifyTimeout   time.Duration `json:"verify_timeout"`
	DeployTimeout   time.Duration `json:"deploy_timeout"`
}

// WithDefaults fills zero values.
func (o ReleaseOptions) WithDefaults() ReleaseOptions {
	if o.ApprovalTimeout <= 0 {
		o.ApprovalTimeout = 48 * time.Hour
	}
	if o.FreezeMaxWait <= 0 {
		o.FreezeMaxWait = 24 * time.Hour
	}
	if o.VerifyTimeout <= 0 {
		o.VerifyTimeout = 30 * time.Minute
	}
	if o.DeployTimeout <= 0 {
		o.DeployTimeout = time.Hour
	}
	return o
}

// ReleaseInput starts ReleaseWorkflow.
type ReleaseInput struct {
	Scope        Scope          `json:"scope"`
	ReleaseID    string         `json:"release_id"`
	DeploymentID string         `json:"deployment_id"`
	Options      ReleaseOptions `json:"options"`
}

// RollbackInput starts RollbackWorkflow (manual rollback after the release workflow finished).
type RollbackInput struct {
	Scope        Scope          `json:"scope"`
	ReleaseID    string         `json:"release_id"`
	DeploymentID string         `json:"deployment_id"`
	Reason       string         `json:"reason"`
	Actor        string         `json:"actor"`
	Options      ReleaseOptions `json:"options"`
}

// ReleaseRef identifies one deployment run.
type ReleaseRef struct {
	TenantID     string `json:"tenant_id"`
	ReleaseID    string `json:"release_id"`
	DeploymentID string `json:"deployment_id"`
}

// ReleaseWorkItem is a work item included in the release.
type ReleaseWorkItem struct {
	WorkItemID  string   `json:"work_item_id"`
	Title       string   `json:"title"`
	Tier        string   `json:"tier"`
	Status      string   `json:"status"`
	GatesPassed bool     `json:"gates_passed"`
	Reasons     []string `json:"reasons,omitempty"`
}

// RollbackPlan is the recorded rollback plan of a deployment.
type RollbackPlan struct {
	Strategy             string            `json:"strategy"` // redeploy_previous | undeploy | none
	ToReleaseID          string            `json:"to_release_id,omitempty"`
	ToVersion            string            `json:"to_version,omitempty"`
	Artifacts            []deploy.Artifact `json:"artifacts,omitempty"`
	Steps                []string          `json:"steps,omitempty"`
	PreviousDeploymentID string            `json:"previous_deployment_id,omitempty"`
}

// ReleasePlan = ReleaseService.PrepareRelease (pre-checks + target + rollback plan).
type ReleasePlan struct {
	ReleaseID         string            `json:"release_id"`
	Version           string            `json:"version"`
	ProjectID         string            `json:"project_id"`
	DeploymentID      string            `json:"deployment_id"`
	EnvironmentID     string            `json:"environment_id"`
	EnvironmentName   string            `json:"environment_name"`
	EnvironmentKind   string            `json:"environment_kind"`
	Production        bool              `json:"production"`
	MaxTier           string            `json:"max_tier"`
	Driver            string            `json:"driver"`
	TargetConfig      string            `json:"target_config"` // JSON object
	Artifacts         []deploy.Artifact `json:"artifacts,omitempty"`
	WorkItems         []ReleaseWorkItem `json:"work_items,omitempty"`
	Rollback          RollbackPlan      `json:"rollback_plan"`
	RequiredApprovals int               `json:"required_approvals"`
	Ready             bool              `json:"ready"`
	Blockers          []string          `json:"blockers,omitempty"`
	FrozenUntil       string            `json:"frozen_until,omitempty"`
	ReleaseStatus     string            `json:"release_status,omitempty"`
	DeploymentStatus  string            `json:"deployment_status,omitempty"`
}

type ReleaseTransitionIn struct {
	Ref    ReleaseRef     `json:"ref"`
	To     string         `json:"to"`
	Reason string         `json:"reason"`
	Actor  string         `json:"actor"`
	Detail map[string]any `json:"detail,omitempty"`
}

type ReleaseApprovalOut struct {
	InboxItemID       string `json:"inbox_item_id"`
	ApprovalID        string `json:"approval_id"`
	RequiredApprovals int    `json:"required_approvals"`
	AutoApproved      bool   `json:"auto_approved"`
	PackageHash       string `json:"package_hash,omitempty"`
}

type ApprovalStatusIn struct {
	TenantID   string `json:"tenant_id"`
	ApprovalID string `json:"approval_id"`
}

type ApprovalStatusOut struct {
	Decision          string   `json:"decision"` // pending | approved | rejected | expired
	Approvers         []string `json:"approvers,omitempty"`
	RequiredApprovals int      `json:"required_approvals"`
	Rationale         string   `json:"rationale,omitempty"`
}

// RunDeploymentIn: one driver run, logs go to LogDeploymentID.
type RunDeploymentIn struct {
	TenantID          string            `json:"tenant_id"`
	ReleaseID         string            `json:"release_id"`
	DeploymentID      string            `json:"deployment_id"`
	Environment       string            `json:"environment"`
	Driver            string            `json:"driver"`
	Config            string            `json:"config"`
	Mode              deploy.Mode       `json:"mode"`
	Version           string            `json:"version"`
	Artifacts         []deploy.Artifact `json:"artifacts,omitempty"`
	RollbackToVersion string            `json:"rollback_to_version,omitempty"`
}

type RunDeploymentOut struct {
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	LogLines int    `json:"log_lines"`
}

type VerifyIn struct {
	TenantID     string `json:"tenant_id"`
	DeploymentID string `json:"deployment_id"`
	Driver       string `json:"driver"`
	Config       string `json:"config"`
}

type VerifyOut struct {
	Healthy bool                `json:"healthy"`
	Passed  bool                `json:"passed"`
	Kinds   []deploy.KindResult `json:"kinds"`
	Failure string              `json:"failure,omitempty"`
}

type RecordEvidenceIn struct {
	TenantID     string            `json:"tenant_id"`
	DeploymentID string            `json:"deployment_id"`
	Result       deploy.KindResult `json:"result"`
}

type RecordEvidenceOut struct {
	EvidenceID  string   `json:"evidence_id"`
	Method      string   `json:"method"`
	WorkItemIDs []string `json:"work_item_ids,omitempty"`
}

type StartRollbackIn struct {
	Ref         ReleaseRef `json:"ref"`
	Trigger     string     `json:"trigger"` // automatic | manual
	Reason      string     `json:"reason"`
	RequestedBy string     `json:"requested_by"`
}

type RollbackRunOut struct {
	RollbackID           string       `json:"rollback_id"`
	RollbackDeploymentID string       `json:"rollback_deployment_id"`
	Plan                 RollbackPlan `json:"plan"`
	Driver               string       `json:"driver"`
	Config               string       `json:"config"`
	EnvironmentID        string       `json:"environment_id"`
}

type RunRollbackIn struct {
	TenantID    string         `json:"tenant_id"`
	ReleaseID   string         `json:"release_id"`
	Environment string         `json:"environment"`
	Run         RollbackRunOut `json:"run"`
}

type FinishRollbackIn struct {
	TenantID   string `json:"tenant_id"`
	RollbackID string `json:"rollback_id"`
	Succeeded  bool   `json:"succeeded"`
	Error      string `json:"error,omitempty"`
}

type FinalizeIn struct {
	TenantID     string   `json:"tenant_id"`
	DeploymentID string   `json:"deployment_id"`
	WorkItemIDs  []string `json:"work_item_ids"`
}

type Finalization struct {
	WorkItemID string `json:"work_item_id"`
	Status     string `json:"status"`
	Reason     string `json:"reason,omitempty"`
}

// ReleaseResult is the ReleaseWorkflow / RollbackWorkflow result.
type ReleaseResult struct {
	Status      string   `json:"status"`
	Phase       string   `json:"phase"`
	Reason      string   `json:"reason,omitempty"`
	EvidenceIDs []string `json:"evidence_ids,omitempty"`
	RollbackID  string   `json:"rollback_id,omitempty"`
}

// ReleaseDescribe is returned by the `describe` query of release workflows.
type ReleaseDescribe struct {
	Phase             string              `json:"phase"`
	Status            string              `json:"status"`
	PendingSignals    []string            `json:"pending_signals"`
	ReleaseID         string              `json:"release_id"`
	DeploymentID      string              `json:"deployment_id"`
	Version           string              `json:"version,omitempty"`
	Environment       string              `json:"environment,omitempty"`
	Production        bool                `json:"production"`
	MaxTier           string              `json:"max_tier,omitempty"`
	RequiredApprovals int                 `json:"required_approvals"`
	InboxItemID       string              `json:"inbox_item_id,omitempty"`
	Approvers         []string            `json:"approvers,omitempty"`
	EvidenceIDs       []string            `json:"evidence_ids,omitempty"`
	RollbackID        string              `json:"rollback_id,omitempty"`
	Reason            string              `json:"reason,omitempty"`
	Ignored           []IgnoredSignalNote `json:"ignored_signals,omitempty"`
}
