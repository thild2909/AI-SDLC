package model

import (
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
)

// ---- Activity inputs/outputs (see internal/activities for the gRPC mapping). ----

type AssessRiskIn struct {
	Scope        Scope    `json:"scope"`
	WorkItemID   string   `json:"work_item_id,omitempty"`
	Title        string   `json:"title"`
	Description  string   `json:"description"`
	TouchedPaths []string `json:"touched_paths,omitempty"`
}

type RiskOut struct {
	Tier      domain.Tier     `json:"tier"`
	Autonomy  domain.Autonomy `json:"autonomy"`
	DecidedBy string          `json:"decided_by"`
	Reasons   []string        `json:"reasons,omitempty"`
}

type QA struct {
	QuestionID string `json:"question_id"`
	Question   string `json:"question"`
	Answer     string `json:"answer"`
}

type Question struct {
	QuestionID  string   `json:"question_id"`
	Text        string   `json:"text"`
	Options     []string `json:"options,omitempty"`
	Recommended string   `json:"recommended,omitempty"`
	Dimension   string   `json:"dimension,omitempty"`
	Blocking    bool     `json:"blocking"`
	// Rationale: why the answer matters (from the AI service, or set by the workflow); shown with the question.
	Rationale string `json:"rationale,omitempty"`
}

type ClarifyIn struct {
	Scope      Scope       `json:"scope"`
	WorkItemID string      `json:"work_item_id"`
	Request    string      `json:"request"`
	Answered   []QA        `json:"answered,omitempty"`
	Tier       domain.Tier `json:"tier"`
}

// DiscoverOut is the discovery brief (SDLC stage 1) shown in the G0 discovery sign-off (wil-discovery-signoff).
type DiscoverOut struct {
	Brief          map[string]any `json:"brief,omitempty"`
	Ready          bool           `json:"ready"`
	Phase          string         `json:"phase,omitempty"`
	Gaps           []string       `json:"gaps,omitempty"`
	RequiredTopics []string       `json:"required_topics,omitempty"`
}

// DiscoveryEvidenceIn records one discovery brief as `discovery_brief` evidence bound to the work item (gate G0 input,
// wil-g0-evaluation). Round numbers the sign-off rounds so every re-run brief is a new evidence version.
type DiscoveryEvidenceIn struct {
	Scope      Scope       `json:"scope"`
	WorkItemID string      `json:"work_item_id"`
	Tier       domain.Tier `json:"tier"`
	Round      int         `json:"round"`
	Brief      DiscoverOut `json:"brief"`
}

type ClarifyOut struct {
	Ambiguity    float64    `json:"ambiguity"`
	Threshold    float64    `json:"threshold"`
	Questions    []Question `json:"questions,omitempty"`
	ReadyForSpec bool       `json:"ready_for_spec"`
}

type AskIn struct {
	Scope      Scope      `json:"scope"`
	WorkItemID string     `json:"work_item_id"`
	TaskID     string     `json:"task_id,omitempty"`
	Questions  []Question `json:"questions"`
	SLAMinutes int32      `json:"sla_minutes"`
}

type AskedQuestion struct {
	Question    Question `json:"question"`
	InboxItemID string   `json:"inbox_item_id"`
}

type AcceptanceCriterion struct {
	ID       string   `json:"id"`
	Stmt     string   `json:"statement"`
	Given    string   `json:"given,omitempty"`
	When     string   `json:"when,omitempty"`
	Then     string   `json:"then,omitempty"`
	Methods  []string `json:"verification_methods,omitempty"`
	MinProof int32    `json:"min_proof_level"`
}

type Spec struct {
	SpecID        string                `json:"spec_id"`
	Version       int32                 `json:"version"`
	Goal          string                `json:"goal"`
	NonGoals      []string              `json:"non_goals,omitempty"`
	Behaviors     []string              `json:"behaviors_ears,omitempty"`
	Rules         []string              `json:"rules,omitempty"`
	Acceptance    []AcceptanceCriterion `json:"acceptance,omitempty"`
	OpenQuestions []Question            `json:"open_questions,omitempty"`
	Constraints   []string              `json:"constraints,omitempty"`
	// Requirements: typed BR/FR/NFR requirements (SDLC stage 1), carried unchanged to PlanWork and the spec approval
	Requirements []Requirement `json:"requirements,omitempty"`
}

