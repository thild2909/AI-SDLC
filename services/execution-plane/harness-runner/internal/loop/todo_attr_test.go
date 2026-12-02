package loop

import "testing"

func TestTodoOnlyInComments(t *testing.T) {
	for _, l := range []string{
		"for (const placeholder of ['TODO', 'TBD', 'FIXME', '<command>']) {",
		`const msg = "TODO list";`,
		"todo_items = load()",
	} {
		if m := todoInComment(l); m != nil {
			t.Fatalf("%q is data, not a marker: %v", l, m)
		}
	}
	for _, l := range []string{"x := 1 // TODO: overflow", "# FIXME retry", "/* HACK */ y()", "  * XXX later"} {
		if m := todoInComment(l); m == nil {
			t.Fatalf("%q must be flagged", l)
		}
	}
}

func TestEntropyBlockersAreRepairedNotEscalated(t *testing.T) {
	f := failure{entropy: []map[string]any{{"dimension": "residue", "location": "src/server.js:9", "value": "debugger"}}}
	a, ok := HarnessAttribution(f, nil)
	if !ok || a.Class != "CODE_LOGIC" || a.RecoveryKind != RepairCode {
		t.Fatalf("entropy residue must be a harness CODE_LOGIC repair, got %+v %v", a, ok)
	}
	if _, ok := HarnessAttribution(failure{entropy: []map[string]any{{"dimension": "architecture_drift"}}}, nil); ok {
		t.Fatal("non-deterministic dimensions still go to the attributor")
	}
}

func TestAuditInfraFailureIsNotABreach(t *testing.T) {
	if !auditInfraFailure("shell analysis failed (fail-closed): rpc error: code = Unavailable desc = connection refused") {
		t.Fatal("analyzer outage must not count as a policy denial")
	}
	if auditInfraFailure("shell analyzer denied: system-level command 'mount' is never allowed") {
		t.Fatal("a real denial stays a denial")
	}
}
