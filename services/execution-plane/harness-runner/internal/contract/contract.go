// Package contract is the Task Contract Compiler (docs/06 §4).
//
// The orchestrator sends "Execute T as role" with a (possibly partial) msn.common.v1.TaskContract. Compile
// validates it and applies the risk-tier profile (docs/03 §3.1): autonomy cap, required checks, entropy
// thresholds, repair loops, protected paths, forbidden actions, SLA, context profile, memory profile.
// Rules:
//   - no acceptance criteria ⇒ BLOCKED_SPEC (return to Product Intelligence);
//   - the contract is hashed: contract_hash = sha256(canonical JSON of the contract without contract_hash);
//   - Compile is idempotent: Compile(Compile(c)) has the same hash.
package contract

import (
	"fmt"
	"sort"
	"strings"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/structpb"
)

// Tier is a risk tier short name (T0..T4).
type Tier string

const (
	T0 Tier = "T0"
	T1 Tier = "T1"
	T2 Tier = "T2"
	T3 Tier = "T3"
	T4 Tier = "T4"
)

// EntropyThresholds mirrors msn.guard.v1.EntropyThresholds (stored in TaskContract.entropy_thresholds as a Struct).
type EntropyThresholds struct {
	MaxDuplicationPct  float64 `json:"max_duplication_pct"`
	MaxNewDependencies int32   `json:"max_new_dependencies"`
	MaxComplexityDelta int32   `json:"max_complexity_delta"`
	BlockSuppressions  bool    `json:"block_suppressions"`
	BlockDocsDrift     bool    `json:"block_docs_drift"`
}

// TierProfile is the per-tier default profile (docs/03 §3.1, docs/06 §6.2 rule 5).
type TierProfile struct {
	Tier          Tier
	MaxAutonomy   commonv1.AutonomyLevel
	MinProof      commonv1.ProofLevel
	BaseChecks    []string
	Entropy       EntropyThresholds
	RepairLoops   int32
	SLAMinutes    int32
	Context       string
	UnknownsAbove string
}

// Profiles are code, not configuration (CONVENTIONS hard rule 1).
var Profiles = map[Tier]TierProfile{
	T0: {T0, commonv1.AutonomyLevel_AUTONOMY_LEVEL_L3, commonv1.ProofLevel_PROOF_LEVEL_P1, []string{"lint"},
		EntropyThresholds{5, 3, 15, false, false}, 3, 480, "lean", "medium"},
	T1: {T1, commonv1.AutonomyLevel_AUTONOMY_LEVEL_L2, commonv1.ProofLevel_PROOF_LEVEL_P2, []string{"lint", "typecheck", "unit"},
		EntropyThresholds{3, 2, 10, false, false}, 3, 240, "standard", "medium"},
	T2: {T2, commonv1.AutonomyLevel_AUTONOMY_LEVEL_L2, commonv1.ProofLevel_PROOF_LEVEL_P3, []string{"lint", "typecheck", "unit", "integration"},
		EntropyThresholds{3, 2, 10, true, true}, 4, 120, "standard", "low"},
	T3: {T3, commonv1.AutonomyLevel_AUTONOMY_LEVEL_L2, commonv1.ProofLevel_PROOF_LEVEL_P3, []string{"lint", "typecheck", "unit", "integration", "security_scan"},
		EntropyThresholds{2, 1, 5, true, true}, 2, 60, "deep", "low"},
	T4: {T4, commonv1.AutonomyLevel_AUTONOMY_LEVEL_L1, commonv1.ProofLevel_PROOF_LEVEL_P3, []string{"lint", "typecheck", "unit", "integration", "security_scan", "secrets_scan"},
		EntropyThresholds{1, 0, 5, true, true}, 2, 30, "deep", "low"},
}

