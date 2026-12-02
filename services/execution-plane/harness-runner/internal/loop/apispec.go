package loop

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/contract"
)

// Post-implementation API spec sync (docs/modules/agent-organization.md): a backend / integration / AI-engineer
// builder whose task has API acceptance criteria must publish the API it ACTUALLY built as `api_spec` (api-spec@1, an
// OpenAPI 3 subset: paths → method → {summary, security, request_body, responses}) in its completion claim. The
// harness validates it, checks drift against the approved interface contract (the architect's design-note@1 the
// contract compiler inlined into the goal as a <design-artifact>), records both in the harness_completion evidence and
// hands the spec to dependent tasks through TaskOutcome.output_json. Removed / changed endpoints block the claim from
// T2; added endpoints are informational.

// apiWords mirrors msn_ai.product.text.API_WORDS.
var apiWords = regexp.MustCompile(`(?i)\b(api|endpoint|http|request|response|status code|rest|grpc|graphql|4\d\d|5\d\d)\b`)

// apiSpecRoles: builders that publish the API they built.
var apiSpecRoles = map[string]bool{"backend": true, "integration": true, "ai_engineer": true}

var httpMethods = map[string]bool{"get": true, "post": true, "put": true, "patch": true, "delete": true, "head": true, "options": true}

// RequiresAPISpec: the task's role publishes api-spec@1 and one of its acceptance criteria is about an API.
func RequiresAPISpec(ct *commonv1.TaskContract) bool {
	if ct == nil || !apiSpecRoles[contract.RoleName(ct.Role)] {
		return false
	}
	for _, a := range ct.Acceptance {
		for _, m := range a.VerificationMethods {
			if m == "api_test" {
				return true
			}
		}
		if apiWords.MatchString(a.Statement) {
			return true
		}
	}
	return false
}

// ValidateAPISpec checks an api-spec@1 object. Deterministic order.
func ValidateAPISpec(spec map[string]any) []Violation {
	var out []Violation
	for _, f := range []string{"openapi", "title"} {
		if v, ok := spec[f]; ok && v != nil {
			if _, ok := v.(string); !ok {
				out = append(out, Violation{Field: f, Problem: "must be a string, got " + jsonKind(v)})
			}
		}
	}
	paths, ok := spec["paths"].(map[string]any)
	if !ok {
		return append(out, Violation{Field: "paths", Problem: "required object (path → method → operation) is missing"})
	}
	if len(paths) == 0 {
		return append(out, Violation{Field: "paths", Problem: "needs at least 1 path"})
	}
	for _, p := range sortedKeys(paths) {
		at := "paths." + p
		if !strings.HasPrefix(p, "/") {
			out = append(out, Violation{Field: at, Problem: "path must start with /"})
		}
		ops, ok := paths[p].(map[string]any)
		if !ok || len(ops) == 0 {
			out = append(out, Violation{Field: at, Problem: "must be an object of method → operation"})
			continue
		}
		for _, m := range sortedKeys(ops) {
			mat := at + "." + m
			if !httpMethods[strings.ToLower(m)] {
				out = append(out, Violation{Field: mat, Problem: "method must be one of get | post | put | patch | delete | head | options"})
				continue
			}
			op, ok := ops[m].(map[string]any)
			if !ok {
				out = append(out, Violation{Field: mat, Problem: "operation must be an object"})
				continue
			}
			if v, ok := op["summary"]; ok && v != nil {
				if _, ok := v.(string); !ok {
					out = append(out, Violation{Field: mat + ".summary", Problem: "must be a string"})
				}
			}
			if v, ok := op["security"]; ok && v != nil {
				out = append(out, validateOutField(OutField{Kind: OKStrings}, v, mat+".security")...)
			}
			if v, ok := op["request_body"]; ok && v != nil {
				if _, ok := v.(map[string]any); !ok {
					out = append(out, Violation{Field: mat + ".request_body", Problem: "must be an object (JSON Schema)"})
				}
			}
			resp, ok := op["responses"].(map[string]any)
			if !ok || len(resp) == 0 {
				out = append(out, Violation{Field: mat + ".responses", Problem: "required non-empty object (status → schema)"})
			}
		}
	}
	return out
}

