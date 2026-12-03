package contract

import (
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"google.golang.org/protobuf/proto"
)

func base() *commonv1.TaskContract {
	return &commonv1.TaskContract{TaskId: "t_101", WorkItemId: "wi_1", Scope: &commonv1.TenantScope{TenantId: "t_acme", ProjectId: "p_shop"},
		Role: commonv1.AgentRole_AGENT_ROLE_DEVELOPER, Goal: "Implement login",
		Acceptance: []*commonv1.AcceptanceCriterion{
			{AcId: "AC-1", Statement: "valid credentials return a token", VerificationMethods: []string{"unit_test", "api_test"}},
			{AcId: "AC-2", Statement: "bad password ⇒ 401", VerificationMethods: []string{"unit_test", "manual_review"}},
		},
		RiskTier: commonv1.RiskTier_RISK_TIER_T1, Autonomy: commonv1.AutonomyLevel_AUTONOMY_LEVEL_L3,
		Budget: &commonv1.Budget{Tokens: 200000, Usd: 5, WallClockSec: 3600, ToolCalls: 100, RepairLoops: 9}}
}

func contains(l []string, x string) bool {
	for _, v := range l {
		if v == x {
			return true
		}
	}
	return false
}

func TestCompileT1(t *testing.T) {
	c, err := Compile(base(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.Autonomy != commonv1.AutonomyLevel_AUTONOMY_LEVEL_L2 {
		t.Fatal("autonomy must be capped at tier max (L2 for T1)")
	}
	for _, x := range []string{"lint", "typecheck", "unit", "unit:AC-1", "api:AC-1", "unit:AC-2"} {
		if !contains(c.RequiredChecks, x) {
			t.Fatalf("checks %v missing %s", c.RequiredChecks, x)
		}
	}
	if c.Budget.RepairLoops != 3 || c.EscalationSlaMinutes != 240 || c.ContextProfile != "standard" || c.MemoryProfile != "developer.default@1" {
		t.Fatalf("%+v", c)
	}
	if c.Acceptance[0].MinProofLevel != commonv1.ProofLevel_PROOF_LEVEL_P2 {
		t.Fatal("proof level floor")
	}
	if !contains(c.ProtectedPaths, ".github/workflows/**") || !contains(c.ForbiddenActions, "shell.exec:git push --force") {
		t.Fatal("defaults")
	}
	if !Verify(c) {
		t.Fatal("hash")
	}
	// idempotent
	c2, err := Compile(c, nil)
	if err != nil || c2.ContractHash != c.ContractHash {
		t.Fatalf("compile must be idempotent: %v", err)
	}
	// tamper ⇒ rejected
	bad := proto.Clone(c).(*commonv1.TaskContract)
	bad.Goal = "x"
	if Verify(bad) {
		t.Fatal("tamper not detected")
	}
	if _, err := Compile(bad, nil); !herr.Is(err, herr.BadInput) {
		t.Fatalf("tampered contract compiled: %v", err)
	}
}

func TestBlockedSpecWithoutAcceptance(t *testing.T) {
	c := base()
	c.Acceptance = nil
	if _, err := Compile(c, nil); !herr.Is(err, herr.BlockedSpec) {
		t.Fatalf("err %v", err)
	}
	c = base()
	c.Acceptance = []*commonv1.AcceptanceCriterion{{AcId: "AC-1"}}
	if _, err := Compile(c, nil); !herr.Is(err, herr.BlockedSpec) {
		t.Fatal("unverifiable AC accepted")
	}
	c = base()
	c.Goal = " "
	if _, err := Compile(c, nil); !herr.Is(err, herr.BlockedSpec) {
		t.Fatal("goal-less task accepted")
	}
}

func TestTierProfilesT3AndProjectFloor(t *testing.T) {
	c := base()
	c.RiskTier = commonv1.RiskTier_RISK_TIER_T3
	out, err := Compile(c, nil)
	if err != nil {
		t.Fatal(err)
	}
	th := Thresholds(out)
	if out.Budget.RepairLoops != 2 || !contains(out.RequiredChecks, "security_scan") || th.MaxNewDependencies != 1 || !th.BlockSuppressions || out.ContextProfile != "deep" || out.NoOpenUnknownsAbove != "low" {
		t.Fatalf("%+v %+v", out, th)
	}
	// project floor raises tier; entropy overrides only tighten
	c = base()
	loose := EntropyThresholds{MaxDuplicationPct: 50, MaxNewDependencies: 1, MaxComplexityDelta: 99}
	out, _ = Compile(c, &ProjectPolicy{RiskFloor: commonv1.RiskTier_RISK_TIER_T2, Entropy: &loose, ProtectedPaths: []string{"migrations/**"}, ForbiddenAction: []string{"scm.release"}})
	th = Thresholds(out)
	if out.RiskTier != commonv1.RiskTier_RISK_TIER_T2 || th.MaxDuplicationPct != 3 || th.MaxNewDependencies != 1 || !contains(out.ProtectedPaths, "migrations/**") || !contains(out.ForbiddenActions, "scm.release") {
		t.Fatalf("%+v %+v", out.RiskTier, th)
	}
	// L1 forbids git push
	c = base()
	c.Autonomy = commonv1.AutonomyLevel_AUTONOMY_LEVEL_L1
	out, _ = Compile(c, nil)
	if !contains(out.ForbiddenActions, "shell.exec:git push") {
		t.Fatal(out.ForbiddenActions)
	}
}

func TestValidation(t *testing.T) {
	for name, mut := range map[string]func(*commonv1.TaskContract){
		"no tenant": func(c *commonv1.TaskContract) { c.Scope.TenantId = "" },
		"no tier":   func(c *commonv1.TaskContract) { c.RiskTier = 0 },
		"no role":   func(c *commonv1.TaskContract) { c.Role = 0 },
		"no budget": func(c *commonv1.TaskContract) { c.Budget = &commonv1.Budget{} },
		"bad ctx":   func(c *commonv1.TaskContract) { c.ContextProfile = "huge" },
		"dup ac":    func(c *commonv1.TaskContract) { c.Acceptance[1].AcId = "AC-1" },
	} {
		c := base()
		mut(c)
		if _, err := Compile(c, nil); err == nil {
			t.Fatalf("%s accepted", name)
		}
	}
}

func TestReadOnlyTaskGetsNoUnrunnableChecks(t *testing.T) {
	in := base()
	in.Role = commonv1.AgentRole_AGENT_ROLE_ARCHITECT
	in.RequiredChecks = nil
	in.AllowedCapabilities = []string{"fs.read", "git.read", "web.search"}
	out, err := Compile(in, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.GetRequiredChecks()) != 0 {
		t.Fatalf("read-only task must not get checks it cannot run, got %v", out.GetRequiredChecks())
	}
	if !CanRunChecks([]string{"fs.read", "test.run"}) || !CanRunChecks(nil) || CanRunChecks([]string{"fs.read"}) {
		t.Fatal("CanRunChecks")
	}
}

// A docs task is proven by the harness's documentation checks (docs:<AC>), never by lint / typecheck / unit tests.
func TestCompileDocsTaskRequiresDocumentationChecks(t *testing.T) {
	in := base()
	in.Role = commonv1.AgentRole_AGENT_ROLE_DOCS
	in.AllowedCapabilities = []string{"fs.read", "fs.write", "git.read", "lint.run"}
	c, err := Compile(in, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.RequiredChecks) != len(c.Acceptance) {
		t.Fatalf("required checks %v, want one docs check per AC", c.RequiredChecks)
	}
	for _, ac := range c.Acceptance {
		if !contains(c.RequiredChecks, DocsCheckPrefix+ac.AcId) {
			t.Fatalf("missing docs check for %s in %v", ac.AcId, c.RequiredChecks)
		}
	}
}