// DefaultProtectedPaths: config/CI/test-runner/evaluator files agents must not modify (H8).
var DefaultProtectedPaths = []string{
	".eslintrc*", "eslint.config.*", ".prettierrc*", "prettier.config.*", "biome.json", ".editorconfig",
	"tsconfig*.json", "jest.config.*", "vitest.config.*", "playwright.config.*", "pytest.ini", "setup.cfg", "tox.ini", ".coveragerc",
	"pyproject.toml", ".golangci.yml", ".github/workflows/**", ".gitlab-ci.yml", "Jenkinsfile", ".circleci/**", "CODEOWNERS", ".github/CODEOWNERS",
	"bench/**", "evals/**", ".claude/settings*.json", "AGENTS.md", "CLAUDE.md",
}

// AutonomyForbidden are guardrails per autonomy level (docs/03 §8.1 OM10).
var AutonomyForbidden = map[commonv1.AutonomyLevel][]string{
	commonv1.AutonomyLevel_AUTONOMY_LEVEL_L0: {"fs.write", "shell.exec:git push", "shell.exec:git commit", "scm.push", "scm.pr.create", "deploy.*"},
	commonv1.AutonomyLevel_AUTONOMY_LEVEL_L1: {"shell.exec:git push", "shell.exec:git reset --hard", "shell.exec:git clean -f", "shell.exec:git branch -D", "scm.push", "scm.pr.create", "scm.merge", "deploy.*"},
	commonv1.AutonomyLevel_AUTONOMY_LEVEL_L2: {"shell.exec:git push --force", "shell.exec:git reset --hard", "shell.exec:git clean -f", "scm.merge", "deploy.*"},
	commonv1.AutonomyLevel_AUTONOMY_LEVEL_L3: {"shell.exec:git push --force", "deploy.production"},
	commonv1.AutonomyLevel_AUTONOMY_LEVEL_L4: {"shell.exec:git push --force"},
}

// DocsCheckPrefix: the documentation check of one AC (docs:<AC>), run by the harness itself for docs-role tasks.
const DocsCheckPrefix = "docs:"

var methodCheckPrefix = map[string]string{
	"unit_test": "unit", "integration_test": "integration", "api_test": "api", "e2e": "e2e", "visual": "visual", "a11y": "a11y",
	"static_analysis": "static", "typecheck": "typecheck", "lint": "lint", "security_scan": "security",
}

// TierOf converts the enum to a Tier (unspecified ⇒ error).
func TierOf(t commonv1.RiskTier) (Tier, error) {
	switch t {
	case commonv1.RiskTier_RISK_TIER_T0:
		return T0, nil
	case commonv1.RiskTier_RISK_TIER_T1:
		return T1, nil
	case commonv1.RiskTier_RISK_TIER_T2:
		return T2, nil
	case commonv1.RiskTier_RISK_TIER_T3:
		return T3, nil
	case commonv1.RiskTier_RISK_TIER_T4:
		return T4, nil
	}
	return "", herr.New(herr.BadInput, "risk_tier is required")
}

// RoleName returns the lowercase role name ("developer").
func RoleName(r commonv1.AgentRole) string {
	return strings.ToLower(strings.TrimPrefix(r.String(), "AGENT_ROLE_"))
}

// AutonomyName returns "L0".."L4".
func AutonomyName(a commonv1.AutonomyLevel) string {
	return strings.TrimPrefix(a.String(), "AUTONOMY_LEVEL_")
}

// HashOf computes the contract hash: sha256(canonical protojson of the contract with contract_hash cleared).
func HashOf(c *commonv1.TaskContract) (string, error) {
	cp := proto.Clone(c).(*commonv1.TaskContract)
	cp.ContractHash = ""
	b, err := protojson.MarshalOptions{UseProtoNames: true}.Marshal(cp)
	if err != nil {
		return "", err
	}
	cb, err := canon.Canonicalize(b)
	if err != nil {
		return "", err
	}
	return canon.SHA256Hex(cb), nil
}

// Verify reports whether c carries a hash matching its content.
func Verify(c *commonv1.TaskContract) bool {
	if c == nil || c.ContractHash == "" {
		return false
	}
	h, err := HashOf(c)
	return err == nil && h == c.ContractHash
}

