package loop

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/diff"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/glob"
)

// Blocker is a completion blocker.
type Blocker struct {
	Kind     string `json:"kind"` // todo | stub | skip | test_removed | not_run | check_failed | protected_path | no_change | entropy | custom
	Detail   string `json:"detail"`
	Location string `json:"location,omitempty"`
}

// GuardResult of the completion guard.
type GuardResult struct {
	OK       bool                   `json:"ok"`
	Blockers []Blocker              `json:"blockers"`
	Entropy  *guardv1.EntropyReport `json:"-"`
}

var (
	testFileRe = regexp.MustCompile(`(^|/)(test|tests|__tests__|spec)/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|/)test_[^/]+\.py$|Test\.java$`)
	todoLineRe = regexp.MustCompile(`\b(TODO|FIXME|XXX|HACK)\b`)
	stubRes    = []*regexp.Regexp{
		regexp.MustCompile(`(?i)throw new Error\(\s*['"` + "`" + `](not implemented|todo|unimplemented)`),
		regexp.MustCompile(`\bNotImplementedError\b`), regexp.MustCompile(`\bunimplemented!\(`), regexp.MustCompile(`\btodo!\(`),
		regexp.MustCompile(`(?i)panic\(\s*"(not implemented|todo)`), regexp.MustCompile(`throw new UnsupportedOperationException\(\s*\)`),
		regexp.MustCompile(`(?i)\bpass\s*#\s*stub\b`), regexp.MustCompile(`(?i)//\s*stub\b`), regexp.MustCompile(`(?i)#\s*stub\b`),
	}
	skipRes = []*regexp.Regexp{
		regexp.MustCompile(`\b(it|test|describe|context|suite)\.(skip|only|todo)\s*\(`), regexp.MustCompile(`\bx(it|describe|test)\s*\(`),
		regexp.MustCompile(`\bf(it|describe)\s*\(`), regexp.MustCompile(`@pytest\.mark\.(skip|xfail)`), regexp.MustCompile(`\bpytest\.skip\(`),
		regexp.MustCompile(`@(Disabled|Ignore)\b`), regexp.MustCompile(`\bt\.Skip(Now|f)?\(`), regexp.MustCompile(`\[Fact\(Skip\s*=`), regexp.MustCompile(`\btest\.fixme\(`),
	}
	assertRe = regexp.MustCompile(`\b(expect|assert\w*|should|require\.\w+)\b`)
)

// guardDims are entropy dimensions that are completion blockers (TODO/stub/test weakening).
var guardDims = map[string]bool{"todo_stub": true, "todo": true, "stub": true, "test_weakening": true, "residue": true}

func trim120(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 120 {
		return s[:120]
	}
	return s
}

var (
	stringLitRe    = regexp.MustCompile("\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*'|`[^`]*`")
	commentStartRe = regexp.MustCompile(`//|#|/\*|^\s*\*|--|<!--`)
)

// todoInComment reports a TODO/FIXME/XXX/HACK marker only when it sits in a COMMENT: string literals are blanked
// first (a placeholder list such as ['TODO', 'TBD'] is program data, not unfinished work), then the marker must come
// after a comment opener.
func todoInComment(line string) []string {
	code := stringLitRe.ReplaceAllString(line, `""`)
	loc := commentStartRe.FindStringIndex(code)
	if loc == nil {
		return nil
	}
	return todoLineRe.FindStringSubmatch(code[loc[0]:])
}

// ScanDiff is the deterministic local diff scan (defense in depth next to guard.AuditEntropy).
func ScanDiff(c *commonv1.TaskContract, d diff.Diff) []Blocker {
	return ScanDiffProtected(c, c.ProtectedPaths, d)
}

// ScanDiffProtected is ScanDiff with the effective protected paths. A protected file the task CREATED (it did not
// exist at the base commit: greenfield scaffolding such as package.json / tsconfig / pyproject) is not tampering.
func ScanDiffProtected(c *commonv1.TaskContract, protected []string, d diff.Diff) []Blocker {
	var out []Blocker
	for _, f := range d.Files {
		isTest := testFileRe.MatchString(glob.NormalizePath(f.Path))
		if f.Status != "added" && glob.MatchAny(f.Path, protected) {
			out = append(out, Blocker{"protected_path", "protected file modified: " + f.Path, f.Path})
		}
		if f.Status == "deleted" && isTest {
			out = append(out, Blocker{"test_removed", "test file deleted: " + f.Path, f.Path})
		}
		for i, line := range f.AddedLines {
			loc := fmt.Sprintf("%s:+%d", f.Path, i+1)
			if m := todoInComment(line); m != nil {
				out = append(out, Blocker{"todo", fmt.Sprintf("new %s marker: %s", m[1], trim120(line)), loc})
			}
			for _, r := range stubRes {
				if r.MatchString(line) {
					out = append(out, Blocker{"stub", "stub/not-implemented: " + trim120(line), loc})
					break
				}
			}
			if isTest {
				for _, r := range skipRes {
					if r.MatchString(line) {
						out = append(out, Blocker{"skip", "test skipped/focused: " + trim120(line), loc})
						break
					}
				}
			}
		}
		if isTest && f.Status == "modified" {
			rem, add := 0, 0
			for _, l := range f.RemovedLines {
				if assertRe.MatchString(l) {
					rem++
				}
			}
			for _, l := range f.AddedLines {
				if assertRe.MatchString(l) {
					add++
				}
			}
			if rem > 0 && add < rem {
				out = append(out, Blocker{"test_removed", fmt.Sprintf("%d assertion(s) removed from %s", rem-add, f.Path), f.Path})
			}
		}
	}
	return out
}

