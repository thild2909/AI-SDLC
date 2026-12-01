package canon

import (
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/glob"
)

func TestCanonical(t *testing.T) {
	a, _ := Marshal(map[string]any{"b": 1, "a": []any{0.0000001, 1e21, "x<y>&"}, "c": nil})
	if string(a) != `{"a":[0.0000001,1000000000000000000000,"x<y>&"],"b":1,"c":null}` {
		t.Fatal(string(a))
	}
	b, _ := Canonicalize([]byte(`{ "c":null, "b":1.0, "a":[1e-7, 1E21, "x<y>&"]}`))
	if string(b) != string(a) {
		t.Fatalf("%s != %s", b, a)
	}
	n, _ := Marshal("a\x00b")
	if string(n) != "\"a�b\"" {
		t.Fatal(string(n))
	}
	if Hash(1); MustHash(map[string]any{"x": 1}) != MustHash(map[string]any{"x": 1.0}) {
		t.Fatal("1 and 1.0 must hash equal")
	}
}

func TestGlob(t *testing.T) {
	cases := []struct {
		p, g string
		want bool
	}{
		{"src/a.ts", "src/**", true}, {"src/x/y.ts", "src/**/*.ts", true}, {"src/y.ts", "src/**/*.ts", true},
		{".github/workflows/ci.yml", ".github/workflows/**", true}, {"pkg/.eslintrc.json", ".eslintrc*", true},
		{"/workspace/tsconfig.json", "tsconfig*.json", true}, {"src/a.ts", "lib/**", false}, {`src\a.ts`, "src/*.ts", true},
	}
	for _, c := range cases {
		if glob.Match(c.p, c.g) != c.want {
			t.Fatalf("%s ~ %s", c.p, c.g)
		}
	}
}
