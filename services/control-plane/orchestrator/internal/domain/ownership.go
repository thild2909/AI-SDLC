package domain

import (
	"regexp"
	"strings"
)

// File-ownership conflict detection (docs/03 §5.1, EV7), ported from aeip work/src/ownership.ts.
// Two tasks may not run concurrently if their ownership path sets overlap. Conservative: a false positive
// only delays a task, a false negative corrupts work.

// NormalizePath makes a repo-relative, slash-separated path.
func NormalizePath(p string) string {
	s := strings.ReplaceAll(strings.TrimSpace(p), `\`, "/")
	for strings.Contains(s, "//") {
		s = strings.ReplaceAll(s, "//", "/")
	}
	for strings.HasPrefix(s, "./") {
		s = s[2:]
	}
	return strings.TrimPrefix(s, "/")
}

// IsGlob reports whether p contains wildcard syntax.
func IsGlob(p string) bool { return strings.ContainsAny(p, "*?[{") }

// StaticPrefix is the directory prefix before the first wildcard segment, with a trailing slash ("" = root).
func StaticPrefix(glob string) string {
	segs := strings.Split(NormalizePath(glob), "/")
	var out []string
	for _, s := range segs {
		if IsGlob(s) {
			break
		}
		out = append(out, s)
	}
	if len(out) == len(segs) {
		return strings.Join(out, "/")
	}
	if len(out) == 0 {
		return ""
	}
	return strings.Join(out, "/") + "/"
}

// GlobToRegexp compiles a glob (`**`, `*`, `?`, `{a,b}`) to an anchored regexp.
func GlobToRegexp(glob string) *regexp.Regexp {
	g := NormalizePath(glob)
	var re strings.Builder
	for i := 0; i < len(g); i++ {
		c := g[i]
		switch {
		case c == '*':
			if i+1 < len(g) && g[i+1] == '*' {
				if i+2 < len(g) && g[i+2] == '/' {
					re.WriteString("(?:.*/)?")
					i += 2
				} else {
					re.WriteString(".*")
					i++
				}
			} else {
				re.WriteString("[^/]*")
			}
		case c == '?':
			re.WriteString("[^/]")
		case c == '{':
			end := strings.IndexByte(g[i:], '}')
			if end < 0 {
				re.WriteString(`\{`)
				continue
			}
			alts := strings.Split(g[i+1:i+end], ",")
			for k, a := range alts {
				alts[k] = strings.ReplaceAll(regexp.QuoteMeta(a), `\*`, "[^/]*")
			}
			re.WriteString("(?:" + strings.Join(alts, "|") + ")")
			i += end
		default:
			re.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	return regexp.MustCompile("^" + re.String() + "$")
}

func asDir(p string) string {
	if strings.HasSuffix(p, "/") {
		return p
	}
	return p + "/"
}

func nested(a, b string) bool {
	return a == b || strings.HasPrefix(asDir(b), asDir(a)) || strings.HasPrefix(asDir(a), asDir(b))
}

// PathsOverlap reports whether two ownership paths may touch the same file.
func PathsOverlap(a, b string) bool {
	x, y := NormalizePath(a), NormalizePath(b)
	if x == "" || y == "" {
		return true // repo root owns everything
	}
	gx, gy := IsGlob(x), IsGlob(y)
	switch {
	case !gx && !gy:
		return nested(strings.TrimSuffix(x, "/"), strings.TrimSuffix(y, "/"))
	case gx && gy:
		px, py := StaticPrefix(x), StaticPrefix(y)
		if px == "" || py == "" {
			return true
		}
		return nested(strings.TrimSuffix(px, "/"), strings.TrimSuffix(py, "/"))
	default:
		glob, lit := x, y
		if gy {
			glob, lit = y, x
		}
		lit = strings.TrimSuffix(lit, "/")
		if GlobToRegexp(glob).MatchString(lit) {
			return true
		}
		// the literal is a directory containing the glob's static prefix
		p := strings.TrimSuffix(StaticPrefix(glob), "/")
		return p == "" || strings.HasPrefix(asDir(p), asDir(lit))
	}
}

// OwnershipConflict returns the first overlapping pair, or nil.
func OwnershipConflict(a, b []string) []string {
	for _, x := range a {
		for _, y := range b {
			if PathsOverlap(x, y) {
				return []string{x, y}
			}
		}
	}
	return nil
}
