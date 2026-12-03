package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/perf"
)

// ChecksManifest is where an agent with native tools declares how to run each required check (workspace-relative):
//
//	{"lint": "npx eslint .", "typecheck": "npx tsc --noEmit", "unit_tests": "npm test", "unit:AC-1": "npm test -- -t AC-1"}
//
// A native CLI runs its own shell, so the harness cannot see check results; it therefore runs every declared check
// ITSELF at each completion claim (a harness-executed test.run / check.run call: policy + shell analyzer, evidence
// recorded). Results the agent reports in prose are never accepted.
//
// Manifests: ChecksManifest plus every ChecksManifestDir/*.json, merged in that order (the task's own
// ChecksManifestDir/<task id>.json last, so it wins). One file per task never conflicts when parallel slices are
// merged; the seal publishes .msn/checks with the task result, so dependants and the verifier find them.
const (
	ChecksManifest    = ".msn/checks.json"
	ChecksManifestDir = ".msn/checks"
)

// FileReader is implemented by workspaces that can read a file of the worktree (sandbox.Workspace).
type FileReader interface {
	ReadFile(ctx context.Context, path string) ([]byte, error)
}

var trivialCmd = regexp.MustCompile(`^\s*(true|:|exit\s+0|echo\b.*|printf\b.*|/bin/true|sh\s+-c\s+['"]?(true|exit 0)['"]?)\s*;?\s*$`)

// ParseChecksManifest accepts {"<id>": "<cmd>"} or {"checks": {"<id>": "<cmd>"}} (shell commands only).
func ParseChecksManifest(raw []byte) (map[string]string, error) {
	m, err := parseManifest(raw)
	return m.Commands, err
}

// parsedManifest is one manifest file: shell commands, perf checks ({"kind":"perf","script":…}, internal/perf) and
// invalid perf entries (id → error).
type parsedManifest struct {
	Commands map[string]string
	Perf     map[string]perf.Spec
	Invalid  map[string]string
}

func parseManifest(raw []byte) (parsedManifest, error) {
	out := parsedManifest{Commands: map[string]string{}, Perf: map[string]perf.Spec{}, Invalid: map[string]string{}}
	var top map[string]any
	if err := json.Unmarshal(raw, &top); err != nil {
		return out, err
	}
	if inner, ok := top["checks"].(map[string]any); ok {
		top = inner
	}
	for k, v := range top {
		if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
			out.Commands[k] = strings.TrimSpace(s)
			continue
		}
		if sp, ok, err := perf.ParseSpec(k, v); ok {
			if err != nil {
				out.Invalid[k] = err.Error()
			} else {
				out.Perf[k] = sp
			}
		}
	}
	return out, nil
}

var unsafeFileChar = regexp.MustCompile(`[^A-Za-z0-9._-]`)

// TaskChecksManifest is the task's own manifest file: .msn/checks/<task id>.json.
func TaskChecksManifest(taskID string) string {
	id := unsafeFileChar.ReplaceAllString(taskID, "_")
	if id == "" {
		id = "task"
	}
	return ChecksManifestDir + "/" + id + ".json"
}

// readOnlyRole: a role without fs.write (verifier, reviewer, security …). It cannot write a manifest; it runs the
// manifests its upstream tasks published.
func readOnlyRole(ct *commonv1.TaskContract) bool {
	return len(ct.AllowedCapabilities) > 0 && !capAllowed(ct.AllowedCapabilities, "fs.write")
}

// loadedManifests is the merged declared-checks manifest of the workspace.
type loadedManifests struct {
	Commands map[string]string    // check id → command
	Perf     map[string]perf.Spec // check id → perf check (k6 in the sandbox)
	PerfErr  map[string]string    // check id → invalid perf entry
	Source   map[string]string    // check id → manifest file
	Files    []string
	Invalid  []string // "<file>: <error>"
}

