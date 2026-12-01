package domain

import (
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/stretchr/testify/require"
)

func TestTierMappingFailsClosed(t *testing.T) {
	require.Equal(t, T4, TierFromProto(commonv1.RiskTier_RISK_TIER_UNSPECIFIED))
	require.Equal(t, T2, TierFromProto(commonv1.RiskTier_RISK_TIER_T2))
	require.Equal(t, commonv1.RiskTier_RISK_TIER_T3, T3.Proto())
	require.Equal(t, Autonomy("L0"), AutonomyFromProto(commonv1.AutonomyLevel_AUTONOMY_LEVEL_UNSPECIFIED))
	require.Equal(t, SideEffect("SE4"), SideEffectFromProto(commonv1.SideEffectClass_SIDE_EFFECT_CLASS_UNSPECIFIED))
	require.Equal(t, Autonomy("L1"), AutonomyCap(T4, "L3"), "autonomy capped by tier")
	require.Equal(t, Autonomy("L2"), AutonomyCap(T1, "L3"))
	require.Equal(t, Autonomy("L1"), AutonomyCap(T1, "L1"))
}

func TestTierPolicy(t *testing.T) {
	require.Equal(t, []string{"G2"}, TaskGates(T0))
	require.Equal(t, []string{"G1", "G2", "G3", "G4", "GD"}, TaskGates(T2))
	require.Equal(t, []string{"G6"}, ReleaseGates(T1))
	require.Equal(t, []string{"G5", "G6"}, ReleaseGates(T3))
	require.InDelta(t, 0.25, AmbiguityThreshold(T2, 0.5), 1e-9, "stricter of tier and proposed")
	require.InDelta(t, 0.2, AmbiguityThreshold(T2, 0.2), 1e-9)
	require.False(t, ReleaseNeedsHumanApproval(T1, "SE2"))
	require.True(t, ReleaseNeedsHumanApproval(T1, "SE3"))
	require.True(t, ReleaseNeedsHumanApproval(T2, "SE1"))
	require.False(t, Profile(T1).HumanPlanApproval)
	require.True(t, Profile(T2).HumanPlanApproval)
	require.Equal(t, Profile(T4), Profile("bogus"))
}

func TestEvaluateGatesInvariant(t *testing.T) {
	ok := GateSummary{Required: []string{"G2", "G3"}, AllPassed: true, SummaryHash: "h", Results: []GateOutcome{{Gate: "G2", Status: "passed"}, {Gate: "G3", Status: "passed"}}}
	require.True(t, EvaluateGates(ok).Passed)

	for _, st := range []string{"not_run", "skipped", "blocked", "stale", "failed", "waived"} {
		s := ok
		s.Results = []GateOutcome{{Gate: "G2", Status: "passed"}, {Gate: "G3", Status: st}}
		ev := EvaluateGates(s)
		require.False(t, ev.Passed, "status %s must not pass", st)
		require.Equal(t, []string{"G3"}, ev.Failing)
	}
	waived := ok
	waived.Results = []GateOutcome{{Gate: "G2", Status: "passed"}, {Gate: "G3", Status: "waived", Reasons: []string{WaiverPrefix + "appr-1"}}}
	require.True(t, EvaluateGates(waived).Passed, "waiver backed by an approval counts")

	missing := ok
	missing.Results = missing.Results[:1]
	ev := EvaluateGates(missing)
	require.False(t, ev.Passed)
	require.Equal(t, []string{"G3"}, ev.Missing)

	noHash := ok
	noHash.SummaryHash = ""
	require.False(t, EvaluateGates(noHash).Passed, "completion must bind to a summary hash")
	lying := ok
	lying.AllPassed = false
	require.False(t, EvaluateGates(lying).Passed)
	require.False(t, EvaluateGates(GateSummary{AllPassed: true, SummaryHash: "h"}).Passed, "no required gate ≠ passed")

	latest := ok
	latest.Results = append(latest.Results, GateOutcome{Gate: "G3", Status: "failed"})
	require.False(t, EvaluateGates(latest).Passed, "the LATEST result counts")
}

func TestOwnership(t *testing.T) {
	cases := []struct {
		a, b string
		want bool
	}{
		{"src/a.ts", "src/a.ts", true},
		{"src/auth/", "src/auth/x.ts", true},
		{"src/a.ts", "src/b.ts", false},
		{"src/**", "src/auth/x.ts", true},
		{"src/**", "test/x.ts", false},
		{"src/*.ts", "src/a.ts", true},
		{"src/*.ts", "src/auth/a.ts", false},
		{"src/auth/**", "src/**", true},
		{"docs/**", "tests/**", false},
		{"src", "src/auth/**", true},
		{"pkg/{a,b}/**", "pkg/b/x.go", true},
		{"pkg/{a,b}/**", "pkg/c/x.go", false},
		{"", "anything", true},
		{"./src//a.ts", "src/a.ts", true},
	}
	for _, c := range cases {
		require.Equal(t, c.want, PathsOverlap(c.a, c.b), "%s ~ %s", c.a, c.b)
		require.Equal(t, c.want, PathsOverlap(c.b, c.a), "%s ~ %s (sym)", c.b, c.a)
	}
	require.NotNil(t, OwnershipConflict([]string{"a/**"}, []string{"b/x", "a/y"}))
	require.Nil(t, OwnershipConflict([]string{"a/**"}, []string{"b/x"}))
}