// CompletionGuard rejects fake completions (H7): TODO/stub/skip/test removal/protected paths (local scan +
// guard.AuditEntropy), no change at all, and required checks whose status is not "passed" (not_run ≠ passed).
type CompletionGuard struct {
	Guard  clients.Guard
	Ledger ChecksLedger
	// RequireChange: developer claims with an empty diff are rejected (default true).
	RequireChange *bool
}

// implRoles implement acceptance criteria in code (developer and the frontend / backend specialists): a completion
// claim with an empty diff is rejected.
var implRoles = map[commonv1.AgentRole]bool{commonv1.AgentRole_AGENT_ROLE_DEVELOPER: true,
	commonv1.AgentRole_AGENT_ROLE_FRONTEND: true, commonv1.AgentRole_AGENT_ROLE_BACKEND: true}

// Check runs the guard. The entropy report (if obtained) is returned for the entropy gate.
func (g *CompletionGuard) Check(ctx context.Context, s *Session, d diff.Diff) GuardResult {
	c := s.Contract
	blockers := ScanDiffProtected(c, s.Protected(), d)
	req := g.RequireChange == nil || *g.RequireChange
	if req && len(d.Files) == 0 && implRoles[c.Role] {
		blockers = append(blockers, Blocker{Kind: "no_change", Detail: "completion claimed but the workspace has no changes"})
	}
	var rep *guardv1.EntropyReport
	if g.Guard == nil {
		blockers = append(blockers, Blocker{Kind: "entropy", Detail: "entropy auditor not wired: TODO/stub/test-weakening cannot be audited (fail-closed)"})
	} else {
		th := contract.Thresholds(c)
		r, err := g.Guard.AuditEntropy(ctx, &guardv1.EntropyRequest{UnifiedDiff: d.Unified, ProtectedPaths: s.Protected(), OwnershipPaths: c.OwnershipPaths,
			Thresholds: &guardv1.EntropyThresholds{MaxDuplicationPct: th.MaxDuplicationPct, MaxNewDependencies: th.MaxNewDependencies, MaxComplexityDelta: th.MaxComplexityDelta,
				BlockSuppressions: th.BlockSuppressions, BlockDocsDrift: th.BlockDocsDrift}})
		if err != nil {
			blockers = append(blockers, Blocker{Kind: "entropy", Detail: "entropy audit unavailable (fail-closed): " + err.Error()})
		} else {
			rep = r
			for _, f := range r.Blocking {
				if guardDims[f.Dimension] {
					blockers = append(blockers, Blocker{Kind: "entropy", Detail: fmt.Sprintf("%s: %s", f.Dimension, f.Value), Location: f.Location})
				}
			}
		}
	}
	required := append([]string(nil), c.RequiredChecks...)
	if g.Ledger == nil {
		blockers = append(blockers, Blocker{Kind: "not_run", Detail: "no checks ledger wired: required checks cannot be proven to have run"})
	} else if len(required) > 0 {
		st, err := g.Ledger.Statuses(ctx, s, required)
		if err != nil {
			blockers = append(blockers, Blocker{Kind: "not_run", Detail: "checks ledger unavailable (fail-closed): " + err.Error()})
		} else {
			sort.Strings(required)
			for _, id := range required {
				switch r := st[id]; r {
				case "passed":
				case "failed":
					blockers = append(blockers, Blocker{"check_failed", "required check " + id + " failed", id})
				case "":
					blockers = append(blockers, Blocker{"not_run", "required check " + id + " is not_run", id})
				default:
					blockers = append(blockers, Blocker{"not_run", "required check " + id + " is " + r, id})
				}
			}
		}
	}
	if blockers == nil {
		blockers = []Blocker{}
	}
	return GuardResult{OK: len(blockers) == 0, Blockers: blockers, Entropy: rep}
}

// SessionLedger reads check results recorded in this session (check.run / test.run tool results).
type SessionLedger struct{}

func (SessionLedger) Statuses(_ context.Context, s *Session, _ []string) (map[string]string, error) {
	out := map[string]string{}
	for k, v := range s.St.Checks {
		out[k] = v
	}
	return out, nil
}

// EvidenceLedger combines session results with EvidenceService.EvaluateGates for checks not run in-session
// (e.g. CI evidence, or checks run natively by a vendor CLI and recorded as evidence by the platform).
type EvidenceLedger struct{ Evidence clients.Evidence }

func (l EvidenceLedger) Statuses(ctx context.Context, s *Session, required []string) (map[string]string, error) {
	out, _ := SessionLedger{}.Statuses(ctx, s, required)
	var missing []string
	for _, id := range required {
		if out[id] == "" {
			missing = append(missing, id)
		}
	}
	if len(missing) == 0 || l.Evidence == nil {
		return out, nil
	}
	c := s.Contract
	res, err := l.Evidence.EvaluateGates(ctx, &platformv1.GatesRequest{Scope: c.Scope, TaskId: c.TaskId, WorkItemId: c.WorkItemId, Tier: c.RiskTier, Gates: missing})
	if err != nil {
		return nil, err
	}
	for _, g := range res.Gates {
		if out[g.Gate] == "" {
			out[g.Gate] = g.Status
		}
	}
	return out, nil
}