func (c *Controller) loadManifests(ctx context.Context, s *Session, fr FileReader) loadedManifests {
	out := loadedManifests{Commands: map[string]string{}, Perf: map[string]perf.Spec{}, PerfErr: map[string]string{}, Source: map[string]string{}}
	own := TaskChecksManifest(s.Contract.TaskId)
	files := []string{ChecksManifest}
	if dl, ok := c.D.Workspace.(DirLister); ok {
		if l, err := dl.ListFiles(ctx, ChecksManifestDir, ".json"); err == nil {
			sort.Strings(l)
			for _, f := range l {
				if f != own {
					files = append(files, f)
				}
			}
		}
	}
	files = append(files, own)
	for _, f := range files {
		raw, err := fr.ReadFile(ctx, f)
		if err != nil {
			continue // absent
		}
		m, err := parseManifest(raw)
		if err != nil {
			out.Invalid = append(out.Invalid, f+": "+err.Error())
			continue
		}
		out.Files = append(out.Files, f)
		// a later manifest's entry replaces an earlier one of the same id, whatever its kind
		for k, v := range m.Commands {
			out.Commands[k], out.Source[k] = v, f
			delete(out.Perf, k)
			delete(out.PerfErr, k)
		}
		for k, v := range m.Perf {
			out.Perf[k], out.Source[k] = v, f
			delete(out.Commands, k)
			delete(out.PerfErr, k)
		}
		for k, v := range m.Invalid {
			out.PerfErr[k], out.Source[k] = v, f
			delete(out.Commands, k)
			delete(out.Perf, k)
		}
	}
	return out
}

// declaredChecks is the outcome of running the declared required checks at a claim.
type declaredChecks struct {
	Blockers  []Blocker
	Ran       map[string]bool // executed (passed or failed): the guard's bare blockers for these are superseded
	Explained map[string]bool // not run, with a declared-check blocker explaining why
	Waived    map[string]bool // read-only role: not declared by any manifest ⇒ warning, not a blocker
	Warnings  []string
}

