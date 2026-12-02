package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/adapters"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
)

// Completion-claim validation (before the completion guard):
//   - output schema: the claim payload (the JSON inside <msn:completion>) must satisfy the role's `output_schema`
//     (agents/roles/<role>.json, e.g. developer → completion-claim@1, verifier → check-result@1) when the harness
//     knows the role → schema mapping (Config.RoleOutputSchemas, loaded from MSN_HARNESS_AGENT_ROLES_DIR) and the
//     schema is in OutputSchemas (ported from services/intelligence/ai msn_ai/agents/outputs.py);
//   - citations: every evidence id the claim cites (evidence_refs, evidence[].evidence_id, *.evidence_ids) must be
//     evidence actually recorded for this task (journal `evidence.recorded` + the session's evidence refs). Unknown ids
//     reject the claim; the feedback lists them.
// Both produce completion-guard blockers, so a rejected claim follows the normal rejection path.

// Output field kinds.
const (
	OKString     = "string"
	OKStrings    = "strings"     // []string
	OKInt        = "int"         // integral number
	OKBool       = "bool"        // boolean
	OKEnum       = "enum"        // string in Enum
	OKStatusMap  = "status_map"  // map[string]enum (Enum)
	OKStringsMap = "strings_map" // map[string][]string
	OKObject     = "object"      // object with Fields
	OKObjects    = "objects"     // []object with Fields
)

// OutField is one field of an output schema (Pydantic field without default ⇒ Required).
type OutField struct {
	Name     string     `json:"name"`
	Kind     string     `json:"kind"`
	Required bool       `json:"required,omitempty"`
	MinItems int        `json:"min_items,omitempty"`
	Enum     []string   `json:"enum,omitempty"`
	Fields   []OutField `json:"fields,omitempty"`
}

// OutputSchema is a role output schema (extra fields are ignored, like Pydantic's default).
type OutputSchema struct {
	ID     string     `json:"id"`
	Fields []OutField `json:"fields"`
}

var (
	checkStatus = []string{"passed", "failed", "not_run"}
	severity    = []string{"info", "low", "medium", "high", "critical"}
)

func req(name, kind string) OutField { return OutField{Name: name, Kind: kind, Required: true} }
func opt(name, kind string) OutField { return OutField{Name: name, Kind: kind} }

