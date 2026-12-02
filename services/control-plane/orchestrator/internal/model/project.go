package model

import "time"

// ProjectLifecycle ("Human as Requester", docs/modules/project-orchestrator.md): the project-level Master Orchestrator
// that turns one natural-language request into an epic → PRD → features → stories, schedules the stories through
// WorkItemLifecycle (platform intake), handles their outcomes, accepts, releases and delivers the project.
const (
	ProjectWorkflowName = "ProjectLifecycle"
	ProjectActor        = "system:project-orchestrator"
)

// ProjectWorkflowID is the deterministic id of a project run's workflow (the platform puts the same id on the epic's
// orchestration row, so the requester's answers on the epic's Inbox items are signalled here).
func ProjectWorkflowID(tenantID, runID string) string { return "prj-" + tenantID + "-" + runID }

// Project phases (work.project_runs.phase; console timeline).
const (
	PrjPhaseIntake           = "intake"
	PrjPhaseDiscovery        = "discovery"
	PrjPhaseClarifying       = "clarifying"
	PrjPhasePRD              = "prd"
	PrjPhaseAwaitPRD         = "awaiting_prd_confirmation"
	PrjPhaseDecomposing      = "decomposing"
	PrjPhaseAwaitBacklog     = "awaiting_backlog_acceptance"
	PrjPhaseEstimating       = "estimating"
	PrjPhaseDelivering       = "delivering"
	PrjPhaseAwaitRequester   = "awaiting_requester"
	PrjPhaseAcceptance       = "acceptance"
	PrjPhaseReleasing        = "releasing"
	PrjPhaseMonitoring       = "monitoring"
	PrjPhaseDelivered        = "delivered"
	PrjStatusRunning         = "running"
	PrjStatusWaitingUser     = "waiting_user"
	PrjStatusStopped         = "stopped"
	ProjectActionPRD         = "project.prd"
	ProjectActionBacklog     = "project.backlog_accept"
	ProjectActionBudget      = "project.budget"
	ProjectActionRelease     = "project.release"
	ProjectActionAcceptance  = "project.acceptance"
	ProjectActionEscalation  = "project.escalation"
	ProjectModeRequester     = "requester"
	ProjectModeSupervised    = "supervised"
	ProjectStoryWorkflowDone = "done"
)

// ProjectBudget: stop conditions of a run (zero = unlimited / default). JSON keys match the platform (camelCase).
type ProjectBudget struct {
	MaxUSD            float64 `json:"maxUsd,omitempty"`
	MaxTokens         int64   `json:"maxTokens,omitempty"`
	DeadlineAt        string  `json:"deadlineAt,omitempty"` // RFC 3339
	MaxRounds         int     `json:"maxRounds,omitempty"`  // scheduler polling rounds
	MaxReworkPerStory int     `json:"maxReworkPerStory,omitempty"`
	WipLimit          int     `json:"wipLimit,omitempty"`
	IncludeShould     *bool   `json:"includeShould,omitempty"`
}

// ProjectOptions tunes the workflow (part of the input: a running workflow keeps its values).
type ProjectOptions struct {
	PollInterval     time.Duration `json:"poll_interval"`
	AnswerTimeout    time.Duration `json:"answer_timeout"`
	ApprovalTimeout  time.Duration `json:"approval_timeout"`
	MaxClarifyRounds int           `json:"max_clarify_rounds"`
	MaxQuestions     int           `json:"max_questions"` // blocking business questions asked per round
	MaxPRDRevisions  int           `json:"max_prd_revisions"`
	ReleaseTimeout   time.Duration `json:"release_timeout"`
	MaxFeatures      int           `json:"max_features"`
	MaxStories       int           `json:"max_stories_per_feature"`
}