// Endpoint is one method+path of a contract or spec, with its request/response shapes when known.
type Endpoint struct {
	Method, Path string
	Shaped       bool                // request/response shapes are known (OpenAPI-like JSON)
	ReqProps     []string            // request body property names
	ReqRequired  []string            // request body required properties
	Responses    map[string][]string // status → response property names
}

func (e Endpoint) key() string { return e.Method + " " + e.Path }

// DriftFinding is one difference between the approved interface contract and the built API.
type DriftFinding struct {
	Kind     string `json:"kind"` // removed | changed | added
	Method   string `json:"method"`
	Path     string `json:"path"`
	Detail   string `json:"detail"`
	Severity string `json:"severity"` // high | info
	Blocking bool   `json:"blocking"`
}

func (f DriftFinding) Map() map[string]any {
	return map[string]any{"kind": f.Kind, "method": f.Method, "path": f.Path, "detail": f.Detail, "severity": f.Severity, "blocking": f.Blocking}
}

var pathParam = regexp.MustCompile(`:[A-Za-z_][A-Za-z0-9_]*|\{[^}/]*\}|<[^>/]*>`)

// NormalizePath: no trailing slash, every path parameter (`:id`, `{id}`, `<id>`) → `{}`.
func NormalizePath(p string) string {
	p = pathParam.ReplaceAllString(strings.TrimSpace(p), "{}")
	if len(p) > 1 {
		p = strings.TrimRight(p, "/")
	}
	return p
}

// unwrapSchema: {content: {<type>: {schema}}} / {schema} / schema; arrays → their items.
func unwrapSchema(v any) map[string]any {
	m, _ := v.(map[string]any)
	for i := 0; i < 4 && m != nil; i++ {
		switch {
		case m["content"] != nil:
			c, _ := m["content"].(map[string]any)
			var next map[string]any
			for _, k := range sortedKeys(c) {
				if x, ok := c[k].(map[string]any); ok {
					next = x
					break
				}
			}
			m = next
		case m["schema"] != nil:
			m, _ = m["schema"].(map[string]any)
		case m["items"] != nil && m["properties"] == nil:
			m, _ = m["items"].(map[string]any)
		default:
			return m
		}
	}
	return m
}

func schemaProps(v any) (props, required []string) {
	m := unwrapSchema(v)
	if m == nil {
		return nil, nil
	}
	if p, ok := m["properties"].(map[string]any); ok {
		props = sortedKeys(p)
	}
	if r, ok := m["required"].([]any); ok {
		for _, x := range r {
			if s, ok := x.(string); ok {
				required = append(required, s)
			}
		}
		sort.Strings(required)
	}
	return props, required
}

// openAPIEndpoints reads `paths` of an OpenAPI-like object (request_body or requestBody; responses status → schema).
func openAPIEndpoints(doc map[string]any) map[string]Endpoint {
	out := map[string]Endpoint{}
	paths, _ := doc["paths"].(map[string]any)
	for _, p := range sortedKeys(paths) {
		ops, _ := paths[p].(map[string]any)
		for _, m := range sortedKeys(ops) {
			if !httpMethods[strings.ToLower(m)] {
				continue
			}
			op, _ := ops[m].(map[string]any)
			e := Endpoint{Method: strings.ToUpper(m), Path: NormalizePath(p), Shaped: true, Responses: map[string][]string{}}
			body := op["request_body"]
			if body == nil {
				body = op["requestBody"]
			}
			e.ReqProps, e.ReqRequired = schemaProps(body)
			resp, _ := op["responses"].(map[string]any)
			for _, code := range sortedKeys(resp) {
				props, _ := schemaProps(resp[code])
				e.Responses[code] = props
			}
			out[e.key()] = e
		}
	}
	return out
}

var endpointText = regexp.MustCompile("\\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\\s+(/[^\\s\"'`,;)]*)")

