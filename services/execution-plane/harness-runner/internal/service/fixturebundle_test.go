package service

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

func TestBenchFixtureBundleClone(t *testing.T) {
	needGit(t)
	ctx := context.Background()
	src := t.TempDir()
	run := func(args ...string) string {
		out, err := exec.Command("git", append([]string{"-C", src, "-c", "user.email=t@t", "-c", "user.name=t"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	run("init", "-q")
	write(t, src, "README.md", "fixture\n")
	run("add", "-A")
	run("commit", "-q", "-m", "fixture")
	sha := run("rev-parse", "HEAD")
	dir := t.TempDir()
	run("bundle", "create", filepath.Join(dir, "fx-py-inventory.bundle"), "--all")

	cases := map[string]string{
		"evaluator host path (not visible to the runner)": "/srv/eval/cache/fx-py-inventory.bundle",
		"file URL":                 "file:///C:/eval/fx-py-inventory.bundle",
		"unreachable template URL": "http://127.0.0.1:1/fixtures/fx-py-inventory.git",
	}
	for name, ref := range cases {
		m := &SCM{Root: t.TempDir(), Checkout: true, FixtureBundles: dir}
		ws := filepath.Join(m.Root, "msn-bench", "T")
		h, err := m.Prepare(ctx, ws, "msn-bench", "bench-BT-013", ref, sha)
		if err != nil || h != sha || read(t, ws, "README.md") != "fixture\n" {
			t.Fatalf("%s: %v %s", name, err, h)
		}
	}
	// without checkout: the bundle still serves evaluation runs
	m := &SCM{Root: t.TempDir(), FixtureBundles: dir}
	if h, err := m.Prepare(ctx, filepath.Join(m.Root, "msn-bench", "T"), "msn-bench", "wi", "/x/fx-py-inventory.bundle", sha); err != nil || h != sha {
		t.Fatalf("no checkout: %v %s", err, h)
	}
	// a local bundle that is not in the fixtures dir is never cloned
	m = &SCM{Root: t.TempDir(), Checkout: true, FixtureBundles: dir}
	if _, err := m.Prepare(ctx, filepath.Join(m.Root, "a", "T"), "a", "wi", "/etc/other.bundle", sha); herr.CodeOf(err) != herr.BadInput {
		t.Fatalf("outside the dir: %v", err)
	}
	m = &SCM{Root: t.TempDir(), Checkout: true}
	if _, err := m.Prepare(ctx, filepath.Join(m.Root, "a", "T"), "a", "wi", filepath.Join(dir, "fx-py-inventory.bundle"), sha); herr.CodeOf(err) != herr.BadInput {
		t.Fatalf("no fixtures dir: %v", err)
	}
}
