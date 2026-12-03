package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

// Outcome of a run (never "completed": only the orchestrator completes after gates).
type Outcome string

const (
	ReadyForVerification Outcome = "ready_for_verification"
	Escalated            Outcome = "escalated"
	Paused               Outcome = "paused"
	Refused              Outcome = "refused"
	Failed               Outcome = "failed"
	Cancelled            Outcome = "cancelled"
)

// PendingTurn is a turn whose events are being processed (checkpointed so resume continues mid-turn).
type PendingTurn struct {
	TurnIndex int                   `json:"turn_index"`
	Events    []adapters.Event      `json:"events"`
	Idx       int                   `json:"idx"`
	Results   []adapters.ToolResult `json:"results"`
}

// LoopState is the serializable loop state stored in checkpoints.
type LoopState struct {
	SessionID     string                  `json:"session_id"`
	AgentRunID    string                  `json:"agent_run_id"`
	Turn          int                     `json:"turn"`
	Attempt       int                     `json:"attempt"`
	History       []HistoryItem           `json:"history"`
	Attributions  []Attribution           `json:"attributions"`
	NextInput     adapters.TurnInput      `json:"next_input"`
	Breaker       BreakerState            `json:"breaker"`
	Budget        BudgetState             `json:"budget"`
	Routing       router.Decision         `json:"routing"`
	ContextDigest string                  `json:"context_digest"`
	ContextRef    string                  `json:"context_ref"`
	ExecutorRef   *adapters.CheckpointRef `json:"executor_ref,omitempty"`
	PendingTurn   *PendingTurn            `json:"pending_turn,omitempty"`
	DeniedNative  []string                `json:"denied_native"`
	// ApprovedNative: native calls (key "native:<hash(cap,args)>") the pre-tool hook allowed after an Inbox approval —
	// the post-hoc audit re-decides them as "ask" and must not report them as a hook coverage gap. Value = uses left.
	ApprovedNative map[string]int `json:"approved_native,omitempty"`
	// AskedNative: native call id → approval key of calls the audit decided "ask" (checked when the call completes).
	AskedNative map[string]string `json:"asked_native,omitempty"`
	// HookVerdicts: normalized call key → the pre-tool hook's final verdict (allow | deny), reused by the stream audit.
	HookVerdicts     map[string]string `json:"hook_verdicts,omitempty"`
	EvidenceRefs     []string          `json:"evidence_refs"`
	PendingApprovals map[string]string `json:"pending_approvals"` // approval key → inbox item id
	PendingInbox     string            `json:"pending_inbox,omitempty"`
	Checks           map[string]string `json:"checks"` // check id → passed | failed
	LastFingerprint  string            `json:"last_fingerprint,omitempty"`
	// ReadOnlyCalls: distinct tool calls (capability + args) of a read-only task — its progress signal for the stall
	// breaker, since its workspace never changes (readOnlyProgress).
	ReadOnlyCalls map[string]bool `json:"read_only_calls,omitempty"`
	StartedAt     time.Time       `json:"started_at"`
	// TransientRetries: consecutive transient executor errors retried without attribution (reset by a clean turn).
	TransientRetries int `json:"transient_retries,omitempty"`
	// ToolStats: per-capability outcome counts, sent with CaptureTaskEnd so the Memory Engine can learn tool
	// experience (msn_ai.memory.extractors tool-experience@1). TouchedPaths: targets of successful writes (success
	// pattern signature, success-pattern@1). Both are bounded and only aggregate — no tool arguments or outputs.
	ToolStats    map[string]*ToolStat `json:"tool_stats,omitempty"`
	TouchedPaths []string             `json:"touched_paths,omitempty"`
	// RecentTools: bounded ring of recent tool results, sent to the Context Engine on every context rebuild / model
	// switch (AssembleRequest.tool_results) so its digest covers what the agent has already seen.
	RecentTools []RecentTool `json:"recent_tools,omitempty"`
	// Delegations: platform-level sub-tasks this agent requested (agent.delegate); the session cannot complete while
	// one is still open.
	Delegations []DelegationState `json:"delegations,omitempty"`
	// Ensemble: the second-opinion verdict of an ensemble-verified claim (journaled; nil = not run).
	Ensemble *EnsembleRecord `json:"ensemble,omitempty"`
	// Overlay: the Loop C candidate applied to this task only (held-out evaluation; kept across resume)
	Overlay *CandidateOverlay `json:"candidate_overlay,omitempty"`
	// Pin / MemoryMode: benchmark model pin and memory ablation mode of this task (kept across resume)
	Pin        *router.Pin `json:"model_pin,omitempty"`
	MemoryMode string      `json:"memory_mode,omitempty"`
	// pendingWorking: restored working memory to hand to the agent with its next input (after a compaction; not persisted)
	pendingWorking string
}

