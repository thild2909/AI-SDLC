package loop

import "testing"

func TestParseChecksManifest(t *testing.T) {
	m, err := ParseChecksManifest([]byte(`{"lint": "npx eslint .", "unit_tests": " npm test ", "empty": "", "n": 3}`))
	if err != nil || m["lint"] != "npx eslint ." || m["unit_tests"] != "npm test" || len(m) != 2 {
		t.Fatalf("flat: %v %v", m, err)
	}
	m, err = ParseChecksManifest([]byte(`{"checks": {"typecheck": "npx tsc --noEmit"}}`))
	if err != nil || m["typecheck"] != "npx tsc --noEmit" {
		t.Fatalf("nested: %v %v", m, err)
	}
	if _, err := ParseChecksManifest([]byte(`not json`)); err == nil {
		t.Fatal("invalid JSON must fail")
	}
}

func TestTrivialCheckCommands(t *testing.T) {
	for _, c := range []string{"true", " : ", "exit 0", "echo ok", "printf 'passed'", "sh -c 'true'"} {
		if !trivialCmd.MatchString(c) {
			t.Fatalf("%q must count as trivial", c)
		}
	}
	for _, c := range []string{"npm test", "pytest -q", "npx eslint . && npx tsc --noEmit", "true && npm test"} {
		if trivialCmd.MatchString(c) {
			t.Fatalf("%q is a real check", c)
		}
	}
}