// runDeclaredChecks runs the required checks declared in the checks manifests (native adapters only) and returns
// blockers that explain why a check could not run or failed (with its output).
func (c *Controller) runDeclaredChecks(ctx context.Context, s *Session) declaredChecks {
	dc := declaredChecks{Ran: map[string]bool{}, Explained: map[string]bool{}, Waived: map[string]bool{}}
	if !c.nativeTools() || len(s.Contract.RequiredChecks) == 0 {
		return dc
	}
	capability := ""
	for _, cand := range []string{"test.run", "check.run"} {
		if capAllowed(s.Contract.AllowedCapabilities, cand) {
			capability = cand
			break
		}
	}
	if capability == "" {
		return dc
	}
	fr, ok := c.D.Workspace.(FileReader)
	if !ok {
		return dc
	}
	ro := readOnlyRole(s.Contract)
	own := TaskChecksManifest(s.Contract.TaskId)
	required := append([]string(nil), s.Contract.RequiredChecks...)
	sort.Strings(required)
	hint := "declare a shell command for every required check in " + own + ` with your Write tool (e.g. {"lint": "npx eslint .", "unit_tests": "npm test"}); the harness runs them itself when you claim completion`
	ms := c.loadManifests(ctx, s, fr)
	for _, inv := range ms.Invalid {
		if ro {
			dc.Warnings = append(dc.Warnings, "invalid checks manifest "+inv)
		} else {
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "checks manifest is not valid JSON (" + inv + "): " + hint})
		}
	}
	if len(ms.Files) == 0 && len(ms.Invalid) == 0 && !ro {
		for _, id := range required {
			dc.Explained[id] = true
		}
		dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "no checks manifest (" + own + "): " + hint})
		return dc
	}
	ran, allPassed := 0, true
	s.inDeclaredChecks = true
	defer func() { s.inDeclaredChecks = false }()
	for _, id := range required {
		if msg, bad := ms.PerfErr[id]; bad {
			dc.Explained[id] = true
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "required check " + id + " has an invalid perf entry in " + ms.Source[id] + ": " + msg, Location: id})
			continue
		}
		if sp, ok := ms.Perf[id]; ok {
			switch passed := c.runPerfCheck(ctx, s, id, sp, ms.Source[id], &dc); {
			case passed == nil:
			case *passed:
				ran++
				dc.Ran[id] = true
			default:
				ran++
				allPassed = false
				dc.Ran[id] = true
			}
			continue
		}
		cmd := ms.Commands[id]
		switch {
		case cmd == "" && ro:
			dc.Waived[id] = true
			dc.Warnings = append(dc.Warnings, "required check "+id+" is not declared by any checks manifest of the workspace (not run)")
			continue
		case cmd == "":
			dc.Explained[id] = true
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "required check " + id + " has no command in " + own + ": " + hint, Location: id})
			continue
		case trivialCmd.MatchString(cmd):
			dc.Explained[id] = true
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "required check " + id + " declares a command that proves nothing (" + cmd + ")", Location: id})
			continue
		}
		delete(s.St.Checks, id) // re-run on every claim: the code may have changed since the last result
		e := adapters.Event{Type: adapters.EvToolCallRequest, CallID: c.D.IDs("chk"), Capability: capability, Args: map[string]any{"command": cmd, "check_id": id}}
		// stable approval key: an Inbox approval of this exact command outlives the claim that asked for it
		key := "check:" + id + ":" + canon.MustHash(cmd)
		res, pause, err := c.handleToolCallKey(ctx, s, e, key)
		switch {
		case err != nil:
			dc.Explained[id] = true
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "required check " + id + " could not run: " + err.Error(), Location: id})
		case pause != "":
			dc.Explained[id] = true
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "required check " + id + " (" + cmd + ") needs an approval (inbox " + pause + "); it runs once approved — or declare a simpler command", Location: id})
		case res.Status == "denied":
			dc.Explained[id] = true
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "required check " + id + " (" + cmd + ") was refused: " + res.Message + " — declare a command the policy allows", Location: id})
		case res.Status != "ok":
			ran++
			allPassed = false
			dc.Ran[id] = true
			dc.Blockers = append(dc.Blockers, Blocker{Kind: "check_failed", Detail: "required check " + id + " failed (`" + cmd + "`, declared in " + ms.Source[id] + "): " + checkOutputTail(res), Location: id})
		default:
			ran++
			dc.Ran[id] = true
		}
	}
	if ran > 0 {
		c.observeCheck(s, allPassed) // one observation per claim, not per check
	}
	return dc
}

// runPerfCheck runs a declared perf check (k6) in the task's sandbox, records its `perf` evidence and returns the
// verdict (nil = not run: blocker added; false = failed: blocker added).
func (c *Controller) runPerfCheck(ctx context.Context, s *Session, id string, sp perf.Spec, source string, dc *declaredChecks) *bool {
	if c.D.PerfExec == nil || s.Attestation == nil || s.Attestation.SandboxID == "" {
		dc.Explained[id] = true
		dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "required perf check " + id + " cannot run: no sandbox executor for perf checks", Location: id})
		return nil
	}
	delete(s.St.Checks, id)
	res := perf.Run(ctx, c.D.PerfExec, s.Attestation.SandboxID, sp, 0)
	ev := res.Evidence(s.Contract.TaskId, c.D.Now())
	data, _ := ev["data"].(map[string]any)
	if eid := c.recordEvidence(ctx, s, perf.Kind, data); eid != "" {
		s.St.EvidenceRefs = appendUnique(s.St.EvidenceRefs, eid)
	}
	switch {
	case res.Passed == nil:
		dc.Explained[id] = true
		dc.Blockers = append(dc.Blockers, Blocker{Kind: "not_run", Detail: "required perf check " + id + " (" + sp.Script + ", declared in " + source + ") did not run: " + firstNonEmpty(res.Message, res.Status), Location: id})
	case !*res.Passed:
		dc.Blockers = append(dc.Blockers, Blocker{Kind: "check_failed", Detail: "required perf check " + id + " (" + sp.Script + ", declared in " + source + ") failed: " +
			firstNonEmpty(strings.Join(res.Violations, "; "), firstNonEmpty(res.Message, "thresholds not met")), Location: id})
	}
	return res.Passed
}

