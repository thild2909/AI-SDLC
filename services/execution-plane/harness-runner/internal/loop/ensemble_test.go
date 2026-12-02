package loop

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
)

func verdictClaim(v string) adapters.Event {
	return adapters.Event{Type: adapters.EvCompletionClaim, Summary: "reviewed", EvidenceRefs: []string{}, Payload: map[string]any{"summary": "reviewed", "verdict": v}}
}

type ensembleRun struct {
	h      *harness
	second *adapters.MockExecutor
	asked  []string
}

func runEnsembleCase(t *testing.T, tier commonv1.RiskTier, primary, second string, rtr *router.Router, adaptersList []string) ensembleRun {
	t.Helper()
	sec := adapters.NewMock(adapters.MockOptions{ID: "codex-mock", Turns: []adapters.MockTurn{turn(tool("fs.read", map[string]any{"path": "x"}, "s1")), turn(verdictClaim(second))}})
	er := ensembleRun{second: sec}
	er.h = build(t, hopts{rtr: rtr, contract: makeContract(t, contractOpts{role: commonv1.AgentRole_AGENT_ROLE_REVIEWER, tier: tier}),
		cfg: func(c *Config) { c.Ensemble = EnsembleConfig{Enabled: true, Adapters: adaptersList} },
		second: func(a string) (adapters.Executor, error) {
			er.asked = append(er.asked, a)
			if a == "codex" {
				return sec, nil
			}
			return nil, fmt.Errorf("no %s", a)
		},
		turns: []adapters.MockTurn{turn(write("src/auth/login.ts", good, "w1")), turn(verdictClaim(primary))}})
	return er
}

func TestEnsembleAgreementAccepts(t *testing.T) {
	er := runEnsembleCase(t, commonv1.RiskTier_RISK_TIER_T3, "approve", "APPROVE", nil, []string{"codex"})
	r := er.h.run(t, 1)
	if r.Outcome != ReadyForVerification {
		t.Fatalf("%s: %s", r.Outcome, r.Reason)
	}
	if len(er.second.Started) != 1 {
		t.Fatal("second opinion session not started")
	}
	sp := er.second.Started[0]
	if sp.Model == er.h.exec.Started[0].Model || !strings.HasPrefix(sp.Model, "gpt-5-codex") || sp.PermissionMode != "plan" || len(sp.AllowedTools) != 0 {
		t.Fatalf("independent read-only second model of another vendor: %+v", sp)
	}
	brief := er.second.Inputs[0].Input.Message
	if strings.Contains(brief, "approve") || !strings.Contains(brief, "workspace_diff") || !strings.Contains(brief, "AC-1") {
		t.Fatalf("second model sees the evidence, never the primary verdict:\n%s", brief)
	}
	if res := er.second.Inputs[1].Input.ToolResults; len(res) != 1 || res[0].Status != "denied" {
		t.Fatalf("no tools in an ensemble review: %+v", res)
	}
	if !contains(er.h.evidence.Kinds(), "ensemble_verification") {
		t.Fatal("ensemble evidence")
	}
	var rec EnsembleRecord
	for _, e := range er.h.journal(t) {
		if e.Kind == KEnsembleVerdict {
			_ = json.Unmarshal(e.Payload, &rec)
		}
	}
	if !rec.Agreed || rec.SecondAdapter != "codex" || rec.PrimaryVerdict != "verdict=approve" {
		t.Fatalf("journal %+v", rec)
	}
}

func TestEnsembleDisagreementEscalates(t *testing.T) {
	er := runEnsembleCase(t, commonv1.RiskTier_RISK_TIER_T4, "approve", "request_changes", nil, []string{"codex"})
	r := er.h.run(t, 1)
	if r.Outcome != Escalated || !strings.Contains(r.Reason, "disagree") {
		t.Fatalf("%s: %s", r.Outcome, r.Reason)
	}
	if contains(er.h.evidence.Kinds(), "harness_completion") {
		t.Fatal("a disagreed claim is never ready for verification")
	}
}

func TestEnsembleFailsClosedWithoutSecondModel(t *testing.T) {
	only := router.New(router.Config{AllowedModels: []string{"mock-frontier"}})
	er := runEnsembleCase(t, commonv1.RiskTier_RISK_TIER_T3, "approve", "approve", only, nil)
	r := er.h.run(t, 1)
	if r.Outcome != Escalated || !strings.Contains(r.Reason, "no second model") {
		t.Fatalf("%s: %s", r.Outcome, r.Reason)
	}
}

func TestEnsembleNotAppliedBelowMinTier(t *testing.T) {
	er := runEnsembleCase(t, commonv1.RiskTier_RISK_TIER_T2, "approve", "request_changes", nil, []string{"codex"})
	if r := er.h.run(t, 1); r.Outcome != ReadyForVerification || len(er.second.Started) != 0 {
		t.Fatalf("%s: %s", r.Outcome, r.Reason)
	}
}

func TestClaimVerdict(t *testing.T) {
	a := ClaimVerdict(map[string]any{"verdicts": []any{map[string]any{"ac_id": "AC-2", "status": "failed"}, map[string]any{"ac_id": "AC-1", "status": "passed"}}})
	b := ClaimVerdict(map[string]any{"verdicts": []any{map[string]any{"ac_id": "AC-1", "status": "PASSED"}, map[string]any{"ac_id": "AC-2", "status": "not_run"}}})
	if a != b || a != "acs:AC-1=pass,AC-2=fail" {
		t.Fatalf("%s vs %s", a, b)
	}
	if ClaimVerdict(map[string]any{"summary": "x"}) != "complete" || ClaimVerdict(map[string]any{"passed": false}) != "passed=false" {
		t.Fatal("fallbacks")
	}
}
