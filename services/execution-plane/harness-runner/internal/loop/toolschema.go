package loop

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// Tool input schemas: every sandbox-local tool declares the shape of its arguments (required fields, JSON types,
// size bounds). handleToolCall validates a model's call against it BEFORE the permission pipeline (decide): an
// invalid call is answered with structured BAD_INPUT feedback, is never executed and never reaches policy — it costs
// the model one tool call like any other, nothing more (no failure attribution, no repair attempt).

// Field types (JSON value kinds).
const (
	TString  = "string"
	TNumber  = "number"
	TInteger = "integer"
	TBoolean = "boolean"
	TObject  = "object"
	TArray   = "array"
	TAny     = "any" // any JSON value (size-bounded)
)

// FieldSpec constrains one argument.
type FieldSpec struct {
	Type     string `json:"type"`
	Required bool   `json:"required,omitempty"`
	// MaxLen: string length in bytes; array length; object / any: size of the JSON encoding in bytes. 0 = unbounded.
	MaxLen int `json:"max_len,omitempty"`
	// Min / Max bound numbers (inclusive) when non-nil.
	Min *float64 `json:"min,omitempty"`
	Max *float64 `json:"max,omitempty"`
	// Items is the element type of an array ("" = any).
	Items string `json:"items,omitempty"`
	// NonEmpty rejects "" / [] for present values.
	NonEmpty bool `json:"non_empty,omitempty"`
}

// InputSchema is the argument contract of a tool.
type InputSchema struct {
	Fields map[string]FieldSpec `json:"fields"`
	// OneOf lists groups of which at least one field must be present (e.g. command | argv).
	OneOf [][]string `json:"one_of,omitempty"`
	// AdditionalFields allows arguments not listed in Fields (bounded by MaxArgsBytes either way).
	AdditionalFields bool `json:"additional_fields,omitempty"`
	// MaxArgsBytes bounds the JSON encoding of the whole argument object. 0 = DefaultMaxArgsBytes.
	MaxArgsBytes int `json:"max_args_bytes,omitempty"`
}

// DefaultMaxArgsBytes bounds tool arguments when a schema sets no explicit limit.
const DefaultMaxArgsBytes = 1 << 20

func f64(v float64) *float64 { return &v }

const (
	maxPathLen    = 4096
	maxCommandLen = 64 << 10
	maxWriteBytes = 8 << 20
)

var (
	pathField     = FieldSpec{Type: TString, MaxLen: maxPathLen, NonEmpty: true}
	timeoutField  = FieldSpec{Type: TNumber, Min: f64(1), Max: f64(3_600_000)}
	commandSchema = &InputSchema{
		Fields: map[string]FieldSpec{
			"command":    {Type: TString, MaxLen: maxCommandLen, NonEmpty: true},
			"argv":       {Type: TArray, Items: TString, MaxLen: 4096, NonEmpty: true},
			"timeout_ms": timeoutField,
			"check_id":   {Type: TString, MaxLen: 128, NonEmpty: true},
		},
		OneOf:            [][]string{{"command", "argv"}},
		AdditionalFields: true,
		MaxArgsBytes:     maxCommandLen + (64 << 10),
	}
)

// LocalToolSchemas are the input schemas of LocalTools (attached in init so the descriptor table stays readable).
var LocalToolSchemas = map[string]*InputSchema{
	"fs.read": {Fields: map[string]FieldSpec{"path": withRequired(pathField), "timeout_ms": timeoutField}, AdditionalFields: true, MaxArgsBytes: 64 << 10},
	"fs.list": {Fields: map[string]FieldSpec{"path": pathField, "timeout_ms": timeoutField}, AdditionalFields: true, MaxArgsBytes: 64 << 10},
	"fs.write": {Fields: map[string]FieldSpec{
		"path":       withRequired(pathField),
		"content":    {Type: TAny, Required: true, MaxLen: maxWriteBytes},
		"timeout_ms": timeoutField,
	}, AdditionalFields: true, MaxArgsBytes: maxWriteBytes + (64 << 10)},
	"shell.exec": commandSchema,
	"check.run":  commandSchema,
	"test.run":   commandSchema,
}

func withRequired(f FieldSpec) FieldSpec { f.Required = true; return f }

func init() {
	for k, d := range LocalTools {
		if sc, ok := LocalToolSchemas[k]; ok {
			d.Input = sc
			LocalTools[k] = d
		}
	}
}

// Violation is one schema mismatch.
type Violation struct {
	Field   string `json:"field"`
	Problem string `json:"problem"`
}