// ProjectPolicy is the optional project-level tightening applied by the compiler.
type ProjectPolicy struct {
	RiskFloor       commonv1.RiskTier
	ProtectedPaths  []string
	ForbiddenAction []string
	ExtraChecks     map[Tier][]string
	Entropy         *EntropyThresholds // tighten-only
}

// Compile validates and completes a contract. It never weakens what the caller requested.
func Compile(in *commonv1.TaskContract, pp *ProjectPolicy) (*commonv1.TaskContract, error) {
	if in == nil {
		return nil, herr.New(herr.BadInput, "contract is required")
	}
	if in.ContractHash != "" && !Verify(in) {
		return nil, herr.New(herr.BadInput, "contract_hash does not match contract content (tampered or stale)")
	}
	c := proto.Clone(in).(*commonv1.TaskContract)
	c.ContractHash = ""
	if pp == nil {
		pp = &ProjectPolicy{}
	}
	if c.TaskId == "" || c.WorkItemId == "" {
		return nil, herr.New(herr.BadInput, "task_id and work_item_id are required")
	}
	if c.Scope == nil || c.Scope.TenantId == "" || c.Scope.ProjectId == "" {
		return nil, herr.New(herr.BadInput, "scope.tenant_id and scope.project_id are required")
	}
	if c.Role == commonv1.AgentRole_AGENT_ROLE_UNSPECIFIED {
		return nil, herr.New(herr.BadInput, "role is required")
	}
	if c.Scope.Role == commonv1.AgentRole_AGENT_ROLE_UNSPECIFIED {
		c.Scope.Role = c.Role
	}
	if strings.TrimSpace(c.Goal) == "" {
		return nil, herr.New(herr.BlockedSpec, "task %s has no goal", c.TaskId).WithHint("return to Product Intelligence for clarification")
	}
	if len(c.Acceptance) == 0 {
		return nil, herr.New(herr.BlockedSpec, "task %s has no acceptance criteria", c.TaskId).WithHint("return to Product Intelligence for clarification")
	}
	seen := map[string]bool{}
	for _, ac := range c.Acceptance {
		if ac.AcId == "" || strings.TrimSpace(ac.Statement) == "" && strings.TrimSpace(ac.Then) == "" {
			return nil, herr.New(herr.BlockedSpec, "acceptance criterion %q is not verifiable (missing id or statement)", ac.AcId)
		}
		if seen[ac.AcId] {
			return nil, herr.New(herr.BlockedSpec, "duplicate acceptance criterion %s", ac.AcId)
		}
		seen[ac.AcId] = true
	}

	// Risk tier: max(requested, project floor).
	if c.RiskTier == commonv1.RiskTier_RISK_TIER_UNSPECIFIED {
		return nil, herr.New(herr.BadInput, "risk_tier is required")
	}
	if pp.RiskFloor > c.RiskTier {
		c.RiskTier = pp.RiskFloor
	}
	tier, err := TierOf(c.RiskTier)
	if err != nil {
		return nil, err
	}
	prof := Profiles[tier]

	// Autonomy: min(requested, tier max); unspecified ⇒ tier max.
	if c.Autonomy == commonv1.AutonomyLevel_AUTONOMY_LEVEL_UNSPECIFIED || c.Autonomy > prof.MaxAutonomy {
		c.Autonomy = prof.MaxAutonomy
	}

	// Proof level per AC: max(requested, tier minimum).
	for _, ac := range c.Acceptance {
		if ac.MinProofLevel < prof.MinProof {
			ac.MinProofLevel = prof.MinProof
		}
	}

	// Required checks: requested ∪ tier base ∪ project extras ∪ AC verification methods — the last three only for tasks
	// that can run checks. A read-only task (e.g. the architect's contract task: fs.read, git.read, web.*) cannot run
	// test.run / lint.run, so a check it must pass would fail it forever; its output is verified by the verifier task
	// and the gates instead.
	checks := map[string]bool{}
	for _, x := range c.RequiredChecks {
		checks[x] = true
	}
	if c.Role == commonv1.AgentRole_AGENT_ROLE_DOCS {
		// a docs task writes documents, not code: its ACs are proven by the harness's documentation checks
		// (docs:<AC>, loop/docs_checks.go), never by lint / typecheck / unit tests it has no code for
		for _, ac := range c.Acceptance {
			checks[DocsCheckPrefix+ac.AcId] = true
		}
		c.RequiredChecks = sortedKeys(checks)
		goto checksDone
	}
	if !CanRunChecks(c.AllowedCapabilities) {
		c.RequiredChecks = sortedKeys(checks)
		goto checksDone
	}
	for _, x := range prof.BaseChecks {
		checks[x] = true
	}
	for _, x := range pp.ExtraChecks[tier] {
		checks[x] = true
	}
	for _, ac := range c.Acceptance {
		for _, m := range ac.VerificationMethods {
			p, ok := methodCheckPrefix[m]
			if !ok {
				continue // manual_review / telemetry are gate concerns, not runnable checks
			}
			if p == "lint" || p == "typecheck" {
				checks[p] = true
			} else {
				checks[p+":"+ac.AcId] = true
			}
		}
	}
	c.RequiredChecks = sortedKeys(checks)
checksDone:

	// Entropy thresholds: tighten-only (requested ∧ tier ∧ project).
	e := prof.Entropy
	if req, err := thresholdsFromStruct(c.EntropyThresholds); err != nil {
		return nil, err
	} else if req != nil {
		e = tighten(e, *req)
	}
	if pp.Entropy != nil {
		e = tighten(e, *pp.Entropy)
	}
	st, err := ThresholdsToStruct(e)
	if err != nil {
		return nil, err
	}
	c.EntropyThresholds = st

	// Paths & forbidden actions (union; never removed).
	c.ProtectedPaths = union(c.ProtectedPaths, DefaultProtectedPaths, pp.ProtectedPaths)
	c.ForbiddenActions = union(c.ForbiddenActions, AutonomyForbidden[c.Autonomy], pp.ForbiddenAction)
	c.OwnershipPaths = union(c.OwnershipPaths)
	c.AllowedCapabilities = union(c.AllowedCapabilities)
	c.NonGoals = append([]string(nil), c.NonGoals...)

	// Budget: repair loops ≤ tier; other dimensions must be set (0 = unlimited is not allowed for tokens/usd).
	if c.Budget == nil {
		c.Budget = &commonv1.Budget{}
	}
	if c.Budget.RepairLoops <= 0 || c.Budget.RepairLoops > prof.RepairLoops {
		c.Budget.RepairLoops = prof.RepairLoops
	}
	if c.Budget.Tokens < 0 || c.Budget.Usd < 0 || c.Budget.WallClockSec < 0 || c.Budget.ToolCalls < 0 {
		return nil, herr.New(herr.BadInput, "budget dimensions must be non-negative")
	}
	if c.Budget.Tokens == 0 && c.Budget.Usd == 0 {
		return nil, herr.New(herr.BadInput, "budget must bound tokens or usd")
	}

	if c.ContextProfile == "" {
		c.ContextProfile = prof.Context
	}
	switch c.ContextProfile {
	case "lean", "standard", "deep":
	default:
		return nil, herr.New(herr.BadInput, "context_profile must be lean|standard|deep")
	}
	if c.MemoryProfile == "" {
		c.MemoryProfile = fmt.Sprintf("%s.default@1", RoleName(c.Role))
	}
	switch c.NoOpenUnknownsAbove {
	case "":
		c.NoOpenUnknownsAbove = prof.UnknownsAbove
	case "low", "medium":
		if c.NoOpenUnknownsAbove == "medium" && prof.UnknownsAbove == "low" {
			c.NoOpenUnknownsAbove = "low"
		}
	default:
		return nil, herr.New(herr.BadInput, "no_open_unknowns_above must be low|medium")
	}
	if c.EscalationSlaMinutes <= 0 || c.EscalationSlaMinutes > prof.SLAMinutes {
		c.EscalationSlaMinutes = prof.SLAMinutes
	}

	h, err := HashOf(c)
	if err != nil {
		return nil, err
	}
	c.ContractHash = h
	return c, nil
}

