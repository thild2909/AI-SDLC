package domain

import (
	"strings"
	"testing"
)

func parentT() *DelegationParent {
	return &DelegationParent{TaskID: "task-T-1", RootTaskID: "task-T-1", FencingToken: 7, OwnershipPaths: []string{"src/auth/**"}, SideEffect: "SE2",
		Budget: &Budget{Tokens: 100_000, USD: 4, WallClockSec: 3600}}
}

func ask() DelegationAsk {
	return DelegationAsk{ParentFencingToken: 7, Role: "qa", Goal: "tests", OwnershipPaths: []string{"src/auth/tests/**"}, SideEffect: "SE1", Budget: Budget{Tokens: 80_000, USD: 1}}
}

func TestValidateDelegationAccepts(t *testing.T) {
	v := ValidateDelegation(parentT(), ask(), nil, []LeasedTask{{TaskID: "task-T-1", OwnershipPaths: []string{"src/auth/**"}}}, 0, DelegationLimits{})
	if !v.OK || v.Depth != 1 || v.Budget.Tokens != 50_000 || v.Budget.USD != 1 || v.Budget.WallClockSec != 3600 {
		t.Fatalf("%+v", v)
	}
}

func TestValidateDelegationRefusals(t *testing.T) {
	open := []OpenChild{{ParentTaskID: "task-T-1", Status: DelegationRunning, OwnershipPaths: []string{"src/auth/tests/unit/**"}, Budget: Budget{Tokens: 10}}}
	cases := []struct {
		name   string
		mut    func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits)
		reason string
	}{
		{"stale token", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			a.ParentFencingToken = 6
			return nil, nil, 0, DelegationLimits{}
		}, "stale parent fencing token"},
		{"role", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			a.Role = "release"
			return nil, nil, 0, DelegationLimits{}
		}, "cannot be delegated"},
		{"SE ceiling", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			a.SideEffect = "SE2"
			return nil, nil, 0, DelegationLimits{}
		}, "exceeds the delegation ceiling"},
		{"depth", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			p.Depth = 2
			return nil, nil, 0, DelegationLimits{}
		}, "depth limit"},
		{"work item limit", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			return nil, nil, 16, DelegationLimits{}
		}, "per work item"},
		{"fan-out", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			return []OpenChild{{ParentTaskID: "task-T-1", Status: DelegationCompleted, Budget: Budget{Tokens: 1}}}, nil, 1, DelegationLimits{MaxPerTask: 1}
		}, "fan-out limit"},
		{"outside parent", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			a.OwnershipPaths = []string{"src/billing/**"}
			return nil, nil, 0, DelegationLimits{}
		}, "outside the parent's ownership"},
		{"overlaps open child", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			return open, nil, 1, DelegationLimits{}
		}, "overlaps open sub-task"},
		{"overlaps other running task", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			return nil, []LeasedTask{{TaskID: "task-T-9", OwnershipPaths: []string{"src/auth/tests/e2e.ts"}}}, 0, DelegationLimits{}
		}, "overlaps running task task-T-9"},
		{"budget exhausted", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			return []OpenChild{{ParentTaskID: "task-T-1", Status: DelegationCompleted, Budget: Budget{Tokens: 100_000}}}, nil, 1, DelegationLimits{}
		}, "token budget is exhausted"},
		{"SE1 without paths", func(p *DelegationParent, a *DelegationAsk) ([]OpenChild, []LeasedTask, int, DelegationLimits) {
			a.OwnershipPaths = nil
			return nil, nil, 0, DelegationLimits{}
		}, "needs ownership paths"},
		{"no parent", nil, "not running"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p, a := parentT(), ask()
			var v DelegationVerdict
			if c.mut == nil {
				v = ValidateDelegation(nil, a, nil, nil, 0, DelegationLimits{})
			} else {
				all, leased, n, lim := c.mut(p, &a)
				v = ValidateDelegation(p, a, all, leased, n, lim)
			}
			if v.OK || !strings.Contains(v.Reason, c.reason) {
				t.Fatalf("%+v", v)
			}
		})
	}
}

func TestPathWithin(t *testing.T) {
	for _, c := range []struct {
		child, parent string
		want          bool
	}{
		{"src/auth/tests/**", "src/auth/**", true}, {"src/auth/x.ts", "src/auth", true}, {"src/authx/y", "src/auth", false},
		{"src/billing/**", "src/auth/**", false}, {"anything", "**", true}, {"src/auth/a.ts", "src/*/a.ts", true}, {"src/**", "src/auth/**", false},
	} {
		if got := PathWithin(c.child, c.parent); got != c.want {
			t.Errorf("PathWithin(%q, %q) = %v", c.child, c.parent, got)
		}
	}
}