// OutputSchemas: the role output schemas the harness can validate. spec-body@1 and work-plan@1 (planning outputs
// produced by the Intelligence plane, not by harness sessions) are not ported: claims of such roles skip the schema
// check (citations are still checked).
var OutputSchemas = map[string]*OutputSchema{
	"completion-claim@1": {ID: "completion-claim@1", Fields: []OutField{
		req("task_id", OKString), req("summary", OKString), req("acceptance_refs", OKStrings),
		{Name: "evidence", Kind: OKObjects, Required: true, MinItems: 1, Fields: []OutField{req("evidence_id", OKString), opt("kind", OKString)}},
		{Name: "checks", Kind: OKStatusMap, Required: true, Enum: checkStatus},
		opt("files_changed", OKStrings), opt("open_unknowns", OKStrings),
	}},
	"check-result@1": {ID: "check-result@1", Fields: []OutField{
		{Name: "verdicts", Kind: OKObjects, Required: true, MinItems: 1, Fields: []OutField{
			req("ac_id", OKString), {Name: "status", Kind: OKEnum, Required: true, Enum: checkStatus}, req("proof_level", OKString), opt("evidence_ids", OKStrings)}},
		{Name: "checks", Kind: OKStatusMap, Required: true, Enum: checkStatus},
		{Name: "unknowns", Kind: OKObjects, Fields: []OutField{req("text", OKString), {Name: "severity", Kind: OKEnum, Required: true, Enum: severity}}},
	}},
	"review-verdict@1": {ID: "review-verdict@1", Fields: []OutField{
		{Name: "verdict", Kind: OKEnum, Required: true, Enum: []string{"approve", "request_changes", "blocked"}},
		{Name: "comments", Kind: OKObjects, Fields: []OutField{req("file", OKString), req("line", OKInt), req("problem", OKString), req("suggestion", OKString), opt("blocking", OKBool)}},
		opt("checks_cited", OKStrings),
	}},
	"security-report@1": {ID: "security-report@1", Fields: []OutField{
		opt("threat_model", OKStrings),
		{Name: "scanners", Kind: OKStatusMap, Required: true, Enum: checkStatus},
		{Name: "findings", Kind: OKObjects, Fields: []OutField{req("file", OKString), req("line", OKInt), req("attack_path", OKString),
			{Name: "severity", Kind: OKEnum, Required: true, Enum: severity}, req("remediation", OKString), opt("evidence_ids", OKStrings)}},
	}},
	"design-note@1": {ID: "design-note@1", Fields: []OutField{
		req("interface_contract", OKString), req("modules", OKStrings),
		{Name: "decisions", Kind: OKObjects, Fields: []OutField{req("title", OKString), {Name: "alternatives", Kind: OKStrings, Required: true, MinItems: 2},
			req("tradeoff", OKString), {Name: "reversal_cost", Kind: OKEnum, Required: true, Enum: []string{"low", "medium", "high"}}}},
		opt("risks", OKStrings),
	}},
	"intake-brief@1": {ID: "intake-brief@1", Fields: []OutField{
		req("problem", OKString), req("users", OKStrings), req("value_hypothesis", OKString), req("non_goals", OKStrings),
		{Name: "success_metrics", Kind: OKStrings, Required: true, MinItems: 1}, opt("open_questions", OKStrings),
	}},
	"test-report@1": {ID: "test-report@1", Fields: []OutField{
		{Name: "tests", Kind: OKStatusMap, Required: true, Enum: checkStatus}, req("ac_links", OKStringsMap), opt("flaky", OKStrings),
	}},
	"change-plan@1":     {ID: "change-plan@1", Fields: []OutField{req("plan_output_ref", OKString), req("pinned", OKBool), req("rollback", OKString)}},
	"docs-change@1":     {ID: "docs-change@1", Fields: []OutField{req("files", OKStrings), req("sources", OKStrings)}},
	"release-package@1": {ID: "release-package@1", Fields: []OutField{req("changelog", OKString), req("evidence_bundle_ref", OKString), req("rollback_plan", OKString), req("approvals", OKStrings)}},
}

// ValidateOutput checks payload against the output schema (nil schema ⇒ nothing). Deterministic order.
func ValidateOutput(sc *OutputSchema, payload map[string]any) []Violation {
	if sc == nil {
		return nil
	}
	return validateFields(sc.Fields, payload, "")
}

func validateFields(fields []OutField, obj map[string]any, prefix string) []Violation {
	var out []Violation
	for _, f := range fields {
		path := prefix + f.Name
		v, ok := obj[f.Name]
		if !ok || v == nil {
			if f.Required {
				out = append(out, Violation{Field: path, Problem: "required " + f.Kind + " is missing"})
			}
			continue
		}
		out = append(out, validateOutField(f, v, path)...)
	}
	return out
}