// checkOutputTail is the end of a check's output (exit code, stderr, stdout) for the repair feedback.
func checkOutputTail(res adapters.ToolResult) string {
	var parts []string
	out, _ := res.Output.(map[string]any)
	if items, ok := out["items"].([]map[string]any); ok {
		for _, it := range items {
			if v, ok := it["exit_code"]; ok {
				parts = append(parts, fmt.Sprintf("exit code %v", v))
			}
			if v, _ := it["timed_out"].(bool); v {
				parts = append(parts, "timed out")
			}
			for _, k := range []string{"stderr", "stdout"} {
				if t, _ := it[k].(string); strings.TrimSpace(t) != "" {
					parts = append(parts, k+":\n"+tail(strings.TrimSpace(t), 1500))
				}
			}
		}
	}
	if len(parts) == 0 {
		return firstNonEmpty(res.Message, "no output")
	}
	return strings.Join(parts, "\n")
}

func tail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}

// checksBrief tells a native agent how its required checks are run.
func checksBrief(ct *commonv1.TaskContract) string {
	if len(ct.RequiredChecks) == 0 {
		return "Required checks: none.\n"
	}
	ids := append([]string(nil), ct.RequiredChecks...)
	sort.Strings(ids)
	if docsOnlyChecks(ids) {
		return docsBrief(ids)
	}
	if readOnlyRole(ct) {
		return "Required checks (exact ids): " + strings.Join(ids, ", ") + ". When you claim completion the harness itself runs the commands declared for them in " +
			ChecksManifest + " and " + ChecksManifestDir + "/*.json (written by the tasks that built this code); you do not write a manifest. " +
			"A required check no manifest declares is reported as a warning.\n"
	}
	ex := map[string]string{}
	for _, id := range ids {
		ex[id] = "<shell command>"
	}
	b, _ := json.Marshal(ex)
	return "Required checks (exact ids): " + strings.Join(ids, ", ") + ".\n" +
		"Declare how to run each of them: create " + TaskChecksManifest(ct.TaskId) + " with your Write tool (this path is always writable, also outside your ownership paths) containing\n" +
		string(b) + "\n" +
		"— one entry per id above; each command runs with sh from the repository root and must exit 0 on success (no echo / true placeholders). " +
		"Run the checks yourself while you work; when you claim completion the harness runs every declared command itself, and only its own results count.\n"
}

// docsOnlyChecks: every required check is a documentation check (docs task).
func docsOnlyChecks(ids []string) bool {
	for _, id := range ids {
		if !strings.HasPrefix(id, contract.DocsCheckPrefix) {
			return false
		}
	}
	return len(ids) > 0
}

// manifestRule is the repair-feedback rule for native agents.
func manifestRule(ct *commonv1.TaskContract) string {
	if docsOnlyChecks(ct.RequiredChecks) {
		return "Documentation checks run at completion: every acceptance criterion must be named by a substantive Markdown document you changed."
	}
	if readOnlyRole(ct) {
		return "The harness runs the required checks declared in " + ChecksManifest + " / " + ChecksManifestDir + "/*.json at completion."
	}
	ids := append([]string(nil), ct.RequiredChecks...)
	sort.Strings(ids)
	return "Declare every required check (" + strings.Join(ids, ", ") + ") in " + TaskChecksManifest(ct.TaskId) +
		` with the Write tool, as {"<check id>": "<shell command>"}; the harness runs those commands itself at completion.`
}
