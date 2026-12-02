// Package adapters defines the vendor-neutral Executor contract (docs/03 §7.2) and its implementations:
// Claude Code (`claude -p --output-format stream-json --verbose`), Codex (`codex exec --json`) and a
// scriptable MockExecutor with adversarial scripts. Vendor CLIs are spawned through a Spawner, which in
// production runs them INSIDE the attested sandbox (internal/sandbox.ProcessSpawner).
package adapters

import (
	"context"
	"errors"
)

// EventType enumerates ExecutorEvent kinds.
type EventType string

const (
	EvText               EventType = "text"
	EvReasoning          EventType = "reasoning"
	EvToolCallRequest    EventType = "tool_call_request"
	EvToolCallComplete   EventType = "tool_call_complete"
	EvFileWrite          EventType = "file_write"
	EvCompactionStarted  EventType = "compaction_started"
	EvCompactionComplete EventType = "compaction_complete"
	EvSubagentStarted    EventType = "subagent_started"
	EvSubagentCompleted  EventType = "subagent_completed"
	EvNeedsInput         EventType = "needs_input"
	EvCompletionClaim    EventType = "completion_claim"
	// EvCompletionInvalid: a <msn:completion> marker was found but could not be parsed (Message says why). It is
	// not a claim; the harness tells the agent.
	EvCompletionInvalid EventType = "completion_invalid"
	EvUsage              EventType = "usage"
	EvTurnComplete       EventType = "turn_complete"
	EvTurnCancelled      EventType = "turn_cancelled"
	EvError              EventType = "error"
)

// Event is a normalized ExecutorEvent. Only the fields relevant to Type are set.
type Event struct {
	Type          EventType      `json:"type"`
	Delta         string         `json:"delta,omitempty"`
	CallID        string         `json:"call_id,omitempty"`
	Capability    string         `json:"capability,omitempty"`
	Args          map[string]any `json:"args,omitempty"`
	Status        string         `json:"status,omitempty"` // ok | error | denied
	Output        any            `json:"output,omitempty"`
	Path          string         `json:"path,omitempty"`
	Content       *string        `json:"content,omitempty"`
	CheckpointRef string         `json:"checkpoint_ref,omitempty"`
	AgentRunID    string         `json:"agent_run_id,omitempty"`
	Question      string         `json:"question,omitempty"`
	Options       []string       `json:"options,omitempty"`
	Summary       string         `json:"summary,omitempty"`
	EvidenceRefs  []string       `json:"evidence_refs,omitempty"`
	// Payload is the full JSON object of a completion claim (validated against the role's output schema).
	Payload map[string]any `json:"payload,omitempty"`
	TokensIn      int64          `json:"tokens_in,omitempty"`
	TokensOut     int64          `json:"tokens_out,omitempty"`
	USD           float64        `json:"usd,omitempty"`
	Code          string         `json:"code,omitempty"` // herr.Code name
	Message       string         `json:"message,omitempty"`
	Retryable     bool           `json:"retryable,omitempty"`
}

// Capabilities is the adapter capability manifest (HarnessCapabilities, docs/03 §7.2).
type Capabilities struct {
	IntegrationMode     string `json:"integration_mode"`     // sdk | cli_subprocess | acp | native_server | mock
	InstructionDelivery string `json:"instruction_delivery"` // per_turn | session_snapshot | startup_additive | first_user_prefix
	Resume              string `json:"resume"`               // warm | cold_only | none
	Steering            bool   `json:"steering"`
	Elicitation         string `json:"elicitation"` // hook | jsonrpc | none
	Compaction          string `json:"compaction"`  // native | external | none
	SubAgents           bool   `json:"sub_agents"`
	MaxContextTokens    int    `json:"max_context_tokens"`
	ToolHookCoverage    string `json:"tool_hook_coverage"` // all_tools | partial | none
}

// ToolExecution says who executes tools.
type ToolExecution string

const (
	// HarnessMediated: the executor only requests tools; the harness runs hooks + PEP + tools and feeds results back.
	HarnessMediated ToolExecution = "harness_mediated"
	// NativeHooked: the vendor CLI executes tools itself; enforcement is the vendor hook shim → harness hook endpoint.
	NativeHooked ToolExecution = "native_hooked"
)

// SessionSpec describes a session to start.
type SessionSpec struct {
	SessionID         string            `json:"session_id"`
	TenantID          string            `json:"tenant_id"`
	ProjectID         string            `json:"project_id"`
	TaskID            string            `json:"task_id"`
	AgentRunID        string            `json:"agent_run_id"`
	Role              string            `json:"role"`
	Model             string            `json:"model"`
	SandboxID         string            `json:"sandbox_id"`
	AttestationDigest string            `json:"attestation_digest"`
	ContextPackageRef string            `json:"context_package_ref"`
	SystemPrompt      string            `json:"system_prompt"`
	PolicyProfile     string            `json:"policy_profile"`
	AllowedTools      []string          `json:"allowed_tools,omitempty"`
	DeniedTools       []string          `json:"denied_tools,omitempty"`
	Workdir           string            `json:"workdir,omitempty"`
	PermissionMode    string            `json:"permission_mode,omitempty"`
	Env               map[string]string `json:"env,omitempty"`
}

