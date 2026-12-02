package service

import (
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Bench fixtures (evaluation runs): the evaluation service sends repo_ref = the fixture's git bundle path on ITS host
// (or an MSN_BENCH_FIXTURE_REPO_URL template such as https://fixtures.example/{fixture}.git). With FixtureBundles
// (MSN_HARNESS_BENCH_FIXTURES_DIR) set, the harness clones `<dir>/<fixture>.bundle` instead:
//
//   - a local bundle ref (absolute path / file:// URL ending in .bundle) is looked up by its base name in the dir —
//     the runner never clones an arbitrary host path named by a contract (a bundle ref without a matching file in
//     the dir is refused);
//   - a remote ref whose last path segment names a bundle in the dir (`<fixture>[.git]`) is cloned from the remote
//     first and falls back to the bundle when the remote cannot be cloned.

// isLocalBundleRef reports whether repoRef names a git bundle on a filesystem.
func isLocalBundleRef(repoRef string) bool {
	r := strings.TrimSpace(repoRef)
	if !strings.HasSuffix(strings.ToLower(r), ".bundle") {
		return false
	}
	if strings.HasPrefix(r, "file://") {
		return true
	}
	return !strings.Contains(r, "://")
}

// fixtureBundle maps repoRef to a bundle inside FixtureBundles ("" = none / not configured).
func (m *SCM) fixtureBundle(repoRef string) string {
	if m.FixtureBundles == "" || strings.TrimSpace(repoRef) == "" {
		return ""
	}
	r := strings.TrimSpace(repoRef)
	var base string
	if isLocalBundleRef(r) {
		r = strings.TrimPrefix(r, "file://")
		base = filepath.Base(filepath.FromSlash(strings.ReplaceAll(r, "\\", "/")))
	} else {
		p := r
		if u, err := url.Parse(r); err == nil && u.Path != "" {
			p = u.Path
		}
		base = strings.TrimSuffix(path.Base(strings.TrimRight(p, "/")), ".git") + ".bundle"
	}
	if base == "" || base == ".bundle" || strings.ContainsAny(base, `/\`) || base == "." || base == ".." {
		return ""
	}
	cand := filepath.Join(m.FixtureBundles, base)
	if st, err := os.Stat(cand); err == nil && st.Mode().IsRegular() {
		return cand
	}
	return ""
}
