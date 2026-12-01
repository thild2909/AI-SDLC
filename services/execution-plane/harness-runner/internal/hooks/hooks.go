// Package hooks is the vendor-neutral Hook Engine (docs/03 §7.3, docs/06 §5.3): event taxonomy with default
// fail modes, a registry (id, version, events, fail mode, profile, owner, timeout), a dispatcher with
// fail-closed/open semantics, the Claude Code wire protocol + decision mapping, and the HTTP endpoint the
// hook shim (cmd/hook-shim) calls.
package hooks

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"sync"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
)

// Event is a neutral hook event.
type Event string

const (
	SessionStart     Event = "session.start"
	AgentStart       Event = "agent.start"
	TaskStart        Event = "task.start"
	ToolBefore       Event = "tool.before"
	ToolAfter        Event = "tool.after"
	FileBeforeWrite  Event = "file.before_write"
	FileAfterWrite   Event = "file.after_write"
	TestAfter        Event = "test.after"
	LLMBefore        Event = "llm.before"
	LLMAfter         Event = "llm.after"
	CompactionBefore Event = "compaction.before"
	CompletionClaim  Event = "completion.claim"
	ErrorEvent       Event = "error"
	SessionPause     Event = "session.pause"
	SessionEnd       Event = "session.end"
	TaskEnd          Event = "task.end"
)

// FailMode of a hook.
type FailMode string

const (
	Closed FailMode = "closed"
	Open   FailMode = "open"
)

// Profile: minimal ⊂ standard ⊂ strict.
type Profile string

const (
	Minimal  Profile = "minimal"
	Standard Profile = "standard"
	Strict   Profile = "strict"
)

var profileRank = map[Profile]int{Minimal: 0, Standard: 1, Strict: 2}

// EventFailMode is the default fail mode per event (docs/03 §7.3).
var EventFailMode = map[Event]FailMode{
	SessionStart: Closed, AgentStart: Closed, TaskStart: Closed, ToolBefore: Closed, ToolAfter: Open,
	FileBeforeWrite: Closed, FileAfterWrite: Open, TestAfter: Open, LLMBefore: Closed, LLMAfter: Open,
	CompactionBefore: Closed, CompletionClaim: Closed, ErrorEvent: Open, SessionPause: Open, SessionEnd: Open, TaskEnd: Open,
}

// EffectiveFailMode = stricter of event default and hook declaration.
func EffectiveFailMode(e Event, declared FailMode) FailMode {
	if EventFailMode[e] == Closed || declared == Closed {
		return Closed
	}
	return Open
}

// Verdict of a hook / policy.
type Verdict string

const (
	Allow     Verdict = "allow"
	Transform Verdict = "transform"
	Ask       Verdict = "ask"
	Deny      Verdict = "deny"
)

var verdictRank = map[Verdict]int{Allow: 0, Transform: 1, Ask: 2, Deny: 3}

// ValidVerdict reports whether v is a known verdict.
func ValidVerdict(v Verdict) bool { _, ok := verdictRank[v]; return ok }

// Context passed to handlers.
type Context struct {
	Event      Event
	TenantID   string
	SessionID  string
	TaskID     string
	AgentRunID string
	Role       string
	Payload    any
	// Truncated input: closed hooks must not decide on partial data.
	Truncated bool
}

// Outcome of a handler.
type Outcome struct {
	Verdict     Verdict
	Reason      string
	Transformed any
	Feedback    string
	Annotations map[string]any
}

// Handler implements a hook.
type Handler func(ctx context.Context, hc Context) (Outcome, error)

// Registration metadata (EC2).
type Registration struct {
	ID          string        `json:"id"`
	Version     string        `json:"version"`
	Events      []Event       `json:"events"`
	FailMode    FailMode      `json:"fail_mode"`
	Profile     Profile       `json:"profile"`
	Owner       string        `json:"owner"`
	Timeout     time.Duration `json:"timeout"`
	Priority    int           `json:"priority"`
	Protected   bool          `json:"protected"`
	Description string        `json:"description"`
	Fingerprint string        `json:"fingerprint"`
	Handler     Handler       `json:"-"`
}

var idRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._:-]*$`)

// Registry holds hook registrations.
type Registry struct {
	mu    sync.RWMutex
	hooks map[string]*Registration
}

// NewRegistry creates an empty registry.
func NewRegistry() *Registry { return &Registry{hooks: map[string]*Registration{}} }

func validate(r *Registration) error {
	if !idRe.MatchString(r.ID) {
		return fmt.Errorf("hook id %q must be a stable lowercase slug", r.ID)
	}
	if r.Version == "" || r.Owner == "" || len(r.Events) == 0 || r.Handler == nil {
		return fmt.Errorf("hook %s: version, owner, events and handler are required", r.ID)
	}
	if r.FailMode != Closed && r.FailMode != Open {
		return fmt.Errorf("hook %s: invalid fail mode", r.ID)
	}
	if _, ok := profileRank[r.Profile]; !ok {
		return fmt.Errorf("hook %s: invalid profile", r.ID)
	}
	if r.Timeout <= 0 || r.Timeout > 2*time.Minute {
		return fmt.Errorf("hook %s: timeout must be in (0, 2m]", r.ID)
	}
	for _, e := range r.Events {
		if _, ok := EventFailMode[e]; !ok {
			return fmt.Errorf("hook %s: unknown event %q", r.ID, e)
		}
	}
	return nil
}

func fingerprint(r *Registration) string {
	ev := make([]string, len(r.Events))
	for i, e := range r.Events {
		ev[i] = string(e)
	}
	sort.Strings(ev)
	return canon.MustHash(map[string]any{"id": r.ID, "version": r.Version, "events": ev, "fail_mode": r.FailMode, "profile": r.Profile, "owner": r.Owner, "timeout_ms": r.Timeout.Milliseconds()})
}

// Register adds a hook (duplicate id is an error).
func (g *Registry) Register(r Registration) error {
	if r.Priority == 0 {
		r.Priority = 100
	}
	if err := validate(&r); err != nil {
		return err
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if _, ok := g.hooks[r.ID]; ok {
		return fmt.Errorf("hook %s already registered", r.ID)
	}
	r.Fingerprint = fingerprint(&r)
	g.hooks[r.ID] = &r
	return nil
}

// MustRegister panics on error (built-in hooks).
func (g *Registry) MustRegister(r Registration) {
	if err := g.Register(r); err != nil {
		panic(err)
	}
}

// Upsert replaces a registration (version bump).
func (g *Registry) Upsert(r Registration) error {
	g.mu.Lock()
	delete(g.hooks, r.ID)
	g.mu.Unlock()
	return g.Register(r)
}

// Unregister removes a hook.
func (g *Registry) Unregister(id string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	_, ok := g.hooks[id]
	delete(g.hooks, id)
	return ok
}

// ForEvent returns registrations ordered by (priority, id).
func (g *Registry) ForEvent(e Event) []*Registration {
	g.mu.RLock()
	defer g.mu.RUnlock()
	var out []*Registration
	for _, h := range g.hooks {
		for _, x := range h.Events {
			if x == e {
				out = append(out, h)
				break
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Priority != out[j].Priority {
			return out[i].Priority < out[j].Priority
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// Manifest returns registrations and a digest over their fingerprints (audit / drift detection).
func (g *Registry) Manifest() ([]Registration, string) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	var out []Registration
	for _, h := range g.hooks {
		out = append(out, *h)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	fps := make([]string, len(out))
	for i, h := range out {
		fps[i] = h.Fingerprint
	}
	return out, canon.MustHash(fps)
}

// RunStatus of one hook run.
type RunStatus string

const (
	StatusOK        RunStatus = "ok"
	StatusError     RunStatus = "error"
	StatusTimeout   RunStatus = "timeout"
	StatusInvalid   RunStatus = "invalid"
	StatusTruncated RunStatus = "truncated_input"
	StatusDisabled  RunStatus = "skipped_disabled"
)

// RunRecord of one hook.
type RunRecord struct {
	HookID   string        `json:"hook_id"`
	Version  string        `json:"version"`
	FailMode FailMode      `json:"fail_mode"`
	Status   RunStatus     `json:"status"`
	Verdict  Verdict       `json:"verdict"`
	Reason   string        `json:"reason,omitempty"`
	Feedback string        `json:"feedback,omitempty"`
	Error    string        `json:"error,omitempty"`
	Elapsed  time.Duration `json:"elapsed"`
}

// Result of a dispatch. Aggregation: deny > ask > transform > allow; the first deny short-circuits.
type Result struct {
	Event     Event       `json:"event"`
	Verdict   Verdict     `json:"verdict"`
	Blocked   bool        `json:"blocked"`
	BlockedBy string      `json:"blocked_by,omitempty"`
	Reasons   []string    `json:"reasons"`
	Feedback  []string    `json:"feedback"`
	Payload   any         `json:"-"`
	Runs      []RunRecord `json:"runs"`
}

// Engine dispatches hooks.
type Engine struct {
	Registry *Registry
	Profile  Profile
	Disabled map[string]bool // kill switch (protected hooks ignore it)
	// OnDispatch observes every dispatch (journal/metrics); must not affect decisions.
	OnDispatch func(Result, Context)
}

// NewEngine creates an engine with the standard profile.
func NewEngine(r *Registry, p Profile) *Engine {
	if p == "" {
		p = Standard
	}
	return &Engine{Registry: r, Profile: p, Disabled: map[string]bool{}}
}

// Disableable reports whether the kill switch may skip a hook: never a protected hook, and never a fail-closed
// safety hook (declared closed, or registered on an event whose default fail mode is closed).
func Disableable(r *Registration) bool {
	if r == nil || r.Protected || r.FailMode == Closed {
		return false
	}
	for _, ev := range r.Events {
		if EventFailMode[ev] == Closed {
			return false
		}
	}
	return true
}

// IsDisabled reports whether the kill switch is in effect for a hook (requested AND allowed).
func (e *Engine) IsDisabled(r *Registration) bool {
	return r != nil && e.Disabled[r.ID] && Disableable(r)
}

// Disable applies a configured disable list (e.g. MSN_HARNESS_DISABLED_HOOKS) against the registry. Ids of
// protected / fail-closed hooks and unknown ids are refused (returned, never added); the rest are disabled.
func (e *Engine) Disable(ids []string) (disabled, refused []string) {
	if e.Disabled == nil {
		e.Disabled = map[string]bool{}
	}
	regs, _ := e.Registry.Manifest()
	byID := make(map[string]*Registration, len(regs))
	for i := range regs {
		byID[regs[i].ID] = &regs[i]
	}
	for _, id := range ids {
		if id == "" {
			continue
		}
		if r, ok := byID[id]; ok && Disableable(r) {
			e.Disabled[id] = true
			disabled = append(disabled, id)
		} else {
			refused = append(refused, id)
		}
	}
	return disabled, refused
}

var errTimeout = errors.New("hook timed out")

// Dispatch runs the hooks of hc.Event active under the engine profile.
func (e *Engine) Dispatch(ctx context.Context, hc Context) Result {
	res := Result{Event: hc.Event, Verdict: Allow, Payload: hc.Payload, Reasons: []string{}, Feedback: []string{}}
	for _, h := range e.Registry.ForEvent(hc.Event) {
		if profileRank[e.Profile] < profileRank[h.Profile] {
			continue
		}
		fm := EffectiveFailMode(hc.Event, h.FailMode)
		rec := RunRecord{HookID: h.ID, Version: h.Version, FailMode: fm}
		if e.IsDisabled(h) {
			rec.Status, rec.Verdict = StatusDisabled, Allow
			res.Runs = append(res.Runs, rec)
			continue
		}
		failVerdict := Allow
		if fm == Closed {
			failVerdict = Deny
		}
		start := time.Now()
		if hc.Truncated && fm == Closed {
			rec.Status, rec.Verdict, rec.Reason = StatusTruncated, Deny, h.ID+": input truncated; fail-closed"
		} else {
			cc := hc
			cc.Payload = res.Payload
			out, err := runWithTimeout(ctx, h, cc)
			switch {
			case err != nil:
				rec.Status = StatusError
				if errors.Is(err, errTimeout) {
					rec.Status = StatusTimeout
				}
				rec.Verdict, rec.Error = failVerdict, err.Error()
				rec.Reason = fmt.Sprintf("%s: %s; fail-%s", h.ID, rec.Status, fm)
			case !ValidVerdict(out.Verdict):
				rec.Status, rec.Verdict, rec.Error, rec.Reason = StatusInvalid, failVerdict, "hook returned no valid verdict", h.ID+": invalid outcome"
			default:
				rec.Status, rec.Verdict, rec.Reason, rec.Feedback = StatusOK, out.Verdict, out.Reason, out.Feedback
				if out.Verdict == Transform {
					res.Payload = out.Transformed
				}
			}
		}
		rec.Elapsed = time.Since(start)
		res.Runs = append(res.Runs, rec)
		if rec.Verdict != Allow && rec.Reason != "" {
			res.Reasons = append(res.Reasons, rec.Reason)
		}
		if rec.Feedback != "" {
			res.Feedback = append(res.Feedback, rec.Feedback)
		}
		if verdictRank[rec.Verdict] > verdictRank[res.Verdict] {
			res.Verdict = rec.Verdict
		}
		if rec.Verdict == Deny {
			res.BlockedBy = h.ID
			break
		}
	}
	res.Blocked = res.Verdict == Deny
	if e.OnDispatch != nil {
		func() {
			defer func() { _ = recover() }()
			e.OnDispatch(res, hc)
		}()
	}
	return res
}

func runWithTimeout(ctx context.Context, h *Registration, hc Context) (out Outcome, err error) {
	cctx, cancel := context.WithTimeout(ctx, h.Timeout)
	defer cancel()
	type r struct {
		o Outcome
		e error
	}
	ch := make(chan r, 1)
	go func() {
		defer func() {
			if p := recover(); p != nil {
				ch <- r{e: fmt.Errorf("hook panicked: %v", p)}
			}
		}()
		o, e := h.Handler(cctx, hc)
		ch <- r{o, e}
	}()
	select {
	case x := <-ch:
		return x.o, x.e
	case <-cctx.Done():
		return Outcome{}, errTimeout
	}
}