func validateOutField(f OutField, v any, path string) []Violation {
	bad := func(p string) []Violation { return []Violation{{Field: path, Problem: p}} }
	inEnum := func(s string) bool {
		for _, e := range f.Enum {
			if s == e {
				return true
			}
		}
		return false
	}
	switch f.Kind {
	case OKString:
		if _, ok := v.(string); !ok {
			return bad("must be a string, got " + jsonKind(v))
		}
	case OKBool:
		if _, ok := v.(bool); !ok {
			return bad("must be a boolean, got " + jsonKind(v))
		}
	case OKInt:
		n, ok := number(v)
		if !ok || n != float64(int64(n)) {
			return bad("must be an integer, got " + jsonKind(v))
		}
	case OKEnum:
		s, ok := v.(string)
		if !ok || !inEnum(s) {
			return bad("must be one of " + strings.Join(f.Enum, " | "))
		}
	case OKStrings:
		a, ok := v.([]any)
		if !ok {
			return bad("must be an array of strings, got " + jsonKind(v))
		}
		for i, x := range a {
			if _, ok := x.(string); !ok {
				return bad(fmt.Sprintf("element %d must be a string", i))
			}
		}
		if len(a) < f.MinItems {
			return bad(fmt.Sprintf("needs at least %d item(s)", f.MinItems))
		}
	case OKStatusMap, OKStringsMap:
		m, ok := v.(map[string]any)
		if !ok {
			return bad("must be an object, got " + jsonKind(v))
		}
		keys := sortedKeys(m)
		for _, k := range keys {
			if f.Kind == OKStatusMap {
				if s, ok := m[k].(string); !ok || !inEnum(s) {
					return bad(fmt.Sprintf("%q must be one of %s", k, strings.Join(f.Enum, " | ")))
				}
				continue
			}
			if p := validateOutField(OutField{Kind: OKStrings}, m[k], path+"."+k); p != nil {
				return p
			}
		}
	case OKObject:
		m, ok := v.(map[string]any)
		if !ok {
			return bad("must be an object, got " + jsonKind(v))
		}
		return validateFields(f.Fields, m, path+".")
	case OKObjects:
		a, ok := v.([]any)
		if !ok {
			return bad("must be an array of objects, got " + jsonKind(v))
		}
		if len(a) < f.MinItems {
			return bad(fmt.Sprintf("needs at least %d item(s)", f.MinItems))
		}
		var out []Violation
		for i, x := range a {
			m, ok := x.(map[string]any)
			if !ok {
				out = append(out, Violation{Field: fmt.Sprintf("%s[%d]", path, i), Problem: "must be an object"})
				continue
			}
			out = append(out, validateFields(f.Fields, m, fmt.Sprintf("%s[%d].", path, i))...)
		}
		return out
	}
	return nil
}

func sortedKeys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// ClaimPayload is the claim's full JSON payload; adapters that only parsed summary/evidence_refs (mock) get the
// equivalent object.
func ClaimPayload(e adapters.Event) map[string]any {
	if e.Payload != nil {
		return e.Payload
	}
	refs := make([]any, 0, len(e.EvidenceRefs))
	for _, r := range e.EvidenceRefs {
		refs = append(refs, r)
	}
	return map[string]any{"summary": e.Summary, "evidence_refs": refs}
}

