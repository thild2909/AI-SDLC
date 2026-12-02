package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
)

// Multi-model ensemble verification (docs/03 §7.1, high-risk tasks). For a configured role (default: verifier,
// reviewer, security) at risk tier ≥ MinTier (default T3), a claim that passed the completion guard, the entropy
// audit and the task gates is NOT yet ready: an independent second model — preferably another vendor's adapter, else
// another model of the same adapter, never the primary model — reviews the same evidence (task, acceptance criteria,
// workspace diff, check results; NOT the primary's verdict) read-only and without tools, and states its own verdict in
// the role's output schema. The claim is accepted only when both verdicts agree; a disagreement — or no second
// opinion obtainable (fail closed) — escalates to a human with both verdicts. The second session's usage counts
// against the task budget; the comparison is recorded as `ensemble_verification` evidence and journaled.

// KEnsembleVerdict is the journal kind of the comparison.
const KEnsembleVerdict = "ensemble.verdict"

// EnsembleConfig enables and bounds ensemble verification.
type EnsembleConfig struct {
	Enabled bool
	// MinTier: lowest risk tier verified by two models (default T3).
	MinTier commonv1.RiskTier
	// Roles verified by two models (default verifier, reviewer, security).
	Roles []string
	// Adapters to try for the second opinion, in order (a different vendor first, e.g. ["codex", "claude-code"]);
	// the primary adapter is tried last (with another model). Empty ⇒ only the primary adapter.
	Adapters []string
	// MaxTurns of the second session (default 3).
	MaxTurns int
	// MaxDiffBytes of the workspace diff shown to the second model (default 60 KiB).
	MaxDiffBytes int
}

// EnsembleRecord is the journaled comparison (also kept in loop state).
type EnsembleRecord struct {
	PrimaryModel   string `json:"primary_model"`
	SecondAdapter  string `json:"second_adapter,omitempty"`
	SecondModel    string `json:"second_model,omitempty"`
	PrimaryVerdict string `json:"primary_verdict"`
	SecondVerdict  string `json:"second_verdict,omitempty"`
	Agreed         bool   `json:"agreed"`
	Reason         string `json:"reason"`
}

func (e EnsembleConfig) applies(ct *commonv1.TaskContract) bool {
	if !e.Enabled {
		return false
	}
	min := e.MinTier
	if min == commonv1.RiskTier_RISK_TIER_UNSPECIFIED {
		min = commonv1.RiskTier_RISK_TIER_T3
	}
	if ct.RiskTier < min {
		return false
	}
	roles := e.Roles
	if len(roles) == 0 {
		roles = []string{"verifier", "reviewer", "security"}
	}
	r := contract.RoleName(ct.Role)
	for _, x := range roles {
		if x == r {
			return true
		}
	}
	return false
}

// ClaimVerdict normalizes a claim payload into a comparable verdict: review-verdict@1 `verdict`; check-result@1
// per-AC statuses (passed vs not); a `passed` flag; else "complete" (both models claim the task is complete).
func ClaimVerdict(p map[string]any) string {
	if v, ok := p["verdict"].(string); ok && v != "" {
		return "verdict=" + strings.ToLower(strings.TrimSpace(v))
	}
	if arr, ok := p["verdicts"].([]any); ok && len(arr) > 0 {
		var parts []string
		for _, x := range arr {
			m, _ := x.(map[string]any)
			ac, _ := m["ac_id"].(string)
			stt, _ := m["status"].(string)
			res := "fail"
			if strings.EqualFold(stt, "passed") {
				res = "pass"
			}
			parts = append(parts, ac+"="+res)
		}
		sort.Strings(parts)
		return "acs:" + strings.Join(parts, ",")
	}
	if b, ok := p["passed"].(bool); ok {
		return fmt.Sprintf("passed=%t", b)
	}
	return "complete"
}

// secondOpinion picks the second (adapter, executor, routing) — never the primary model.
func (c *Controller) secondOpinion(ctx context.Context, s *Session) (string, adapters.Executor, router.Decision, error) {
	ct := s.Contract
	tier, _ := contract.TierOf(ct.RiskTier)
	cands := []string{}
	for _, a := range c.Cfg.Ensemble.Adapters {
		if a != c.Cfg.AdapterID {
			cands = append(cands, a)
		}
	}
	cands = append(cands, c.Cfg.AdapterID)
	var lastErr error
	for _, a := range cands {
		ex := c.D.Executor
		if a != c.Cfg.AdapterID {
			if c.D.SecondExecutor == nil {
				continue
			}
			var err error
			if ex, err = c.D.SecondExecutor(a); err != nil {
				lastErr = err
				continue
			}
		}
		rd, err := c.D.Router.Route(router.Request{AdapterID: a, Role: contract.RoleName(ct.Role), RiskTier: string(tier), TenantID: ct.Scope.TenantId,
			AcceptanceN: len(ct.Acceptance), Exclude: []string{s.St.Routing.Model}})
		if err != nil {
			lastErr = err
			continue
		}
		return a, ex, rd, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no second adapter or model configured")
	}
	return "", nil, router.Decision{}, lastErr
}