// ContractEndpoints: the endpoints of an interface contract text — an OpenAPI-like JSON object with `paths` (shapes
// compared) or prose naming "METHOD /path" (endpoints only).
func ContractEndpoints(text string) map[string]Endpoint {
	var doc map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(text)), &doc); err == nil && doc["paths"] != nil {
		return openAPIEndpoints(doc)
	}
	out := map[string]Endpoint{}
	for _, m := range endpointText.FindAllStringSubmatch(text, -1) {
		e := Endpoint{Method: m[1], Path: NormalizePath(strings.TrimRight(m[2], ".:"))}
		out[e.key()] = e
	}
	return out
}

var designArtifactBlock = regexp.MustCompile(`(?s)<design-artifact task="[^"]*">(.*?)</design-artifact>`)

// ApprovedContract: the interface_contract of the design-note@1 artifact the contract compiler inlined into the goal.
func ApprovedContract(goal string) (string, bool) {
	for _, m := range designArtifactBlock.FindAllStringSubmatch(goal, -1) {
		var doc map[string]any
		if json.Unmarshal([]byte(m[1]), &doc) != nil {
			continue
		}
		switch ic := doc["interface_contract"].(type) {
		case string:
			if strings.TrimSpace(ic) != "" {
				return ic, true
			}
		case map[string]any:
			if b, err := json.Marshal(ic); err == nil {
				return string(b), true
			}
		}
	}
	return "", false
}

func sameSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func statusCodes(m map[string][]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// APIDrift compares the approved contract's endpoints with the built ones. blocking marks removed/changed findings.
func APIDrift(contractEPs, built map[string]Endpoint, blocking bool) []DriftFinding {
	var out []DriftFinding
	keys := make([]string, 0, len(contractEPs))
	for k := range contractEPs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		c := contractEPs[k]
		b, ok := built[k]
		if !ok {
			out = append(out, DriftFinding{Kind: "removed", Method: c.Method, Path: c.Path, Severity: "high", Blocking: blocking,
				Detail: fmt.Sprintf("%s is in the approved interface contract but not in the built API (api_spec)", k)})
			continue
		}
		if !c.Shaped {
			continue
		}
		var diffs []string
		if len(c.ReqProps) > 0 && !sameSet(c.ReqProps, b.ReqProps) {
			diffs = append(diffs, fmt.Sprintf("request properties %v → %v", c.ReqProps, b.ReqProps))
		}
		if len(c.ReqRequired) > 0 && !sameSet(c.ReqRequired, b.ReqRequired) {
			diffs = append(diffs, fmt.Sprintf("required request properties %v → %v", c.ReqRequired, b.ReqRequired))
		}
		if len(c.Responses) > 0 {
			if cs, bs := statusCodes(c.Responses), statusCodes(b.Responses); !sameSet(cs, bs) {
				diffs = append(diffs, fmt.Sprintf("response status codes %v → %v", cs, bs))
			}
			for _, code := range statusCodes(c.Responses) {
				if bp, ok := b.Responses[code]; ok && len(c.Responses[code]) > 0 && !sameSet(c.Responses[code], bp) {
					diffs = append(diffs, fmt.Sprintf("response %s properties %v → %v", code, c.Responses[code], bp))
				}
			}
		}
		if len(diffs) > 0 {
			out = append(out, DriftFinding{Kind: "changed", Method: c.Method, Path: c.Path, Severity: "high", Blocking: blocking,
				Detail: k + " differs from the approved interface contract: " + strings.Join(diffs, "; ")})
		}
	}
	bkeys := make([]string, 0, len(built))
	for k := range built {
		bkeys = append(bkeys, k)
	}
	sort.Strings(bkeys)
	for _, k := range bkeys {
		if _, ok := contractEPs[k]; !ok {
			b := built[k]
			out = append(out, DriftFinding{Kind: "added", Method: b.Method, Path: b.Path, Severity: "info",
				Detail: k + " is not in the approved interface contract (addition; review it)"})
		}
	}
	return out
}

// claimAPISpec: the claim's api_spec object (nil when absent / not an object).
func claimAPISpec(payload map[string]any) map[string]any {
	m, _ := payload["api_spec"].(map[string]any)
	return m
}

