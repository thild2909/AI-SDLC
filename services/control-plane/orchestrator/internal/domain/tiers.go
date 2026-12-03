// Package domain holds the pure, deterministic rules the orchestrator applies (docs/03 §3, §5, §6).
// Everything here is safe to call from Temporal workflow code: no I/O, no clocks, no randomness,
// and no map iteration that leaks into ordering.
//
// Ported from aeip/packages/ (archive/aeip-v2.bundle) contracts/src/vocabulary.ts (TIER_PROFILES), work/src/gates.ts,
// work/src/ownership.ts, work/src/scheduler.ts and platform/src/services/plans.ts (critique).
package domain

import (
	"fmt"
	"strings"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
)

// Tier is the short risk tier name ("T0".."T4").
type Tier string

const (
	T0 Tier = "T0"
	T1 Tier = "T1"
	T2 Tier = "T2"
	T3 Tier = "T3"
	T4 Tier = "T4"
)

// Rank orders tiers; unknown tiers rank as T4 (fail-closed: unknown risk is treated as critical).
func (t Tier) Rank() int {
	switch t {
	case T0:
		return 0
	case T1:
		return 1
	case T2:
		return 2
	case T3:
		return 3
	default:
		return 4
	}
}

// AtLeast reports whether t ≥ o.
func (t Tier) AtLeast(o Tier) bool { return t.Rank() >= o.Rank() }

// TierFromProto maps the proto enum; UNSPECIFIED maps to T4 (fail-closed).
func TierFromProto(t commonv1.RiskTier) Tier {
	switch t {
	case commonv1.RiskTier_RISK_TIER_T0:
		return T0
	case commonv1.RiskTier_RISK_TIER_T1:
		return T1
	case commonv1.RiskTier_RISK_TIER_T2:
		return T2
	case commonv1.RiskTier_RISK_TIER_T3:
		return T3
	default:
		return T4
	}
}

// Proto maps back to the proto enum.
func (t Tier) Proto() commonv1.RiskTier {
	return commonv1.RiskTier(t.Rank() + 1)
}

// Autonomy is the short autonomy level ("L0".."L4").
type Autonomy string

func autonomyRank(a Autonomy) int {
	if len(a) == 2 && a[0] == 'L' && a[1] >= '0' && a[1] <= '4' {
		return int(a[1] - '0')
	}
	return 0 // unknown → most restrictive
}

// AutonomyFromProto maps the proto enum; UNSPECIFIED → L0 (fail-closed).
func AutonomyFromProto(a commonv1.AutonomyLevel) Autonomy {
	if a <= commonv1.AutonomyLevel_AUTONOMY_LEVEL_UNSPECIFIED || a > commonv1.AutonomyLevel_AUTONOMY_LEVEL_L4 {
		return "L0"
	}
	return Autonomy(fmt.Sprintf("L%d", int(a)-1))
}

// Proto maps back to the proto enum.
func (a Autonomy) Proto() commonv1.AutonomyLevel {
	return commonv1.AutonomyLevel(autonomyRank(a) + 1)
}

// MinAutonomy returns the more restrictive of two levels.
func MinAutonomy(a, b Autonomy) Autonomy {
	if autonomyRank(a) <= autonomyRank(b) {
		return a
	}
	return b
}

// SideEffect is the short side-effect class ("SE0".."SE4").
type SideEffect string

// SideEffectRank orders side-effect classes; unknown ranks as SE4 (fail-closed).
func SideEffectRank(s SideEffect) int {
	if len(s) == 3 && strings.HasPrefix(string(s), "SE") && s[2] >= '0' && s[2] <= '4' {
		return int(s[2] - '0')
	}
	return 4
}

// SideEffectFromProto maps the proto enum; UNSPECIFIED → SE4 (fail-closed).
func SideEffectFromProto(s commonv1.SideEffectClass) SideEffect {
	if s <= commonv1.SideEffectClass_SIDE_EFFECT_CLASS_UNSPECIFIED || s > commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE4 {
		return "SE4"
	}
	return SideEffect(fmt.Sprintf("SE%d", int(s)-1))
}

// SideEffectProto maps back to the proto enum.
func SideEffectProto(s SideEffect) commonv1.SideEffectClass {
	return commonv1.SideEffectClass(SideEffectRank(s) + 1)
}

// MaxSideEffect returns the highest class of the list ("SE0" for an empty list).
func MaxSideEffect(xs []SideEffect) SideEffect {
	best := SideEffect("SE0")
	for _, x := range xs {
		if SideEffectRank(x) > SideEffectRank(best) {
			best = x
		}
	}
	return best
}

// TierProfile is the per-tier process policy (docs/03 §3.1). Code, not config.
type TierProfile struct {
	RequiredGates      []string
	MinReviewers       int
	MaxAutonomy        Autonomy
	RepairLoops        int
	PlanningConsensus  bool
	AmbiguityThreshold float64
	// HumanSpecApproval: the spec must be approved by a human (spec_approved signal).
	HumanSpecApproval bool
	// HumanPlanApproval: the plan must be approved by a human (plan_approved signal); otherwise auto per policy.
	HumanPlanApproval bool
	// ContractFirst: the plan must contain an output-contract (architecture/API) node before fan-out.
	ContractFirst bool
	// InboxSLAMinutes is the SLA put on inbox items created for this tier.
	InboxSLAMinutes int32
}

