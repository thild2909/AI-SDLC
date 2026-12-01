package adapters

import (
	"strings"
	"testing"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
)

func TestMockScenarioFromProjectID(t *testing.T) {
	for in, want := range map[string]string{"e2e-1a2b-mock-deny": "deny", "p1": "contract", "x-MOCK-SLOW": "slow", "": "contract"} {
		if got := MockScenario(in); got != want {
			t.Fatalf("MockScenario(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestContractScriptRunsEveryRequiredCheckAndIsDeterministic(t *testing.T) {
	ct := &commonv1.TaskContract{TaskId: "t_1", OwnershipPaths: []string{"src/health/**"}, AllowedCapabilities: []string{"fs.read", "fs.write", "test.run"},
		RequiredChecks: []string{"lint", "unit:AC-1"}, Scope: &commonv1.TenantScope{ProjectId: "p-mock-slow"}}
	a, b := ContractScript(ct, "slow"), ContractScript(ct, "slow")
	var ids, checks []string
	var wrote string
	for i, turn := range a {
		for k, e := range turn.Events {
			if e.Type == EvToolCallRequest {
				ids = append(ids, e.CallID)
				if b[i].Events[k].CallID != e.CallID {
					t.Fatalf("call ids differ between builds: %s vs %s", e.CallID, b[i].Events[k].CallID)
				}
				if e.Capability == "test.run" {
					checks = append(checks, e.Args["check_id"].(string))
				}
				if e.Capability == "fs.write" {
					wrote = e.Args["path"].(string)
				}
			}
		}
	}
	if strings.Join(checks, ",") != "lint,unit:AC-1" {
		t.Fatalf("checks = %v", checks)
	}
	if wrote != "src/health/t_1.ts" {
		t.Fatalf("write path = %q", wrote)
	}
	if ids[0] != "t_1-c1" {
		t.Fatalf("first id = %q", ids[0])
	}
	last := a[len(a)-1].Events[0]
	if last.Type != EvCompletionClaim {
		t.Fatalf("last turn must claim completion, got %s", last.Type)
	}
}

func TestContractScriptReadOnlyRoleDoesNotWrite(t *testing.T) {
	ct := &commonv1.TaskContract{TaskId: "t_v", AllowedCapabilities: []string{"fs.read", "test.run"}, RequiredChecks: []string{"evidence_review"}}
	for _, turn := range ContractScript(ct, "contract") {
		for _, e := range turn.Events {
			if e.Capability == "fs.write" {
				t.Fatal("read-only role must not write")
			}
		}
	}
}