// ValidateArgs checks args against the schema (nil schema ⇒ no violations). Deterministic order.
func ValidateArgs(sc *InputSchema, args map[string]any) []Violation {
	if sc == nil {
		return nil
	}
	var out []Violation
	limit := sc.MaxArgsBytes
	if limit <= 0 {
		limit = DefaultMaxArgsBytes
	}
	if n := jsonSize(args); n > limit {
		out = append(out, Violation{Field: "*", Problem: fmt.Sprintf("arguments are %d bytes; the limit is %d", n, limit)})
	}
	names := make([]string, 0, len(sc.Fields))
	for k := range sc.Fields {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		f := sc.Fields[k]
		v, present := args[k]
		if !present || v == nil {
			if f.Required {
				out = append(out, Violation{Field: k, Problem: "required " + f.Type + " is missing"})
			}
			continue
		}
		if p := checkField(f, v); p != "" {
			out = append(out, Violation{Field: k, Problem: p})
		}
	}
	for _, group := range sc.OneOf {
		found := false
		for _, k := range group {
			if v, ok := args[k]; ok && v != nil {
				found = true
			}
		}
		if !found {
			out = append(out, Violation{Field: strings.Join(group, "|"), Problem: "one of " + strings.Join(group, ", ") + " is required"})
		}
	}
	if !sc.AdditionalFields {
		var extra []string
		for k := range args {
			if _, ok := sc.Fields[k]; !ok {
				extra = append(extra, k)
			}
		}
		sort.Strings(extra)
		for _, k := range extra {
			out = append(out, Violation{Field: k, Problem: "unknown argument"})
		}
	}
	return out
}

func checkField(f FieldSpec, v any) string {
	switch f.Type {
	case TString:
		s, ok := v.(string)
		if !ok {
			return "must be a string, got " + jsonKind(v)
		}
		if f.NonEmpty && s == "" {
			return "must not be empty"
		}
		if strings.ContainsRune(s, 0) {
			return "must not contain NUL bytes"
		}
		if f.MaxLen > 0 && len(s) > f.MaxLen {
			return fmt.Sprintf("is %d bytes; the limit is %d", len(s), f.MaxLen)
		}
	case TNumber, TInteger:
		n, ok := number(v)
		if !ok {
			return "must be a number, got " + jsonKind(v)
		}
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return "must be a finite number"
		}
		if f.Type == TInteger && n != math.Trunc(n) {
			return "must be an integer"
		}
		if f.Min != nil && n < *f.Min {
			return fmt.Sprintf("must be ≥ %v", *f.Min)
		}
		if f.Max != nil && n > *f.Max {
			return fmt.Sprintf("must be ≤ %v", *f.Max)
		}
	case TBoolean:
		if _, ok := v.(bool); !ok {
			return "must be a boolean, got " + jsonKind(v)
		}
	case TArray:
		a, ok := v.([]any)
		if ss, isStrings := v.([]string); isStrings { // args built in Go (not decoded JSON)
			a, ok = make([]any, len(ss)), true
			for i, x := range ss {
				a[i] = x
			}
		}
		if !ok {
			return "must be an array, got " + jsonKind(v)
		}
		if f.NonEmpty && len(a) == 0 {
			return "must not be empty"
		}
		if f.MaxLen > 0 && len(a) > f.MaxLen {
			return fmt.Sprintf("has %d elements; the limit is %d", len(a), f.MaxLen)
		}
		if f.Items != "" && f.Items != TAny {
			for i, x := range a {
				if p := checkField(FieldSpec{Type: f.Items}, x); p != "" {
					return fmt.Sprintf("element %d %s", i, p)
				}
			}
		}
	case TObject:
		if _, ok := v.(map[string]any); !ok {
			return "must be an object, got " + jsonKind(v)
		}
		if f.MaxLen > 0 {
			if n := jsonSize(v); n > f.MaxLen {
				return fmt.Sprintf("is %d bytes; the limit is %d", n, f.MaxLen)
			}
		}
	default: // TAny
		if s, ok := v.(string); ok {
			if f.MaxLen > 0 && len(s) > f.MaxLen {
				return fmt.Sprintf("is %d bytes; the limit is %d", len(s), f.MaxLen)
			}
			return ""
		}
		if f.MaxLen > 0 {
			if n := jsonSize(v); n > f.MaxLen {
				return fmt.Sprintf("is %d bytes; the limit is %d", n, f.MaxLen)
			}
		}
	}
	return ""
}

func number(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case int32:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	}
	return 0, false
}

func jsonKind(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case string:
		return "string"
	case bool:
		return "boolean"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	}
	if _, ok := number(v); ok {
		return "number"
	}
	return fmt.Sprintf("%T", v)
}

func jsonSize(v any) int {
	b, err := json.Marshal(v)
	if err != nil {
		return math.MaxInt32
	}
	return len(b)
}

// badInputDecision builds the structured BAD_INPUT rejection fed back to the model.
func badInputDecision(desc ToolDescriptor, capability string, args map[string]any, vs []Violation) decision {
	var lines []string
	for _, v := range vs {
		lines = append(lines, "- "+v.Field+": "+v.Problem)
	}
	fb := fmt.Sprintf("BAD_INPUT: the arguments of %s do not match its input schema; the call was not executed. Fix and call again:\n%s",
		capability, strings.Join(lines, "\n"))
	return decision{Verdict: "deny", Reason: "tool arguments failed input schema validation: " + strings.Join(lines, "; "), Feedback: fb,
		Code: herr.BadInput, Desc: desc, Args: args, SE: desc.SideEffectClass,
		Output: map[string]any{"error_code": "BAD_INPUT", "capability": capability, "violations": vs, "input_schema": desc.Input}}
}
