// Package glob implements the minimal path glob used for protected/ownership paths:
// `*` within a segment, `**` across segments, `?` one char. Patterns without '/' also match the basename.
package glob

import (
	"regexp"
	"strings"
	"sync"
)

var cache sync.Map // pattern -> *regexp.Regexp

// Compile converts a glob to an anchored regexp (cached).
func Compile(pattern string) *regexp.Regexp {
	if v, ok := cache.Load(pattern); ok {
		return v.(*regexp.Regexp)
	}
	var re strings.Builder
	re.WriteString("^")
	for i := 0; i < len(pattern); i++ {
		c := pattern[i]
		switch c {
		case '*':
			if i+1 < len(pattern) && pattern[i+1] == '*' {
				i++
				if i+1 < len(pattern) && pattern[i+1] == '/' {
					i++
					re.WriteString("(?:.*/)?")
				} else {
					re.WriteString(".*")
				}
			} else {
				re.WriteString("[^/]*")
			}
		case '?':
			re.WriteString("[^/]")
		default:
			re.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	re.WriteString("$")
	r := regexp.MustCompile(re.String())
	cache.Store(pattern, r)
	return r
}

// NormalizePath converts backslashes, strips "./", leading "/" and a leading "/workspace/" sandbox prefix.
func NormalizePath(p string) string {
	p = strings.ReplaceAll(p, `\`, "/")
	p = strings.TrimPrefix(p, "/workspace/")
	for strings.HasPrefix(p, "./") {
		p = p[2:]
	}
	return strings.TrimLeft(p, "/")
}

// Match reports whether path matches pattern.
func Match(path, pattern string) bool {
	p := NormalizePath(path)
	if anchored, ok := strings.CutPrefix(pattern, "/"); ok {
		// a leading "/" anchors the pattern at the workspace root (no basename-at-any-depth matching)
		return Compile(anchored).MatchString(p)
	}
	r := Compile(pattern)
	if r.MatchString(p) {
		return true
	}
	if !strings.Contains(pattern, "/") {
		base := p
		if i := strings.LastIndex(p, "/"); i >= 0 {
			base = p[i+1:]
		}
		return r.MatchString(base)
	}
	return false
}

// MatchAny reports whether path matches any pattern.
func MatchAny(path string, patterns []string) bool {
	for _, g := range patterns {
		if Match(path, g) {
			return true
		}
	}
	return false
}