// Requirement is a typed requirement of the spec (kind business | functional | non_functional).
type Requirement struct {
	ID             string   `json:"id"`
	Kind           string   `json:"kind"`
	Text           string   `json:"text"`
	Priority       string   `json:"priority,omitempty"`
	AcceptanceRefs []string `json:"acceptance_refs,omitempty"`
	Source         string   `json:"source,omitempty"`
}

// ACIDs lists the acceptance-criterion ids.
func (s Spec) ACIDs() []string {
	out := make([]string, 0, len(s.Acceptance))
	for _, a := range s.Acceptance {
		out = append(out, a.ID)
	}
	return out
}

// BlockingOpenQuestions counts blocking open questions (G1 blocks on them).
func (s Spec) BlockingOpenQuestions() []Question {
	var out []Question
	for _, q := range s.OpenQuestions {
		if q.Blocking {
			out = append(out, q)
		}
	}
	return out
}

type DraftSpecIn struct {
	Scope      Scope       `json:"scope"`
	WorkItemID string      `json:"work_item_id"`
	Request    string      `json:"request"`
	Answered   []QA        `json:"answered,omitempty"`
	Tier       domain.Tier `json:"tier"`
	SpecID     string      `json:"spec_id"`
	Version    int32       `json:"version"`
}

type ReplayIn struct {
	Scope Scope `json:"scope"`
	Spec  Spec  `json:"spec"`
	// WorkItemID (optional, activity-only: older histories carry none) defaults to the spec id without "SPEC-".
	WorkItemID string `json:"work_item_id,omitempty"`
}

type ReplayOut struct {
	Score float64  `json:"score"`
	Gaps  []string `json:"gaps,omitempty"`
}

type SpecGateIn struct {
	Scope      Scope       `json:"scope"`
	WorkItemID string      `json:"work_item_id"`
	Tier       domain.Tier `json:"tier"`
	Spec       Spec        `json:"spec"`
	Replay     ReplayOut   `json:"replay"`
	Ambiguity  float64     `json:"ambiguity"`
}

type ApprovalIn struct {
	Scope      Scope             `json:"scope"`
	WorkItemID string            `json:"work_item_id"`
	TaskID     string            `json:"task_id,omitempty"`
	Action     string            `json:"action"`
	SideEffect domain.SideEffect `json:"side_effect_class"`
	Package    map[string]any    `json:"package,omitempty"`
	SLAMinutes int32             `json:"sla_minutes"`
}

type EscalateIn struct {
	Scope     Scope          `json:"scope"`
	TaskID    string         `json:"task_id"` // task id, or the work item id for work-item level escalations
	Reason    string         `json:"reason"`
	Diagnosis map[string]any `json:"diagnosis,omitempty"`
}

type PlanWorkIn struct {
	Scope      Scope       `json:"scope"`
	WorkItemID string      `json:"work_item_id"`
	Spec       Spec        `json:"spec"`
	Tier       domain.Tier `json:"tier"`
	// Notes carry re-planning context (execution failure, attribution, human guidance). PlanWorkRequest has no notes
	// field (no proto edits), so the activity appends them to the spec constraints as "REPLAN CONTEXT: …".
	Notes []string `json:"notes,omitempty"`
}

type UpsertPlanIn struct {
	Scope      Scope       `json:"scope"`
	WorkItemID string      `json:"work_item_id"`
	Tier       domain.Tier `json:"tier"`
	SpecID     string      `json:"spec_id"`
	SpecVer    int32       `json:"spec_version"`
	Plan       domain.Plan `json:"plan"`
	Findings   []string    `json:"findings,omitempty"`
	// PlanRound: 0 for the first plan of a work item; a re-plan / rework round > 0 seals a new platform plan id that
	// supersedes the started one (a started plan is immutable).
	PlanRound int `json:"plan_round,omitempty"`
}

type UpsertPlanOut struct {
	PlanID  string            `json:"plan_id"`
	TaskIDs map[string]string `json:"task_ids,omitempty"` // planned id → platform task id
}