var tierProfiles = map[Tier]TierProfile{
	T0: {RequiredGates: []string{"G2"}, MinReviewers: 0, MaxAutonomy: "L3", RepairLoops: 3, AmbiguityThreshold: 0.6, HumanSpecApproval: false, HumanPlanApproval: false, InboxSLAMinutes: 240},
	T1: {RequiredGates: []string{"G1", "G2", "G3"}, MinReviewers: 1, MaxAutonomy: "L2", RepairLoops: 3, AmbiguityThreshold: 0.4, HumanSpecApproval: true, HumanPlanApproval: false, InboxSLAMinutes: 240},
	T2: {RequiredGates: []string{"G1", "G2", "G3", "G4", "G5", "GD"}, MinReviewers: 2, MaxAutonomy: "L2", RepairLoops: 4, AmbiguityThreshold: 0.25, HumanSpecApproval: true, HumanPlanApproval: true, InboxSLAMinutes: 240},
	T3: {RequiredGates: []string{"G0", "G1", "G2", "G3", "G4", "G5", "G6", "GD"}, MinReviewers: 3, MaxAutonomy: "L2", RepairLoops: 2, PlanningConsensus: true, AmbiguityThreshold: 0.15, HumanSpecApproval: true, HumanPlanApproval: true, ContractFirst: true, InboxSLAMinutes: 60},
	T4: {RequiredGates: []string{"G0", "G1", "G2", "G3", "G4", "G5", "G6", "GD"}, MinReviewers: 3, MaxAutonomy: "L1", RepairLoops: 2, PlanningConsensus: true, AmbiguityThreshold: 0.1, HumanSpecApproval: true, HumanPlanApproval: true, ContractFirst: true, InboxSLAMinutes: 60},
}

// Profile returns the tier profile (unknown tier → T4 profile).
func Profile(t Tier) TierProfile {
	if p, ok := tierProfiles[t]; ok {
		return p
	}
	return tierProfiles[T4]
}

// taskLevelExcluded are gates evaluated at work-item level, not per task (G0 discovery, G5/G6 release).
var taskLevelExcluded = map[string]bool{"G0": true, "G5": true, "G6": true}

// TaskGates returns the gates every task of this tier must pass before the orchestrator may complete it.
// G1 is a spec gate; it is still bound to each task so a stale spec blocks completion (ported from taskGatesFor).
func TaskGates(t Tier) []string {
	var out []string
	for _, g := range Profile(t).RequiredGates {
		if !taskLevelExcluded[g] {
			out = append(out, g)
		}
	}
	return out
}

// readOnlyRoles cannot run checks (agents/roles/*.json: no test.run / lint.run / shell.exec), so they can never produce
// G2 (lint/typecheck) or G3 (per-AC proof) evidence; their output is proven by the implementing and verifier tasks.
var readOnlyRoles = map[string]bool{"architect": true, "ba": true, "planner": true, "product": true, "designer": true,
	"database": true, "monitoring": true, "compliance": true, "test_planner": true, "estimator": true, "supervisor": true}

// TaskGatesFor is TaskGates for one task: G2/G3 are dropped for read-only roles (else their completion blocks forever).
// Kept for workflow histories recorded before wil-read-only-task-gates v2; new runs use ReadOnlyTaskGatesFor.
func TaskGatesFor(t Tier, role string) []string {
	return dropGates(t, role, map[string]bool{"G2": true, "G3": true})
}

// readOnlyDropped: gates a read-only task cannot produce evidence for — G2 (lint/typecheck), G3 (per-AC proof), G4
// (review of a code diff it does not have) and GD (diff/entropy audit of a diff it does not have).
var readOnlyDropped = map[string]bool{"G2": true, "G3": true, "G4": true, "GD": true}

// ReadOnlyTaskGatesFor is TaskGates for one task with G2/G3/G4/GD dropped for read-only roles (architect, ba,
// planner, product): only G1 (the spec is current) still binds their completion.
func ReadOnlyTaskGatesFor(t Tier, role string) []string {
	return dropGates(t, role, readOnlyDropped)
}

// noDiffRoles run checks (test.run / lint.run, so G2/G3 apply) but are denied fs.write / git.commit
// (agents/roles/{reviewer,security,verifier}.json): their change review sees an empty diff (`empty_run`, never a pass),
// so G4 and GD can never pass for them.
var noDiffRoles = map[string]bool{"reviewer": true, "security": true, "verifier": true}

var noDiffDropped = map[string]bool{"G4": true, "GD": true}