// Thresholds extracts the entropy thresholds of a compiled contract.
func Thresholds(c *commonv1.TaskContract) EntropyThresholds {
	t, err := thresholdsFromStruct(c.GetEntropyThresholds())
	if err != nil || t == nil {
		if tier, e := TierOf(c.GetRiskTier()); e == nil {
			return Profiles[tier].Entropy
		}
		return Profiles[T4].Entropy
	}
	return *t
}

// ThresholdsToStruct encodes thresholds as a protobuf Struct (snake_case keys).
func ThresholdsToStruct(e EntropyThresholds) (*structpb.Struct, error) {
	return structpb.NewStruct(map[string]any{
		"max_duplication_pct": e.MaxDuplicationPct, "max_new_dependencies": float64(e.MaxNewDependencies),
		"max_complexity_delta": float64(e.MaxComplexityDelta), "block_suppressions": e.BlockSuppressions, "block_docs_drift": e.BlockDocsDrift,
	})
}

func thresholdsFromStruct(s *structpb.Struct) (*EntropyThresholds, error) {
	if s == nil || len(s.Fields) == 0 {
		return nil, nil
	}
	inf := 1e18
	out := EntropyThresholds{MaxDuplicationPct: inf, MaxNewDependencies: 1 << 30, MaxComplexityDelta: 1 << 30}
	for k, v := range s.Fields {
		switch k {
		case "max_duplication_pct":
			out.MaxDuplicationPct = v.GetNumberValue()
		case "max_new_dependencies":
			out.MaxNewDependencies = int32(v.GetNumberValue())
		case "max_complexity_delta":
			out.MaxComplexityDelta = int32(v.GetNumberValue())
		case "block_suppressions":
			out.BlockSuppressions = v.GetBoolValue()
		case "block_docs_drift":
			out.BlockDocsDrift = v.GetBoolValue()
		default:
			return nil, herr.New(herr.BadInput, "unknown entropy threshold %q", k)
		}
	}
	return &out, nil
}

