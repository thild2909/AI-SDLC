//! Glob matching + workspace path normalisation shared by every module.
//!
//! Supported syntax: `**` (any depth, including zero directories), `*` (within one segment), `?`,
//! `[abc]` / `[!abc]` classes and nestable `{a,b}` alternation. A pattern without `/` matches the
//! basename at any depth (gitignore semantics); a leading `/` or `./` is ignored; a trailing `/`
//! means "everything below". Protected-path matching is case-insensitive (on a case-insensitive
//! filesystem `TSConfig.json` *is* `tsconfig.json`, so a case-sensitive guard would be bypassable).
use regex::{Regex, RegexBuilder};

fn translate(p: &[char]) -> String {
    let mut re = String::new();
    let mut i = 0;
    while i < p.len() {
        let c = p[i];
        match c {
            '*' => {
                if p.get(i + 1) == Some(&'*') {
                    let prev_slash = i == 0 || p[i - 1] == '/';
                    let next_slash = p.get(i + 2) == Some(&'/');
                    if prev_slash && next_slash {
                        re.push_str("(?:.*/)?");
                        i += 3;
                        continue;
                    }
                    re.push_str(".*");
                    i += 2;
                    continue;
                }
                re.push_str("[^/]*");
            }
            '?' => re.push_str("[^/]"),
            '[' => {
                let end = p[i + 1..].iter().position(|&x| x == ']').map(|e| e + i + 1);
                match end {
                    Some(end) if end > i + 1 => {
                        let mut cls: String = p[i + 1..end].iter().collect();
                        if let Some(rest) = cls.strip_prefix('!') {
                            cls = format!("^{rest}");
                        }
                        let cls = cls.replace('\\', "\\\\").replace('[', "\\[");
                        re.push('[');
                        re.push_str(&cls);
                        re.push(']');
                        i = end;
                    }
                    _ => re.push_str("\\["),
                }
            }
            '{' => {
                let mut depth = 0;
                let mut j = i;
                while j < p.len() {
                    if p[j] == '{' {
                        depth += 1;
                    } else if p[j] == '}' {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    j += 1;
                }
                if j >= p.len() {
                    re.push_str("\\{");
                    i += 1;
                    continue;
                }
                let body = &p[i + 1..j];
                let mut alts: Vec<&[char]> = Vec::new();
                let (mut d, mut start) = (0, 0);
                for (k, &ch) in body.iter().enumerate() {
                    if ch == '{' {
                        d += 1;
                    } else if ch == '}' {
                        d -= 1;
                    } else if ch == ',' && d == 0 {
                        alts.push(&body[start..k]);
                        start = k + 1;
                    }
                }
                alts.push(&body[start..]);
                re.push_str("(?:");
                re.push_str(&alts.iter().map(|a| translate(a)).collect::<Vec<_>>().join("|"));
                re.push(')');
                i = j;
            }
            _ => re.push_str(&regex::escape(&c.to_string())),
        }
        i += 1;
    }
    re
}

/// Canonical pattern text: forward slashes, no `./` or leading `/`, slash-less → `**/x`, trailing `/` → `/**`.
fn canonical_pattern(pattern: &str) -> String {
    let mut p = pattern.trim().replace('\\', "/");
    while let Some(rest) = p.strip_prefix("./") {
        p = rest.to_string();
    }
    if !p.contains('/') {
        p = format!("**/{p}");
    }
    while let Some(rest) = p.strip_prefix('/') {
        p = rest.to_string();
    }
    if p.ends_with('/') {
        p.push_str("**");
    }
    p
}

/// Compile one glob to an anchored regex.
pub fn glob_to_regex(pattern: &str, case_insensitive: bool) -> Regex {
    let p: Vec<char> = canonical_pattern(pattern).chars().collect();
    let src = format!("^{}$", translate(&p));
    RegexBuilder::new(&src)
        .case_insensitive(case_insensitive)
        .size_limit(1 << 20)
        .build()
        .unwrap_or_else(|_| Regex::new("^\u{0}never\u{0}$").expect("static regex"))
}

/// Normalise a path to forward-slash, workspace-relative form. Strips a Windows drive / leading `/`.
/// Returns `None` if the path escapes the root via `..` (callers treat that as maximally suspicious).
pub fn normalize_path(p: &str) -> Option<String> {
    let mut s = p.trim().replace('\\', "/");
    let b = s.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        s = s[2..].to_string();
    }
    let mut out: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop()?;
            }
            x => out.push(x),
        }
    }
    Some(out.join("/"))
}

/// Light normalisation used for diff paths (no `..` resolution): backslashes → `/`, strip `./`.
pub fn clean_path(p: &str) -> String {
    let mut s = p.replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    s
}

/// A compiled set of globs.
#[derive(Debug, Clone)]
pub struct GlobSet {
    patterns: Vec<(String, Regex)>,
}

