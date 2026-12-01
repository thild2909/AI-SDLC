//! Language/file classification and light lexical helpers shared by detectors.
use crate::glob::GlobSet;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Lang {
    Js,
    Ts,
    Py,
    Php,
    Go,
    Java,
    Kotlin,
    CSharp,
    Ruby,
    Rust,
    Other,
}

pub fn lang_of(path: &str) -> Lang {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "js" | "mjs" | "cjs" | "jsx" | "vue" | "svelte" => Lang::Js,
        "ts" | "tsx" | "mts" | "cts" => Lang::Ts,
        "py" => Lang::Py,
        "php" => Lang::Php,
        "go" => Lang::Go,
        "java" => Lang::Java,
        "kt" | "kts" => Lang::Kotlin,
        "cs" => Lang::CSharp,
        "rb" => Lang::Ruby,
        "rs" => Lang::Rust,
        _ => Lang::Other,
    }
}

pub fn is_code_file(path: &str) -> bool {
    lang_of(path) != Lang::Other
}

pub const DEFAULT_TEST_PATTERNS: &[&str] = &[
    "**/*.{test,spec}.*", "**/__tests__/**", "**/test/**", "**/tests/**", "**/spec/**", "**/*_test.go",
    "**/test_*.py", "**/*_test.py", "**/*Test.{php,java,kt,cs}", "**/*Tests.{cs,java}", "**/*_spec.rb",
];

pub static TEST_SET: LazyLock<GlobSet> = LazyLock::new(|| GlobSet::new(DEFAULT_TEST_PATTERNS, false));
pub static SNAPSHOT_SET: LazyLock<GlobSet> = LazyLock::new(|| GlobSet::new(["**/__snapshots__/**", "*.snap"], false));

pub fn is_test_file(path: &str) -> bool {
    TEST_SET.is_match(path)
}

pub fn is_snapshot_file(path: &str) -> bool {
    SNAPSHOT_SET.is_match(path)
}

fn hash_comment(lang: Lang) -> bool {
    matches!(lang, Lang::Py | Lang::Ruby)
}

/// Remove string literal contents and comments from one line (best effort, line-local); quotes kept empty.
pub fn strip_code(line: &str, lang: Lang) -> String {
    strip(line, lang, false)
}

/// Remove comments but keep strings.
pub fn strip_comments(line: &str, lang: Lang) -> String {
    strip(line, lang, true)
}

fn strip(line: &str, lang: Lang, keep_strings: bool) -> String {
    let c: Vec<char> = line.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < c.len() {
        let ch = c[i];
        if ch == '"' || ch == '\'' || ch == '`' {
            // Rust lifetimes / char literals: `'a` without closing quote → keep going as code
            let q = ch;
            let mut j = i + 1;
            while j < c.len() && c[j] != q {
                if c[j] == '\\' {
                    j += 1;
                }
                j += 1;
            }
            if keep_strings {
                out.extend(&c[i..(j + 1).min(c.len())]);
            } else {
                out.push(q);
                out.push(q);
            }
            i = j + 1;
            continue;
        }
        if ch == '/' && c.get(i + 1) == Some(&'/') && !hash_comment(lang) {
            break;
        }
        if ch == '/' && c.get(i + 1) == Some(&'*') {
            let rest: String = c[i + 2..].iter().collect();
            match rest.find("*/") {
                Some(end) => {
                    i += 2 + rest[..end].chars().count() + 2;
                    continue;
                }
                None => break,
            }
        }
        if ch == '#' && (hash_comment(lang) || lang == Lang::Php) {
            if lang == Lang::Php && c.get(i + 1) == Some(&'[') {
                out.push(ch);
                i += 1;
                continue;
            }
            break;
        }
        out.push(ch);
        i += 1;
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub t: String,
    pub line: u32,
}

static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|===|!==|=>|==|!=|<=|>=|&&|\|\||\?\?|[^\s\w]"#).expect("static regex")
});

/// Tokenize code; string/number literals normalised (Type-2 clone tolerance), comments removed.
pub fn tokenize_lines(lines: &[(u32, String)], lang: Lang) -> Vec<Token> {
    let mut out = Vec::new();
    for (n, text) in lines {
        let code = strip_comments(text, lang);
        for m in TOKEN_RE.find_iter(&code) {
            let s = m.as_str();
            let t = if s.starts_with(['"', '\'', '`']) {
                "$STR".to_string()
            } else if s.as_bytes()[0].is_ascii_digit() {
                "$NUM".to_string()
            } else {
                s.to_string()
            };
            out.push(Token { t, line: *n });
        }
    }
    out
}

pub fn snippet(s: &str, n: usize) -> String {
    let t = s.trim();
    if t.chars().count() > n {
        format!("{}…", t.chars().take(n - 1).collect::<String>())
    } else {
        t.to_string()
    }
}