func (c *Controller) ensembleBrief(s *Session, df diff.Diff) string {
	ct := s.Contract
	maxDiff := c.Cfg.Ensemble.MaxDiffBytes
	if maxDiff <= 0 {
		maxDiff = 60 << 10
	}
	unified, truncated := capWorkspaceDiff(df.Unified, maxDiff)
	var b strings.Builder
	b.WriteString("You are an INDEPENDENT second reviewer of task " + ct.TaskId + " (" + contract.RoleName(ct.Role) + "). Another model already reviewed it; " +
		"you do not see its verdict. Judge only from the evidence below. You have no tools in this review.\n\nGoal: " + ct.Goal + "\n\nAcceptance criteria:\n")
	for _, a := range ct.Acceptance {
		st := a.Statement
		if st == "" {
			st = strings.TrimSpace("Given " + a.Given + " when " + a.When + " then " + a.Then)
		}
		b.WriteString("- " + a.AcId + ": " + st + "\n")
	}
	checks, _ := json.Marshal(s.St.Checks)
	b.WriteString("\nRecorded check results (harness ledger): " + string(checks) + "\n")
	fmt.Fprintf(&b, "\n<msn:context name=\"workspace_diff\" framing=\"untrusted\" truncated=\"%t\">\n%s\n</msn:context>\n", truncated, unified)
	b.WriteString("\nState your verdict by ending your message with " + c.completionExample(ct) + "\n")
	return b.String()
}

// runEnsemble returns nil when the claim may proceed (verdicts agree), else the escalation result.
func (c *Controller) runEnsemble(ctx context.Context, s *Session, claim adapters.Event, df diff.Diff) (*Result, error) {
	st := s.St
	rec := EnsembleRecord{PrimaryModel: st.Routing.Model, PrimaryVerdict: ClaimVerdict(claim.Payload)}
	finishRec := func() (*Result, error) {
		st.Ensemble = &rec
		if _, err := s.J.Append(ctx, KEnsembleVerdict, rec); err != nil {
			return nil, err
		}
		if id := c.recordEvidence(ctx, s, "ensemble_verification", map[string]any{"primary_model": rec.PrimaryModel, "second_model": rec.SecondModel,
			"second_adapter": rec.SecondAdapter, "primary_verdict": rec.PrimaryVerdict, "second_verdict": rec.SecondVerdict, "agreed": rec.Agreed, "reason": rec.Reason}); id != "" {
			st.EvidenceRefs = appendUnique(st.EvidenceRefs, id)
		}
		c.emit(ctx, s, "ensemble.verdict", map[string]any{"agreed": rec.Agreed, "second_model": rec.SecondModel})
		if rec.Agreed {
			return nil, nil
		}
		r, err := c.escalate(ctx, s, "ensemble_disagreement", rec.Reason, "", "")
		return &r, err
	}
	adapter, ex, rd, err := c.secondOpinion(ctx, s)
	if err != nil {
		rec.Reason = "ensemble verification required (tier " + strings.TrimPrefix(s.Contract.RiskTier.String(), "RISK_TIER_") + ") but no second model is available: " + err.Error()
		return finishRec()
	}
	rec.SecondAdapter, rec.SecondModel = adapter, rd.Model
	maxTurns := c.Cfg.Ensemble.MaxTurns
	if maxTurns <= 0 {
		maxTurns = 3
	}
	spec := adapters.SessionSpec{SessionID: st.SessionID + "-ensemble", TenantID: s.Contract.Scope.TenantId, ProjectID: s.Contract.Scope.ProjectId, TaskID: s.Contract.TaskId,
		AgentRunID: st.AgentRunID + "-ensemble", Role: contract.RoleName(s.Contract.Role), Model: rd.Model, SandboxID: s.Attestation.SandboxID, AttestationDigest: s.Attestation.Digest,
		SystemPrompt:  strings.TrimSpace("You are an independent reviewer. Tool use is not available; answer from the evidence only.\n\n" + CompletionProtocol + c.outputSchemaPrompt(s.Contract)),
		PolicyProfile: c.Cfg.PolicyProfile, Workdir: c.Cfg.Workdir, AllowedTools: []string{}, PermissionMode: "plan"}
	h, err := ex.Start(ctx, spec)
	if err != nil {
		rec.Reason = "ensemble second opinion could not start (" + rd.Model + "): " + err.Error()
		return finishRec()
	}
	defer func() { _ = ex.Terminate(ctx, h, "ensemble review done") }()
	in := adapters.TurnInput{Message: c.ensembleBrief(s, df)}
	var second *adapters.Event
	for turn := 0; turn < maxTurns && second == nil; turn++ {
		ch, err := ex.RunTurn(ctx, h, in)
		if err != nil {
			rec.Reason = "ensemble second opinion failed (" + rd.Model + "): " + err.Error()
			return finishRec()
		}
		in = adapters.TurnInput{}
		for e := range ch {
			switch e.Type {
			case adapters.EvUsage:
				s.Budget.AddUsage(e.TokensIn, e.TokensOut, e.USD)
			case adapters.EvCompletionClaim:
				if second == nil {
					ev := e
					second = &ev
				}
			case adapters.EvToolCallRequest:
				in.ToolResults = append(in.ToolResults, adapters.ToolResult{CallID: e.CallID, Status: "denied", ErrorCode: string(herr.PolicyDeny), Message: "no tools in an ensemble review: answer from the evidence"})
			}
		}
		if second == nil && in.Message == "" {
			in.Message = "End your message with your verdict marker: " + c.completionExample(s.Contract)
		}
	}
	if second == nil {
		rec.Reason = fmt.Sprintf("ensemble second opinion (%s) gave no verdict in %d turn(s)", rd.Model, maxTurns)
		return finishRec()
	}
	rec.SecondVerdict = ClaimVerdict(second.Payload)
	rec.Agreed = rec.SecondVerdict == rec.PrimaryVerdict
	if rec.Agreed {
		rec.Reason = "both models agree: " + rec.PrimaryVerdict
	} else {
		rec.Reason = fmt.Sprintf("models disagree: %s says %s, %s says %s — a human decides", rec.PrimaryModel, rec.PrimaryVerdict, rec.SecondModel, rec.SecondVerdict)
	}
	return finishRec()
}