// APISpecDrift: the drift findings of a claim's api_spec against the approved contract in the goal (nil when there
// is no spec, no contract artifact, or the contract names no endpoints).
func APISpecDrift(ct *commonv1.TaskContract, payload map[string]any) []DriftFinding {
	spec := claimAPISpec(payload)
	if spec == nil || len(ValidateAPISpec(spec)) > 0 || ct == nil {
		return nil
	}
	text, ok := ApprovedContract(ct.Goal)
	if !ok {
		return nil
	}
	ceps := ContractEndpoints(text)
	if len(ceps) == 0 {
		return nil
	}
	return APIDrift(ceps, openAPIEndpoints(spec), ct.RiskTier >= commonv1.RiskTier_RISK_TIER_T2)
}

// apiSpecBlockers: completion-claim@1 claims of tasks that must publish their API — missing/invalid api_spec, and
// blocking drift (T2+) against the approved interface contract. An api_spec sent by a task that need not publish one is
// still validated.
func apiSpecBlockers(ct *commonv1.TaskContract, payload map[string]any) []Blocker {
	raw, present := payload["api_spec"]
	if !present || raw == nil {
		if RequiresAPISpec(ct) {
			return []Blocker{{Kind: "api_spec", Location: "api_spec", Detail: "the task has API acceptance criteria: the completion claim must include `api_spec` (api-spec@1) describing the API you actually built"}}
		}
		return nil
	}
	spec, ok := raw.(map[string]any)
	if !ok {
		return []Blocker{{Kind: "api_spec", Location: "api_spec", Detail: "api_spec must be an api-spec@1 object, got " + jsonKind(raw)}}
	}
	var out []Blocker
	for _, v := range ValidateAPISpec(spec) {
		out = append(out, Blocker{Kind: "api_spec", Location: "api_spec." + v.Field, Detail: fmt.Sprintf("api_spec does not match api-spec@1: %s %s", v.Field, v.Problem)})
	}
	if len(out) > 0 {
		return out
	}
	for _, f := range APISpecDrift(ct, payload) {
		if f.Blocking {
			out = append(out, Blocker{Kind: "api_drift", Location: f.Method + " " + f.Path, Detail: "API drift (" + f.Kind + "): " + f.Detail +
				" — implement the approved contract, or escalate if the contract must change"})
		}
	}
	return out
}

// apiSpecPrompt: the instruction added to the completion prompt when the task must publish its API.
const apiSpecPrompt = " This task has API acceptance criteria: the completion JSON must also include \"api_spec\" (api-spec@1, the API you actually built), e.g. " +
	`"api_spec": {"openapi": "3.0.3", "paths": {"/orders": {"post": {"security": ["bearer"], "request_body": {"type": "object", "properties": {"sku": {"type": "string"}}, "required": ["sku"]}, "responses": {"201": {"type": "object", "properties": {"id": {"type": "string"}}}}}}}}` +
	". Endpoints of the approved interface contract that are missing or changed reject the claim from T2."

// resultOutput: TaskOutcome.output_json of a builder (completion-claim@1): its result summary (for supervisors) and
// the api_spec it built (for dependent frontend / QA / test-planner / docs tasks). Too large ⇒ the summary only.
func resultOutput(payload map[string]any, summary string) (string, map[string]any) {
	rs := map[string]any{"summary": summary, "acceptance_refs": payload["acceptance_refs"], "files_changed": payload["files_changed"]}
	if rs["acceptance_refs"] == nil {
		rs["acceptance_refs"] = []any{}
	}
	if rs["files_changed"] == nil {
		rs["files_changed"] = []any{}
	}
	out := map[string]any{"result_summary": rs}
	if spec := claimAPISpec(payload); spec != nil {
		out["api_spec"] = spec
	}
	b, err := json.Marshal(out)
	if err == nil && len(b) <= maxDesignArtifactBytes {
		return string(b), rs
	}
	b, err = json.Marshal(map[string]any{"result_summary": rs})
	if err != nil || len(b) > maxDesignArtifactBytes {
		return "", rs
	}
	return string(b), rs
}