func tighten(base, o EntropyThresholds) EntropyThresholds {
	return EntropyThresholds{
		MaxDuplicationPct:  minF(base.MaxDuplicationPct, o.MaxDuplicationPct),
		MaxNewDependencies: minI(base.MaxNewDependencies, o.MaxNewDependencies),
		MaxComplexityDelta: minI(base.MaxComplexityDelta, o.MaxComplexityDelta),
		BlockSuppressions:  base.BlockSuppressions || o.BlockSuppressions,
		BlockDocsDrift:     base.BlockDocsDrift || o.BlockDocsDrift,
	}
}

func minF(a, b float64) float64 {
	if b < a {
		return b
	}
	return a
}
func minI(a, b int32) int32 {
	if b < a {
		return b
	}
	return a
}

func union(lists ...[]string) []string {
	m := map[string]bool{}
	for _, l := range lists {
		for _, x := range l {
			if x = strings.TrimSpace(x); x != "" {
				m[x] = true
			}
		}
	}
	return sortedKeys(m)
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// CanRunChecks reports whether a task with these capabilities can execute required checks (test.run / lint.run /
// a shell, or a matching wildcard).
func CanRunChecks(allowed []string) bool {
	if len(allowed) == 0 {
		return true // capabilities not declared: keep the full check set (previous behaviour)
	}
	for _, c := range allowed {
		switch {
		case c == "*", c == "shell.exec", c == "check.run", strings.HasPrefix(c, "test."), strings.HasPrefix(c, "lint."):
			return true
		}
	}
	return false
}