// docsRoles write documents, not code: G2 (lint/typecheck), G4 (code security scans) and GD (no producer) never see
// anything to check; their ACs are proven under G3 by the harness's documentation checks (docs:<AC>, P2) and the
// requester reviews the documents (design review). Same rule as the platform's taskGates.
var docsRoles = map[string]bool{"docs": true}

var docsDropped = map[string]bool{"G2": true, "G4": true, "GD": true}

// RoleTaskGates is the gate set of one task by role (wil-read-only-task-gates v3): read-only roles keep only G1,
// no-diff roles drop G4/GD, builders keep the tier's task gates. Never empty: a role whose tier gates are all dropped
// (e.g. an architect at T0, whose only task gate is G2) is bound to G1, because a summary with no required gate never
// passes (EvaluateGates) and the task would loop to escalation.
func RoleTaskGates(t Tier, role string) []string {
	var out []string
	switch {
	case readOnlyRoles[role]:
		out = dropGates(t, role, readOnlyDropped)
	case noDiffRoles[role]:
		for _, g := range TaskGates(t) {
			if !noDiffDropped[g] {
				out = append(out, g)
			}
		}
	case docsRoles[role]:
		for _, g := range TaskGates(t) {
			if !docsDropped[g] {
				out = append(out, g)
			}
		}
	default:
		out = TaskGates(t)
	}
	if len(out) == 0 {
		return []string{"G1"}
	}
	return out
}

// IsThreatModelTask: the design-stage threat model the planner adds before every builder (role security, node
// `T-threat*`; the AI service planner and its repairs use that id). Distinct from the post-implementation security
// review (`T-secreview`), which runs after the builders.
func IsThreatModelTask(role, taskID string) bool {
	return role == "security" && strings.HasPrefix(taskID, "T-threat")
}

// PlanTaskGates is RoleTaskGates for one plan task. The design-stage threat model runs BEFORE any builder, so there is
// no code to lint (G2) and no test that could prove the work item's acceptance criteria (G3): those gates blocked it
// forever (repair loop → escalation) and every builder waiting on it. Like the other design tasks it is bound to G1
// only (its output is reviewed by the requester's design approval, isStageDesignTask). The gate list is only the
// EvaluateGates activity input, so this is replay-safe for running workflows. Same rule as the platform's taskGates.
func PlanTaskGates(t Tier, role, taskID string) []string {
	if !IsThreatModelTask(role, taskID) {
		return RoleTaskGates(t, role)
	}
	var out []string
	for _, g := range TaskGates(t) {
		if !readOnlyDropped[g] {
			out = append(out, g)
		}
	}
	if len(out) == 0 {
		return []string{"G1"}
	}
	return out
}

func dropGates(t Tier, role string, drop map[string]bool) []string {
	gates := TaskGates(t)
	if !readOnlyRoles[role] {
		return gates
	}
	out := gates[:0:0]
	for _, g := range gates {
		if !drop[g] {
			out = append(out, g)
		}
	}
	return out
}

// ReleaseGates returns the work-item level release-verification gates. G6 is always required for Done
// (the work-item state machine guards releasing → done with G6), G5 for tiers that require it.
func ReleaseGates(t Tier) []string {
	var out []string
	for _, g := range Profile(t).RequiredGates {
		if g == "G5" {
			out = append(out, "G5")
		}
	}
	return append(out, "G6")
}

// ReleaseNeedsDeployment: the tier requires release gates (G5 and/or G6) whose evidence only a deployment records
// (smoke, rollback readiness, production telemetry/canary/smoke) — T2+. T0/T1 reach done on pre-production proof.
func ReleaseNeedsDeployment(t Tier) bool {
	for _, g := range Profile(t).RequiredGates {
		if g == "G5" || g == "G6" {
			return true
		}
	}
	return false
}

// AmbiguityThreshold returns the effective threshold: the stricter of the tier policy and the AI-proposed one.
func AmbiguityThreshold(t Tier, proposed float64) float64 {
	th := Profile(t).AmbiguityThreshold
	if proposed > 0 && proposed < th {
		return proposed
	}
	return th
}

// AutonomyCap caps the AI-proposed autonomy by the tier maximum.
func AutonomyCap(t Tier, proposed Autonomy) Autonomy {
	if proposed == "" {
		return Profile(t).MaxAutonomy
	}
	return MinAutonomy(proposed, Profile(t).MaxAutonomy)
}

// ReleaseNeedsHumanApproval implements the release approval rule (docs/03 §3.3, §16 Q): SE3/SE4 side effects
// always need a human approval package; tiers ≥ T2 need one regardless of side effects (≥ 1 human reviewer).
func ReleaseNeedsHumanApproval(t Tier, maxSE SideEffect) bool {
	return SideEffectRank(maxSE) >= 3 || t.AtLeast(T2)
}

// SpecReplayThreshold is the minimum fresh-session replay score for G1 (docs/03 §4.1).
const SpecReplayThreshold = 0.8

// MaxQuestionsPerRound caps clarifying questions per round (docs/03 §4.1: ≤4 questions per round).
const MaxQuestionsPerRound = 4