// ToolStat aggregates one capability's outcomes in a session.
type ToolStat struct {
	OK        int    `json:"ok"`
	Errors    int    `json:"errors"`
	Denied    int    `json:"denied"`
	LastError string `json:"last_error,omitempty"`
}

const maxTouchedPaths = 200

// noteTool records one tool outcome (status ok | error | denied) and, for successful writes, the touched path.
func (st *LoopState) noteTool(capability, status, errorCode, path string) {
	if capability == "" {
		return
	}
	if st.ToolStats == nil {
		st.ToolStats = map[string]*ToolStat{}
	}
	ts := st.ToolStats[capability]
	if ts == nil {
		ts = &ToolStat{}
		st.ToolStats[capability] = ts
	}
	switch status {
	case "ok":
		ts.OK++
		if path != "" && len(st.TouchedPaths) < maxTouchedPaths && !slices.Contains(st.TouchedPaths, path) {
			st.TouchedPaths = append(st.TouchedPaths, path)
		}
	case "denied":
		ts.Denied++
		ts.LastError = errorCode
	default:
		ts.Errors++
		ts.LastError = errorCode
	}
}

// toolCallsEpisode renders ToolStats as the CaptureTaskEnd episode `tool_calls` list (sorted for determinism).
// readOnlyProgress is the progress part of a read-only task's stall fingerprint. Such a task (threat model, analysis,
// review: fs.write denied) never changes the workspace, so the plain workspace fingerprint tripped the stall breaker
// after N turns of legitimate reading ("workspace fingerprint unchanged for 8 turns") and escalated it again on every
// retry. Every NEW distinct tool call (capability + args) counts as progress; repeating the same calls or idling does
// not, so a stuck read-only agent still trips the breaker.
func (st *LoopState) readOnlyProgress(evs []adapters.Event) string {
	for _, e := range evs {
		if e.Type != adapters.EvToolCallRequest || e.Capability == "" {
			continue
		}
		args, _ := json.Marshal(e.Args) // map keys are marshalled sorted: a stable key
		if st.ReadOnlyCalls == nil {
			st.ReadOnlyCalls = map[string]bool{}
		}
		st.ReadOnlyCalls[e.Capability+" "+string(args)] = true
	}
	return fmt.Sprintf("calls=%d", len(st.ReadOnlyCalls))
}

func (st *LoopState) toolCallsEpisode() []any {
	caps := make([]string, 0, len(st.ToolStats))
	for k := range st.ToolStats {
		caps = append(caps, k)
	}
	slices.Sort(caps)
	out := make([]any, 0, len(caps))
	for _, k := range caps {
		ts := st.ToolStats[k]
		status := "ok"
		if ts.Denied > 0 {
			status = "denied"
		} else if ts.Errors > 0 {
			status = "error"
		}
		out = append(out, map[string]any{"capability": k, "status": status, "ok": ts.OK > 0 && ts.Errors == 0 && ts.Denied == 0,
			"successes": ts.OK, "errors": ts.Errors, "denied": ts.Denied > 0, "denials": ts.Denied,
			"retries": max(0, ts.OK+ts.Errors-1), "error_code": ts.LastError})
	}
	return out
}

// Steer is a queued steering message.
type Steer struct {
	Message string `json:"message"`
	Actor   string `json:"actor"`
}

// Control is the thread-safe control surface of a running session (Steer / Pause / Cancel / interrupt).
type Control struct {
	mu          sync.Mutex
	steers      []Steer
	cancel      *Steer
	pause       string
	turnCancel  context.CancelFunc
	nativeInbox string
}

// NewControl creates a Control.
func NewControl() *Control { return &Control{} }

// Steer queues a message delivered at the next turn.
func (c *Control) Steer(msg, actor string) {
	c.mu.Lock()
	c.steers = append(c.steers, Steer{msg, actor})
	c.mu.Unlock()
}

// Cancel requests cancellation (cause required) and interrupts the in-flight turn.
func (c *Control) Cancel(actor, cause string) {
	c.mu.Lock()
	c.cancel = &Steer{Message: cause, Actor: actor}
	f := c.turnCancel
	c.mu.Unlock()
	if f != nil {
		f()
	}
}