type WorkItemTransitionIn struct {
	TenantID   string `json:"tenant_id"`
	WorkItemID string `json:"work_item_id"`
	To         string `json:"to"`
	Reason     string `json:"reason"`
}

type TaskTransitionIn struct {
	TenantID        string `json:"tenant_id"`
	TaskID          string `json:"task_id"`
	To              string `json:"to"`
	Reason          string `json:"reason"`
	FencingToken    int64  `json:"fencing_token,omitempty"`
	GateSummaryHash string `json:"gate_summary_hash,omitempty"`
}

type ClaimIn struct {
	TenantID string `json:"tenant_id"`
	TaskID   string `json:"task_id"`
	Holder   string `json:"holder"`
	TTLSec   int32  `json:"ttl_sec"`
}

type Lease struct {
	TaskID       string `json:"task_id"`
	Granted      bool   `json:"granted"`
	FencingToken int64  `json:"fencing_token"`
	ExpiresAt    string `json:"expires_at"`
}

type GatesIn struct {
	Scope      Scope       `json:"scope"`
	TaskID     string      `json:"task_id,omitempty"`
	WorkItemID string      `json:"work_item_id"`
	Tier       domain.Tier `json:"tier"`
	Gates      []string    `json:"gates"`
}

// Graph run protocol (AgentGraphService) — node and run statuses the orchestrator understands.
const (
	GraphRunning     = "running"
	GraphInterrupted = "interrupted"
	GraphCompleted   = "completed"
	GraphFailed      = "failed"
	GraphCancelled   = "cancelled"

	NodePending        = "pending"
	NodeLeaseRequested = "lease_requested"
	// HarnessOutcomePrefix: a graph node outcome is the harness Outcome name (OUTCOME_*) once it ran a session
	HarnessOutcomePrefix     = "OUTCOME_"
	NodeRunning              = "running"
	NodeAwaitingVerification = "awaiting_verification"
	NodeNeedsInput           = "needs_input"
	NodeCompleted            = "completed"
	NodeFailed               = "failed"

	// needs_input kinds (GraphNode.InputKind)
	InputKindApproval        = "approval"         // graph gate: needs_human before the task runs
	InputKindEscalation      = "escalation"       // harness ESCALATED (Inbox escalation item: retry | cancel)
	InputKindSessionApproval = "session_approval" // harness PAUSED on an in-session approval (Inbox approval item)
)

type GraphNode struct {
	TaskID      string   `json:"task_id"`
	Status      string   `json:"status"`
	Outcome     string   `json:"outcome,omitempty"`
	EvidenceIDs []string `json:"evidence_ids,omitempty"`
	SessionID   string   `json:"session_id,omitempty"`
	// InboxItemID (needs_input only): the Inbox item the harness already opened for this node (escalation or in-session
	// approval) — the orchestrator waits on it instead of asking a second question. InputKind: approval | escalation.
	InboxItemID string `json:"inbox_item_id,omitempty"`
	InputKind   string `json:"input_kind,omitempty"`
	// HeadCommit / DiffRef: the task's sealed result in the work item's integration repository.
	HeadCommit string `json:"head_commit,omitempty"`
	DiffRef    string `json:"diff_ref,omitempty"`
}

type GraphSnapshot struct {
	ThreadID        string      `json:"thread_id"`
	Status          string      `json:"status"`
	Nodes           []GraphNode `json:"nodes,omitempty"`
	InterruptReason string      `json:"interrupt_reason,omitempty"`
}

type StartGraphIn struct {
	Scope      Scope       `json:"scope"`
	WorkItemID string      `json:"work_item_id"`
	Plan       domain.Plan `json:"plan"`
	Spec       Spec        `json:"spec"`
	RepoRef    string      `json:"repo_ref"`
	BaseCommit string      `json:"base_commit"`
}

type LeaseRenewal struct {
	TaskID       string `json:"task_id"` // platform task id
	Holder       string `json:"holder"`
	FencingToken int64  `json:"fencing_token"`
	TTLSec       int32  `json:"ttl_sec"`
}

type AwaitGraphIn struct {
	TenantID     string         `json:"tenant_id"`
	ThreadID     string         `json:"thread_id"`
	PollInterval time.Duration  `json:"poll_interval"`
	Renew        []LeaseRenewal `json:"renew,omitempty"`
}