// CitedEvidenceRefs collects every evidence id a claim payload cites: `evidence_refs` / `evidenceRefs` /
// `evidence_ids` string arrays and `evidence_id` strings, at any depth. Sorted, unique.
func CitedEvidenceRefs(payload map[string]any) []string {
	seen := map[string]bool{}
	var walk func(v any)
	walk = func(v any) {
		switch t := v.(type) {
		case map[string]any:
			for k, x := range t {
				switch k {
				case "evidence_refs", "evidenceRefs", "evidence_ids":
					if a, ok := x.([]any); ok {
						for _, r := range a {
							if s, ok := r.(string); ok && s != "" {
								seen[s] = true
							}
						}
						continue
					}
				case "evidence_id":
					if s, ok := x.(string); ok && s != "" {
						seen[s] = true
						continue
					}
				}
				walk(x)
			}
		case []any:
			for _, x := range t {
				walk(x)
			}
		}
	}
	walk(payload)
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// recordedEvidence is the evidence recorded for this task: the journal's `evidence.recorded` entries (every session
// of the task) plus the session's evidence refs.
func (c *Controller) recordedEvidence(ctx context.Context, s *Session) (map[string]bool, error) {
	out := map[string]bool{}
	for _, id := range s.St.EvidenceRefs {
		out[id] = true
	}
	j, err := c.D.State.Store.ReadJournal(ctx, s.Contract.Scope.TenantId, s.Contract.TaskId, 0)
	if err != nil {
		return nil, err
	}
	for _, e := range j {
		if e.Kind != state.KEvidenceRecorded {
			continue
		}
		var p map[string]any
		if json.Unmarshal(e.Payload, &p) == nil {
			if id, _ := p["evidence_id"].(string); id != "" {
				out[id] = true
			}
		}
	}
	return out, nil
}

// harnessFilled are claim fields a native agent cannot know and the harness fills in (completion-claim@1 & co):
// the evidence ids exist only once the harness ran the declared checks at the claim.
var harnessFilled = map[string]bool{"task_id": true, "evidence": true, "checks": true}

// fillNativeClaim completes a native agent's claim payload with what only the harness knows: task_id, the
// acceptance refs (all ACs, if the agent omitted them), the required-check statuses the harness itself observed
// and the evidence recorded for this task. Agent-provided values are kept, except checks: only harness results
// count.
func (c *Controller) fillNativeClaim(ctx context.Context, s *Session, payload map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range payload {
		out[k] = v
	}
	ct := s.Contract
	if _, ok := out["task_id"].(string); !ok {
		out["task_id"] = ct.TaskId
	}
	if _, ok := out["acceptance_refs"].([]any); !ok {
		refs := []any{}
		for _, id := range acIDs(ct) {
			refs = append(refs, id)
		}
		out["acceptance_refs"] = refs
	}
	checks := map[string]any{}
	for _, id := range ct.RequiredChecks {
		st := s.St.Checks[id]
		if st != "passed" && st != "failed" {
			st = "not_run"
		}
		checks[id] = st
	}
	out["checks"] = checks
	if ev, ok := out["evidence"].([]any); !ok || len(ev) == 0 {
		ids := append([]string(nil), s.St.EvidenceRefs...)
		if len(ids) == 0 {
			if known, err := c.recordedEvidence(ctx, s); err == nil {
				for id := range known {
					ids = append(ids, id)
				}
				sort.Strings(ids)
			}
		}
		list := []any{}
		for _, id := range ids {
			list = append(list, map[string]any{"evidence_id": id, "kind": "harness"})
		}
		out["evidence"] = list
	}
	return out
}

// completionExample renders one complete, valid <msn:completion> marker for the task's role (output schema fields
// with placeholders; fields the harness fills in for native agents are left out).
func (c *Controller) completionExample(ct *commonv1.TaskContract) string {
	ex := map[string]any{"summary": "<what you changed and how it meets each acceptance criterion>", "evidence_refs": []any{}}
	native := c.nativeTools()
	if sc := OutputSchemas[c.Cfg.RoleOutputSchemas[contract.RoleName(ct.Role)]]; sc != nil {
		for _, f := range sc.Fields {
			if !f.Required || (native && harnessFilled[f.Name]) {
				continue
			}
			ex[f.Name] = examplePlaceholder(ct, f)
		}
	}
	b, _ := json.Marshal(ex)
	return "<msn:completion>" + string(b) + "</msn:completion>"
}

func examplePlaceholder(ct *commonv1.TaskContract, f OutField) any {
	switch f.Kind {
	case OKString:
		if f.Name == "task_id" {
			return ct.TaskId
		}
		return "<" + f.Name + ">"
	case OKStrings:
		if f.Name == "acceptance_refs" {
			out := []any{}
			for _, id := range acIDs(ct) {
				out = append(out, id)
			}
			return out
		}
		return []any{}
	case OKInt:
		return 0
	case OKBool:
		return false
	case OKEnum:
		if len(f.Enum) > 0 {
			return f.Enum[0]
		}
		return ""
	case OKStatusMap:
		m := map[string]any{}
		for _, id := range ct.RequiredChecks {
			m[id] = "passed"
		}
		if len(m) == 0 {
			m["<check id>"] = "passed"
		}
		return m
	case OKStringsMap:
		m := map[string]any{}
		for _, id := range acIDs(ct) {
			m[id] = []any{"<test name>"}
		}
		return m
	case OKObject:
		return exampleObject(ct, f.Fields)
	case OKObjects:
		if f.Required || f.MinItems > 0 {
			return []any{exampleObject(ct, f.Fields)}
		}
		return []any{}
	}
	return nil
}

func exampleObject(ct *commonv1.TaskContract, fields []OutField) map[string]any {
	m := map[string]any{}
	for _, f := range fields {
		if f.Required {
			m[f.Name] = examplePlaceholder(ct, f)
		}
	}
	return m
}

// checkClaim validates the claim payload (role output schema) and its citations; non-empty ⇒ claim rejected.
func (c *Controller) checkClaim(ctx context.Context, s *Session, claim adapters.Event) []Blocker {
	payload := ClaimPayload(claim)
	if c.nativeTools() {
		payload = c.fillNativeClaim(ctx, s, payload)
	}
	var out []Blocker
	if id := c.Cfg.RoleOutputSchemas[contract.RoleName(s.Contract.Role)]; id != "" {
		if sc := OutputSchemas[id]; sc != nil {
			for _, v := range ValidateOutput(sc, payload) {
				out = append(out, Blocker{Kind: "claim_schema", Detail: fmt.Sprintf("completion claim does not match %s: %s %s", id, v.Field, v.Problem), Location: v.Field})
			}
		}
	}
	cited := CitedEvidenceRefs(payload)
	if len(cited) == 0 {
		return out
	}
	known, err := c.recordedEvidence(ctx, s)
	if err != nil {
		return append(out, Blocker{Kind: "unknown_evidence", Detail: "recorded evidence unavailable; cited evidence cannot be verified (fail-closed): " + err.Error()})
	}
	var unknown []string
	for _, id := range cited {
		if !known[id] {
			unknown = append(unknown, id)
		}
	}
	if len(unknown) > 0 {
		out = append(out, Blocker{Kind: "unknown_evidence", Detail: "completion claim cites evidence ids not recorded in this task's session/journal: " + strings.Join(unknown, ", ") +
			" — cite only evidence ids returned by tool results / checks", Location: strings.Join(unknown, ",")})
	}
	return out
}

// LoadRoleOutputSchemas reads agents/roles/*.json and maps role → output_schema id.
func LoadRoleOutputSchemas(dir string) (map[string]string, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			return nil, err
		}
		var r struct {
			Role         string `json:"role"`
			OutputSchema string `json:"output_schema"`
		}
		if err := json.Unmarshal(b, &r); err != nil {
			return nil, fmt.Errorf("%s: %w", filepath.Base(f), err)
		}
		if r.Role != "" && r.OutputSchema != "" {
			out[strings.ToLower(r.Role)] = r.OutputSchema
		}
	}
	return out, nil
}

// outputSchemaPrompt tells the agent which fields its completion JSON must carry (role output schema) and that cited
// evidence ids must exist. "" when the role has no known schema.
func (c *Controller) outputSchemaPrompt(ct *commonv1.TaskContract) string {
	id := c.Cfg.RoleOutputSchemas[contract.RoleName(ct.Role)]
	sc := OutputSchemas[id]
	if sc == nil {
		return ""
	}
	var req []string
	for _, f := range sc.Fields {
		if f.Required {
			req = append(req, f.Name+" ("+f.Kind+")")
		}
	}
	return "\n\nThe JSON inside <msn:completion> must also satisfy output schema " + id + " (required: " + strings.Join(req, ", ") +
		"). Cite only evidence ids that tool results or checks of this task returned; unknown ids reject the claim."
}