// WithDefaults fills zero values.
func (o ProjectOptions) WithDefaults() ProjectOptions {
	if o.PollInterval <= 0 {
		o.PollInterval = time.Minute
	}
	if o.AnswerTimeout <= 0 {
		o.AnswerTimeout = 72 * time.Hour
	}
	if o.ApprovalTimeout <= 0 {
		o.ApprovalTimeout = 7 * 24 * time.Hour
	}
	if o.MaxClarifyRounds <= 0 {
		o.MaxClarifyRounds = 3
	}
	if o.MaxQuestions <= 0 {
		o.MaxQuestions = 5
	}
	if o.MaxPRDRevisions <= 0 {
		o.MaxPRDRevisions = 2
	}
	if o.ReleaseTimeout <= 0 {
		o.ReleaseTimeout = 7 * 24 * time.Hour
	}
	if o.MaxFeatures <= 0 {
		o.MaxFeatures = 8
	}
	if o.MaxStories <= 0 {
		o.MaxStories = 8
	}
	return o
}

// WithDefaults fills the budget's bounds that are always on.
func (b ProjectBudget) WithDefaults() ProjectBudget {
	if b.MaxRounds <= 0 {
		b.MaxRounds = 2000
	}
	if b.MaxReworkPerStory < 0 {
		b.MaxReworkPerStory = 0
	} else if b.MaxReworkPerStory == 0 {
		b.MaxReworkPerStory = 2
	}
	if b.WipLimit <= 0 {
		b.WipLimit = 3
	}
	return b
}

// ProjectInput is the ProjectLifecycle input (OrchestratorService.StartProject).
type ProjectInput struct {
	Scope          Scope          `json:"scope"`
	RunID          string         `json:"run_id"`
	EpicWorkItemID string         `json:"epic_work_item_id"`
	Title          string         `json:"title"`
	Request        string         `json:"request"`
	Mode           string         `json:"mode"` // supervised | requester
	Budget         ProjectBudget  `json:"budget"`
	Options        ProjectOptions `json:"options"`
}

// ProjectStepIn calls msn.platform.v1.ProjectRunService.Step.
type ProjectStepIn struct {
	Scope          Scope          `json:"scope"`
	RunID          string         `json:"run_id"`
	Step           string         `json:"step"`
	Input          map[string]any `json:"input,omitempty"`
	IdempotencyKey string         `json:"idempotency_key,omitempty"`
}

// ProjectStory is one backlog node returned by the `stories` step.
type ProjectStory struct {
	WorkItemID     string   `json:"workItemId"`
	Title          string   `json:"title"`
	Level          string   `json:"level"`
	Priority       string   `json:"priority"`
	Status         string   `json:"status"`
	DependsOn      []string `json:"dependsOn"`
	Orchestration  string   `json:"orchestration"`
	ReworkRound    int      `json:"reworkRound"`
	WorkflowStatus string   `json:"workflowStatus"` // status of the story's WorkItemLifecycle when it ended ("" = running / unknown)
}

// ProjectStoryState is the workflow's own bookkeeping per story.
type ProjectStoryState struct {
	WorkItemID string `json:"work_item_id"`
	Title      string `json:"title"`
	Priority   string `json:"priority"`
	Status     string `json:"status"`
	Submitted  bool   `json:"submitted"`
	Reworks    int    `json:"reworks"`
	Escalated  bool   `json:"escalated"`
	Skipped    bool   `json:"skipped"` // the requester accepted to go on without it
	Note       string `json:"note,omitempty"`
}

// ProjectDescribe is returned by the `describe` query of ProjectLifecycle.
type ProjectDescribe struct {
	Phase          string              `json:"phase"`
	Status         string              `json:"status"`
	PendingSignals []string            `json:"pending_signals"`
	Mode           string              `json:"mode"`
	Rounds         int                 `json:"rounds"`
	ClarifyRounds  int                 `json:"clarify_rounds"`
	PRDConfirmed   bool                `json:"prd_confirmed"`
	Stories        []ProjectStoryState `json:"stories,omitempty"`
	OpenInboxItems []string            `json:"open_inbox_items,omitempty"`
	Reason         string              `json:"reason,omitempty"`
	UsageTokens    int64               `json:"usage_tokens,omitempty"`
	UsageUSD       float64             `json:"usage_usd,omitempty"`
}

// ProjectResult is the workflow result.
type ProjectResult struct {
	Status    string `json:"status"`
	Phase     string `json:"phase"`
	Reason    string `json:"reason,omitempty"`
	Stories   int    `json:"stories"`
	Delivered int    `json:"delivered"`
	ReleaseID string `json:"release_id,omitempty"`
}
