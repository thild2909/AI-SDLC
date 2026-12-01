package adapters

import (
	"embed"
	"strings"
)

//go:embed testdata/*.jsonl
var fixtureFS embed.FS

// FixtureLines returns a recorded vendor stream (claude-success.jsonl, codex-success.jsonl, ...) used by tests and
// by the offline conformance bench.
func FixtureLines(name string) ([]string, error) {
	b, err := fixtureFS.ReadFile("testdata/" + name)
	if err != nil {
		return nil, err
	}
	return strings.Split(strings.TrimRight(string(b), "\n"), "\n"), nil
}