type AwaitGraphOut struct {
	Snapshot GraphSnapshot `json:"snapshot"`
	Renewed  []Lease       `json:"renewed,omitempty"`
	// Lost lists platform task ids whose lease could not be renewed under the same token (expired / reclaimed).
	Lost []string `json:"lost,omitempty"`
}

type ResumeGraphIn struct {
	TenantID string         `json:"tenant_id"`
	ThreadID string         `json:"thread_id"`
	Input    map[string]any `json:"input"`
}

type ConsolidateIn struct {
	Scope Scope  `json:"scope"`
	Mode  string `json:"mode"`
}

type ConsolidateOut struct {
	JobID          string `json:"job_id"`
	Patterns       int32  `json:"patterns"`
	SkillProposals int32  `json:"skill_proposals"`
}

type EventIn struct {
	TenantID       string         `json:"tenant_id"`
	ProjectID      string         `json:"project_id"`
	WorkItemID     string         `json:"work_item_id"`
	TaskID         string         `json:"task_id,omitempty"`
	Type           string         `json:"type"`
	Payload        map[string]any `json:"payload,omitempty"`
	IdempotencyKey string         `json:"idempotency_key"`
	CorrelationID  string         `json:"correlation_id"`
}

type SweepOut struct {
	Workflows int `json:"workflows"`
	Expired   int `json:"expired"`
}

// ---- Work item result publishing (wil-publish-result)

// ResultHead is one task's sealed result in the work item's integration repository (refs/heads/task/<task>).
type ResultHead struct {
	TaskID     string `json:"task_id"`     // plan task id
	PlatformID string `json:"platform_id"` // platform task id
	Role       string `json:"role,omitempty"`
	HeadCommit string `json:"head_commit"`
}

// PublishResultIn: merge the task heads (plan order) into refs/heads/wi/<work item> of the work item's integration
// repository, then record the work-item workspace_diff (base_commit..merged head) and its change set.
type PublishResultIn struct {
	Scope      Scope        `json:"scope"`
	WorkItemID string       `json:"work_item_id"`
	Title      string       `json:"title"`
	RepoRef    string       `json:"repo_ref,omitempty"`
	BaseCommit string       `json:"base_commit,omitempty"`
	Tier       domain.Tier  `json:"tier,omitempty"`
	Heads      []ResultHead `json:"heads"`
}

type PublishResultOut struct {
	Published   bool   `json:"published"`
	Branch      string `json:"branch,omitempty"`      // refs/heads/wi/<work item>
	HeadCommit  string `json:"head_commit,omitempty"` // merged head
	BaseCommit  string `json:"base_commit,omitempty"`
	EvidenceID  string `json:"evidence_id,omitempty"`   // work-item workspace_diff evidence
	ChangeSetID string `json:"change_set_id,omitempty"` // reviews change set of the result
	Files       int32  `json:"files,omitempty"`
	Additions   int32  `json:"additions,omitempty"`
	Deletions   int32  `json:"deletions,omitempty"`
	Reason      string `json:"reason,omitempty"` // why nothing was published (not configured, no changes, …)
	// NotConfigured: this worker has no result publisher (MSN_HARNESS_ADDR unset — dev/test without an integration
	// repository). Publishing is then skipped without blocking; a configured publisher that fails blocks (wil-publish-blocking).
	NotConfigured bool `json:"not_configured,omitempty"`
	// Result push (harness MSN_HARNESS_RESULT_PUSH, cloned repositories only): the merged head was pushed to
	// <PushRemote>:refs/heads/<PushedBranch>. Empty PushedBranch ⇒ not pushed (PushSkipped / PushError say why).
	PushedBranch  string `json:"pushed_branch,omitempty"`
	PushRemote    string `json:"push_remote,omitempty"`
	PushError     string `json:"push_error,omitempty"`
	PushSkipped   string `json:"push_skipped,omitempty"`
	DefaultBranch string `json:"default_branch,omitempty"`
}