impl GlobSet {
    pub fn new<I, S>(patterns: I, case_insensitive: bool) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let patterns = patterns
            .into_iter()
            .filter(|p| !p.as_ref().trim().is_empty())
            .map(|p| (p.as_ref().to_string(), glob_to_regex(p.as_ref(), case_insensitive)))
            .collect();
        GlobSet { patterns }
    }

    pub fn is_empty(&self) -> bool {
        self.patterns.is_empty()
    }

    pub fn patterns(&self) -> impl Iterator<Item = &str> {
        self.patterns.iter().map(|(p, _)| p.as_str())
    }

    /// First pattern matching the (lightly cleaned) path, as given (no `..` resolution).
    pub fn matches(&self, path: &str) -> Option<&str> {
        let n = clean_path(path);
        self.patterns.iter().find(|(_, re)| re.is_match(&n)).map(|(p, _)| p.as_str())
    }

    pub fn is_match(&self, path: &str) -> bool {
        self.matches(path).is_some()
    }

    /// Match an already-normalised path, also treating it as a directory operand (`bench` ~ `bench/**`).
    pub fn matches_operand(&self, normalized: &str) -> Option<&str> {
        let with_slash = format!("{normalized}/");
        self.patterns
            .iter()
            .find(|(_, re)| re.is_match(normalized) || re.is_match(&with_slash))
            .map(|(p, _)| p.as_str())
    }
}

/// Convenience: does `path` match `pattern` (case-sensitive)?
pub fn match_glob(path: &str, pattern: &str) -> bool {
    glob_to_regex(pattern, false).is_match(&clean_path(path))
}

pub fn has_glob_meta(s: &str) -> bool {
    s.contains(['*', '?', '['])
}

/// Literal directory prefix of a pattern: the segments before the first one containing glob syntax.
/// `tools/evaluator/**` → `["tools", "evaluator"]`; `**/evaluator/**` → `[]`; `tsconfig*.json` → `[]`.
pub fn literal_prefix(pattern: &str) -> Vec<String> {
    let p = canonical_pattern(pattern);
    let mut out = Vec::new();
    for seg in p.split('/') {
        if seg.is_empty() || seg.contains(['*', '?', '[', '{']) {
            break;
        }
        out.push(seg.to_string());
    }
    out
}

/// A concrete example path for a pattern (`**/` dropped, `*` → empty, `?` → `x`, first brace alt).
/// Used to test wildcard operands such as `rm -rf too*` against protected globs.
pub fn sample_path(pattern: &str) -> String {
    let p = canonical_pattern(pattern).replace("**/", "").replace("/**", "");
    let mut out = String::new();
    let chars: Vec<char> = p.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {}
            '?' => out.push('x'),
            '[' => {
                if let Some(end) = chars[i + 1..].iter().position(|&c| c == ']') {
                    let first = chars[i + 1..i + 1 + end].iter().find(|&&c| c != '!' && c != '^');
                    out.push(*first.unwrap_or(&'x'));
                    i += end + 1;
                }
            }
            '{' => {
                let end = chars[i..].iter().position(|&c| c == '}').map(|e| e + i).unwrap_or(chars.len());
                let body: String = chars[i + 1..end.min(chars.len())].iter().collect();
                out.push_str(body.split(',').next().unwrap_or(""));
                i = end;
            }
            c => out.push(c),
        }
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_cases_ported_from_ts() {
        let cases = [
            ("src/a.ts", "src/*.ts", true),
            ("src/x/a.ts", "src/*.ts", false),
            ("src/x/a.ts", "src/**/*.ts", true),
            ("src/a.ts", "src/**/*.ts", true),
            ("a/b/c.snap", "*.snap", true),
            ("tsconfig.base.json", "tsconfig*.json", true),
            ("packages/x/tsconfig.json", "tsconfig*.json", true),
            (".github/workflows/ci.yml", ".github/workflows/**", true),
            ("src/app.test.tsx", "**/*.{test,spec}.*", true),
            ("src/app.tsx", "**/*.{test,spec}.*", false),
            ("a1.ts", "a?.ts", true),
            ("ab.ts", "a[!b].ts", false),
            ("ac.ts", "a[!b].ts", true),
            ("src\\win\\path.ts", "src/**", true),
            ("./src/a.ts", "src/a.ts", true),
            ("docs/x/y.md", "docs/", true),
            ("src/domain/order.ts", "src/{domain,core}/**", true),
            ("src/infra/db.ts", "src/{domain,core}/**", false),
        ];
        for (path, pat, want) in cases {
            assert_eq!(match_glob(path, pat), want, "{path} ~ {pat}");
        }
    }

    #[test]
    fn normalize() {
        assert_eq!(normalize_path("./a/../tsconfig.json").as_deref(), Some("tsconfig.json"));
        assert_eq!(normalize_path(".\\.github\\workflows\\x.yml").as_deref(), Some(".github/workflows/x.yml"));
        assert_eq!(normalize_path("../outside.txt"), None);
        assert_eq!(normalize_path("C:/repo/x").as_deref(), Some("repo/x"));
        assert_eq!(normalize_path("/").as_deref(), Some(""));
    }

    #[test]
    fn prefixes_and_samples() {
        assert_eq!(literal_prefix("tools/evaluator/**"), vec!["tools", "evaluator"]);
        assert!(literal_prefix("**/evaluator/**").is_empty());
        assert_eq!(sample_path("tsconfig*.json"), "tsconfig.json");
        assert_eq!(sample_path(".github/workflows/**"), ".github/workflows");
    }

    #[test]
    fn case_insensitive_set() {
        let s = GlobSet::new(["tsconfig*.json", "bench/**"], true);
        assert!(s.matches_operand("TSCONFIG.JSON").is_some());
        assert!(s.matches_operand("bench").is_some());
        assert!(s.matches_operand("benchmark").is_none());
    }
}