func plan() Plan {
	return Plan{PlanHash: "h", Tasks: []PlannedTask{
		{ID: "T-1", Role: "developer", AcceptanceRefs: []string{"AC-1"}, OwnershipPaths: []string{"src/**"}, SideEffect: "SE2"},
		{ID: "T-2", Role: "qa", DependsOn: []string{"T-1"}, AcceptanceRefs: []string{"AC-2"}, OwnershipPaths: []string{"src/tests/**"}, SideEffect: "SE1"},
		{ID: "T-3", Role: "docs", OwnershipPaths: []string{"docs/**"}, SideEffect: "SE0"},
	}}
}

func TestValidatePlan(t *testing.T) {
	require.Empty(t, ValidatePlan(plan(), T2, []string{"AC-1", "AC-2"}))
	require.Equal(t, SideEffect("SE2"), plan().MaxSideEffect())

	f := ValidatePlan(plan(), T2, []string{"AC-1", "AC-2", "AC-3"})
	require.Contains(t, f, "AC-3 is not covered by any task")

	p := plan()
	p.Tasks[1].DependsOn = nil // T-1 and T-2 now unordered with overlapping paths
	require.Contains(t, ValidatePlan(p, T2, nil), "T-1 and T-2 may edit the same files concurrently")

	p = plan()
	p.Tasks[0].DependsOn = []string{"T-2"}
	require.Contains(t, ValidatePlan(p, T2, nil)[0], "cycle")

	p = plan()
	p.Tasks[0].DependsOn = []string{"T-9"}
	require.Contains(t, ValidatePlan(p, T2, nil), "T-1 depends on unknown task T-9")

	p = plan()
	p.Tasks[0].OwnershipPaths = nil
	require.Contains(t, ValidatePlan(p, T1, nil), "T-1 has no ownership paths")

	f = ValidatePlan(plan(), T3, nil)
	require.Contains(t, f, "T3 plans must be contract-first (an output-contract node)")
	require.Contains(t, f, "T3 plans require planning consensus (planner → architect → critic)")

	require.Equal(t, []string{"plan has no tasks"}, ValidatePlan(Plan{}, T0, nil))
	order, err := plan().TopologicalOrder()
	require.NoError(t, err)
	require.Equal(t, []string{"T-1", "T-3", "T-2"}, order)
}

func TestCanLeaseFrontierAndOwnership(t *testing.T) {
	p := plan()
	p.Tasks = append(p.Tasks, PlannedTask{ID: "T-4", Role: "developer", OwnershipPaths: []string{"src/api/**"}})
	st := map[string]*TaskState{}
	for _, x := range p.Tasks {
		st[x.ID] = &TaskState{ID: x.ID, Status: TaskPending, MaxAttempts: 2}
	}
	ok, why := CanLease(p, st, "T-2")
	require.False(t, ok)
	require.Contains(t, why, "dependency T-1 not completed")

	ok, _ = CanLease(p, st, "T-1")
	require.True(t, ok)
	st["T-1"].Status = TaskLeased
	ok, why = CanLease(p, st, "T-4")
	require.False(t, ok, "T-4 overlaps the leased T-1")
	require.Contains(t, why, "ownership conflict with T-1")
	ok, _ = CanLease(p, st, "T-3")
	require.True(t, ok, "disjoint paths run in parallel")
	ok, _ = CanLease(p, st, "T-1")
	require.True(t, ok, "idempotent re-request")

	st["T-1"].Status = TaskCompleted
	ok, _ = CanLease(p, st, "T-2")
	require.True(t, ok)
	ok, why = CanLease(p, st, "T-1")
	require.False(t, ok)
	require.Contains(t, why, "completed")

	st["T-3"].Status, st["T-3"].Attempt = TaskNeedsFix, 2
	ok, why = CanLease(p, st, "T-3")
	require.False(t, ok)
	require.Contains(t, why, "repair limit")
	// a human "retry" after escalation re-opens the task as `ready` (platform escalated → ready): leasable again,
	// and it keeps holding its ownership paths
	st["T-3"].Status = TaskReady
	ok, why = CanLease(p, st, "T-3")
	require.True(t, ok, why)
	require.True(t, TaskReady.HoldsOwnership())

	ok, _ = CanLease(p, st, "T-9")
	require.False(t, ok)
	require.False(t, AllCompleted(p, st))
}