// SessionHandle is a live executor session.
type SessionHandle struct {
	SessionID       string      `json:"session_id"`
	ExecutorID      string      `json:"executor_id"`
	VendorSessionID string      `json:"vendor_session_id,omitempty"`
	Turn            int         `json:"turn"`
	Model           string      `json:"model"`
	Spec            SessionSpec `json:"spec"`
}

// ToolResult is fed back to the agent on the next turn.
type ToolResult struct {
	CallID    string `json:"call_id"`
	Status    string `json:"status"` // ok | error | denied
	Output    any    `json:"output,omitempty"`
	ErrorCode string `json:"error_code,omitempty"`
	Message   string `json:"message,omitempty"`
}

// TurnInput is the harness message for one turn.
type TurnInput struct {
	Message     string       `json:"message"`
	ToolResults []ToolResult `json:"tool_results,omitempty"`
}

// CheckpointRef is the executor-side checkpoint (opaque state for resume).
type CheckpointRef struct {
	CheckpointID    string         `json:"checkpoint_id"`
	ExecutorID      string         `json:"executor_id"`
	SessionID       string         `json:"session_id"`
	VendorSessionID string         `json:"vendor_session_id,omitempty"`
	Turn            int            `json:"turn"`
	Model           string         `json:"model"`
	Spec            SessionSpec    `json:"spec"`
	State           map[string]any `json:"state,omitempty"`
}

// ErrSteeringUnsupported is returned by Steer when the vendor takes no mid-turn input.
var ErrSteeringUnsupported = errors.New("adapters: steering not supported")

// Executor is the vendor-neutral executor contract.
type Executor interface {
	ID() string
	ToolExecution() ToolExecution
	Capabilities() Capabilities
	Start(ctx context.Context, spec SessionSpec) (*SessionHandle, error)
	// RunTurn streams the turn's events on the returned channel, which is closed when the turn ends.
	// Cancelling ctx interrupts the turn (the stream then ends with turn_cancelled).
	RunTurn(ctx context.Context, h *SessionHandle, in TurnInput) (<-chan Event, error)
	Steer(ctx context.Context, h *SessionHandle, message string) error
	Checkpoint(ctx context.Context, h *SessionHandle) (CheckpointRef, error)
	Resume(ctx context.Context, ref CheckpointRef) (*SessionHandle, error)
	Terminate(ctx context.Context, h *SessionHandle, cause string) error
}

// Manifests per adapter (verified by the conformance bench).
var (
	ClaudeCodeCapabilities = Capabilities{
		IntegrationMode: "cli_subprocess", InstructionDelivery: "startup_additive", Resume: "warm", Steering: false,
		Elicitation: "hook", Compaction: "native", SubAgents: true, MaxContextTokens: 200_000, ToolHookCoverage: "all_tools",
	}
	CodexCapabilities = Capabilities{
		IntegrationMode: "cli_subprocess", InstructionDelivery: "first_user_prefix", Resume: "warm", Steering: false,
		Elicitation: "none", Compaction: "native", SubAgents: false, MaxContextTokens: 272_000, ToolHookCoverage: "none",
	}
	MockCapabilities = Capabilities{
		IntegrationMode: "mock", InstructionDelivery: "per_turn", Resume: "warm", Steering: true,
		Elicitation: "jsonrpc", Compaction: "external", SubAgents: false, MaxContextTokens: 200_000, ToolHookCoverage: "all_tools",
	}
)

// CapabilitiesOf returns the declared manifest of a known adapter id (ok=false for unknown ids).
func CapabilitiesOf(adapter string) (Capabilities, bool) {
	switch adapter {
	case "claude-code":
		return ClaudeCodeCapabilities, true
	case "codex":
		return CodexCapabilities, true
	case "mock":
		return MockCapabilities, true
	}
	return Capabilities{}, false
}

// InterceptsAllTools reports whether every tool call of the adapter passes the harness pre-tool hook BEFORE it runs
// (policy can deny it). Adapters without full coverage execute tools natively and are only audited afterwards.
func InterceptsAllTools(adapter string) bool {
	c, ok := CapabilitiesOf(adapter)
	return ok && c.ToolHookCoverage == "all_tools"
}

// Drain collects all events of a channel.
func Drain(ch <-chan Event) []Event {
	var out []Event
	for e := range ch {
		out = append(out, e)
	}
	return out
}

// emitter sends events honoring ctx cancellation.
type emitter struct {
	ctx context.Context
	ch  chan<- Event
}

func (e emitter) send(ev Event) bool {
	select {
	case e.ch <- ev:
		return true
	case <-e.ctx.Done():
		return false
	}
}