// RequestPause asks the loop to checkpoint and stop at the next turn boundary.
func (c *Control) RequestPause(reason string) {
	c.mu.Lock()
	if reason == "" {
		reason = "pause requested"
	}
	c.pause = reason
	c.mu.Unlock()
}

// ClearPause resets a pause request (resume).
func (c *Control) ClearPause() { c.mu.Lock(); c.pause = ""; c.mu.Unlock() }

// Interrupt aborts the in-flight vendor turn (shutdown deadline).
func (c *Control) Interrupt() {
	c.mu.Lock()
	f := c.turnCancel
	c.mu.Unlock()
	if f != nil {
		f()
	}
}

// PauseRequested reports whether a pause was requested.
func (c *Control) PauseRequested() bool { c.mu.Lock(); defer c.mu.Unlock(); return c.pause != "" }

func (c *Control) takeSteers() []Steer {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.steers
	c.steers = nil
	return s
}
func (c *Control) cancelled() *Steer { c.mu.Lock(); defer c.mu.Unlock(); return c.cancel }
func (c *Control) pauseReason() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.pause
}
func (c *Control) setTurnCancel(f context.CancelFunc) { c.mu.Lock(); c.turnCancel = f; c.mu.Unlock() }
func (c *Control) setNativeInbox(id string)           { c.mu.Lock(); c.nativeInbox = id; c.mu.Unlock() }
func (c *Control) takeNativeInbox() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	id := c.nativeInbox
	c.nativeInbox = ""
	return id
}

// Session is the live state of one run.
type Session struct {
	Contract    *commonv1.TaskContract
	J           *state.Journal
	H           *adapters.SessionHandle
	St          *LoopState
	Br          *Breakers
	Budget      *Budget
	Attestation *sandbox.Attestation
	Run         *state.AgentRun
	Ctl         *Control

	replayResults map[string]adapters.ToolResult
	pendingLedger map[string]state.SideEffect // call id → pending side effect
	pendingTrip   string
	nativeBreach  string
	mu            sync.Mutex // guards DeniedNative (native hook endpoint runs concurrently)

	// protected: effective protected paths = the contract's protected globs restricted to files that exist at the
	// base commit (greenfield scaffolding is allowed); nil until computed (protectedPaths), guarded by mu.
	protected []string
	// inDeclaredChecks: the harness is running the declared required checks of a claim (one breaker observation
	// for the whole claim instead of one per check).
	inDeclaredChecks bool
	// hookCallsLeft: SE1+ native tool calls the pre-tool hook may still allow in the running turn (tool_calls
	// budget enforced mid-turn; a vendor CLI turn can make dozens of calls); hookBudgetOn ⇒ limited.
	hookCallsLeft atomic.Int64
	hookBudgetOn  atomic.Bool
	// lastInput: the input of the last vendor turn (re-sent when a transient executor error is retried).
	lastInput adapters.TurnInput
}

// Protected returns the effective protected paths (the contract's until the session computed them).
func (s *Session) Protected() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.protected != nil {
		return s.protected
	}
	return s.Contract.GetProtectedPaths()
}

// Result of RunTask / ResumeTask.
type Result struct {
	Outcome           Outcome       `json:"outcome"`
	SessionID         string        `json:"session_id"`
	AgentRunID        string        `json:"agent_run_id"`
	TaskID            string        `json:"task_id"`
	ContractHash      string        `json:"contract_hash"`
	Reason            string        `json:"reason"`
	EvidenceIDs       []string      `json:"evidence_ids"`
	InboxItemID       string        `json:"inbox_item_id,omitempty"`
	CheckpointID      string        `json:"checkpoint_id,omitempty"`
	ErrorCode         herr.Code     `json:"error_code,omitempty"`
	Attributions      []Attribution `json:"attributions"`
	Turns             int           `json:"turns"`
	Attempts          int           `json:"attempts"`
	Usage             BudgetUsage   `json:"usage"`
	Model             string        `json:"model"`
	AttestationDigest string        `json:"attestation_digest"`
	HeadCommit        string        `json:"head_commit,omitempty"`
	DiffRef           string        `json:"diff_ref,omitempty"`
	// Output: accepted design artifact (design-note@1 / ui-spec@1 claim payload, JSON) of design roles
	Output string `json:"output,omitempty"`
}
