package hooks

import (
	"context"
	"reflect"
	"testing"
)

func TestDisableNeverAppliesToProtectedOrFailClosedHooks(t *testing.T) {
	ran := map[string]bool{}
	mark := func(id string) Handler {
		return func(context.Context, Context) (Outcome, error) { ran[id] = true; return Outcome{Verdict: Allow}, nil }
	}
	r := NewRegistry()
	r.MustRegister(reg("lint", FileAfterWrite, Open, Standard, mark("lint")))
	prot := reg("prot", FileAfterWrite, Open, Standard, mark("prot"))
	prot.Protected = true
	r.MustRegister(prot)
	r.MustRegister(reg("closed-decl", FileAfterWrite, Closed, Standard, mark("closed-decl")))  // declared fail-closed
	r.MustRegister(reg("closed-event", FileBeforeWrite, Open, Standard, mark("closed-event"))) // fail-closed event
	e := NewEngine(r, Standard)
	disabled, refused := e.Disable([]string{"lint", "prot", "closed-decl", "closed-event", "unknown", ""})
	if !reflect.DeepEqual(disabled, []string{"lint"}) || !reflect.DeepEqual(refused, []string{"prot", "closed-decl", "closed-event", "unknown"}) {
		t.Fatalf("disabled %v refused %v", disabled, refused)
	}
	// even when the map is set directly, safety hooks ignore the kill switch
	e.Disabled["prot"], e.Disabled["closed-decl"], e.Disabled["closed-event"] = true, true, true
	res := e.Dispatch(context.Background(), Context{Event: FileAfterWrite})
	e.Dispatch(context.Background(), Context{Event: FileBeforeWrite})
	if ran["lint"] || !ran["prot"] || !ran["closed-decl"] || !ran["closed-event"] {
		t.Fatalf("ran %v", ran)
	}
	var lintStatus RunStatus
	for _, x := range res.Runs {
		if x.HookID == "lint" {
			lintStatus = x.Status
		}
	}
	if lintStatus != StatusDisabled {
		t.Fatalf("lint status %q", lintStatus)
	}
}