// PullRequestIn: open (or find) THE pull request of a work item's pushed result branch (wil-pull-request), through the
// platform (WorkService.OpenResultPullRequest → Tool Gateway pr.publish_result; credentials stay in the gateway).
type PullRequestIn struct {
	Scope      Scope  `json:"scope"`
	WorkItemID string `json:"work_item_id"`
	Title      string `json:"title"`
	Remote     string `json:"remote"`
	Branch     string `json:"branch"`
	BaseBranch string `json:"base_branch,omitempty"`
	HeadCommit string `json:"head_commit,omitempty"`
}

// PullRequestOut: the work item's pull request, or why none was opened (best effort, never blocking).
type PullRequestOut struct {
	Opened  bool   `json:"opened"`
	Number  int32  `json:"number,omitempty"`
	URL     string `json:"url,omitempty"`
	State   string `json:"state,omitempty"`
	Repo    string `json:"repo,omitempty"`
	Created bool   `json:"created,omitempty"` // false ⇒ an existing PR was reused
	Reason  string `json:"reason,omitempty"`  // why no PR (approval required, not GitHub, not configured, …)
	// NotConfigured: this worker has no platform pull request client.
	NotConfigured bool `json:"not_configured,omitempty"`
}

// MergeResultIn: merge THE result pull request of a work item after its release approval (wil-merge-result), through
// the platform (WorkService.MergeResultPullRequest → Tool Gateway pr.merge_result; credentials stay in the gateway).
type MergeResultIn struct {
	Scope       Scope       `json:"scope"`
	WorkItemID  string      `json:"work_item_id"`
	Repo        string      `json:"repo,omitempty"`
	Number      int32       `json:"number,omitempty"`
	HeadCommit  string      `json:"head_commit,omitempty"`  // the integrated result head the release approval covered
	MergeMethod string      `json:"merge_method,omitempty"` // squash (default) | merge | rebase
	Tier        domain.Tier `json:"tier,omitempty"`
}

// MergeResultOut: merged (Sha/MergedAt), skipped (nothing to merge here: no PR / not configured) or neither — refused
// or failed (Reason; Conflict = because of the PR state), which the lifecycle escalates (retry | cancel | rework).
type MergeResultOut struct {
	Merged        bool   `json:"merged"`
	AlreadyMerged bool   `json:"already_merged,omitempty"`
	Sha           string `json:"sha,omitempty"`
	MergedAt      string `json:"merged_at,omitempty"`
	MergeMethod   string `json:"merge_method,omitempty"`
	Skipped       bool   `json:"skipped,omitempty"`
	Reason        string `json:"reason,omitempty"`
	Conflict      bool   `json:"conflict,omitempty"`
	Number        int32  `json:"number,omitempty"`
	URL           string `json:"url,omitempty"`
	Repo          string `json:"repo,omitempty"`
}

// ResultPreviewIn: build and run the work item's integrated result in the preview sandbox (platform
// WorkService.PrepareResultPreview → preview runner) and wait until it runs or fails (wil-preview-gate).
type ResultPreviewIn struct {
	Scope      Scope         `json:"scope"`
	WorkItemID string        `json:"work_item_id"`
	HeadCommit string        `json:"head_commit"`
	Timeout    time.Duration `json:"timeout"`        // give up waiting after this (TimedOut)
	Poll       time.Duration `json:"poll,omitempty"` // 0 ⇒ 5 s
}

// ResultPreviewOut: the preview's final state. Not Configured / not CanRun / Pending ⇒ there is nothing to gate on.
type ResultPreviewOut struct {
	Configured  bool   `json:"configured"`
	CanRun      bool   `json:"can_run"`
	Pending     bool   `json:"pending,omitempty"`
	Reason      string `json:"reason,omitempty"`
	ChangeSetID string `json:"change_set_id,omitempty"`
	Commit      string `json:"commit,omitempty"`
	PreviewID   string `json:"preview_id,omitempty"`
	Status      string `json:"status,omitempty"` // ready | failed | … (last seen)
	Framework   string `json:"framework,omitempty"`
	Error       string `json:"error,omitempty"`
	Logs        string `json:"logs,omitempty"` // log tail of a failed build
	URL         string `json:"url,omitempty"`
	TimedOut    bool   `json:"timed_out,omitempty"`
}
