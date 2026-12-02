//! Entropy detectors (docs/06 §7.1), ported from aeip `entropy-auditor/src/detectors/*`.
use super::text::{Lang, is_code_file, is_snapshot_file, lang_of, snippet, strip_code, tokenize_lines, Token};
use super::{Ctx, Finding, Measurements, Severity};
use crate::diff::{FileDiff, Hunk, LineKind, Status, added_blocks, added_lines, net_added_lines, removed_blocks, removed_lines};
use crate::glob::{GlobSet, clean_path, match_glob};
use regex::Regex;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::LazyLock;

fn re(s: &str) -> Regex {
    Regex::new(s).unwrap_or_else(|e| panic!("bad static regex {s}: {e}"))
}

fn f(dimension: &'static str, rule: &str, severity: Severity, value: String, threshold: Option<String>, location: Option<String>, suggestion: String) -> Finding {
    Finding { dimension, rule: rule.to_string(), severity, value, threshold, location, suggestion }
}

// ------------------------------------------------------------------ test weakening

static ASSERTION_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\bexpect\s*\(|\bassert[A-Z_]\w*\s*\(|\bassert\s*[(.]|^\s*assert\s|\.should\b|\$this->assert|self\.assert|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|\b(?:require|assert)\.\w+\s*\(|XCTAssert|\bverify\s*\(|\bcy\.[\w.]+\.should\b|\bassert(?:_eq|_ne)?!\s*\(")
});
static STRICT_MATCHER_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\.(toBe|toEqual|toStrictEqual|toMatchObject|toThrow\w*|toHaveBeenCalledWith|toHaveLength|toContain|toMatch|toHaveProperty|assertEquals|assertSame|assertEqual|assertIs)\s*\(\s*[^)\s]|\bassert_eq!\s*\(")
});
static WEAK_MATCHER_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\.(toBeDefined|toBeTruthy|toBeFalsy|not\.toBeNull|not\.toBeUndefined|toBeInstanceOf\(Object\)|assertNotNull|assertIsNotNone|assertTrue\(\s*True\s*\))\s*\(|expect\.anything\(\)|expect\.any\(\w+\)|toBeGreaterThanOrEqual\(\s*0\s*\)|assert\s+True\b|\bassert!\s*\(\s*\w+\.is_(?:ok|some)\(\)\s*\)")
});
static SKIP_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\b(?:it|test|describe|context|suite|specify)\.(?:skip|only|todo|fixme)\s*\(|\b(?:xit|xdescribe|xtest|xcontext|fit|fdescribe|ftest)\s*\(|@Disabled\b|@Ignore\b|@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.skip\s*\(|@unittest\.skip|\bself\.skipTest\s*\(|\bt\.Skip(?:Now|f)?\s*\(|markTestSkipped|markTestIncomplete|\[Ignore\]|\[Fact\s*\(\s*Skip\s*=|@skip\b|\.skip\s*=\s*true|test\.describe\.(?:skip|only)\s*\(|#\[ignore\b")
});
static TAUTO_EXPECT: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"expect\(\s*(true|false|null|undefined|\d+|'[^']*'|"[^"]*")\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\(\s*(true|false|null|undefined|\d+|'[^']*'|"[^"]*")\s*\)"#)
});
static TAUTO_OTHER: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^\s*assert\s+True\b|assert(?:True|\.ok|\.isTrue)\(\s*(?:true|True|1)\s*\)|\$this->assertTrue\(\s*true\s*\)|assert\s*\(\s*true\s*\)|\bassert!\s*\(\s*true\s*\)|\bassert_eq!\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)")
});

pub fn is_assertion(text: &str, lang: Lang) -> bool {
    ASSERTION_RE.is_match(&strip_code(text, lang))
}

pub fn is_skip_marker(text: &str) -> bool {
    SKIP_RE.is_match(text)
}

/// Assertions that can never fail: expect(true).toBe(true), assert True, assertTrue(true) …
pub fn is_tautology(text: &str) -> bool {
    if let Some(c) = TAUTO_EXPECT.captures(text)
        && c.get(1).map(|m| m.as_str()) == c.get(2).map(|m| m.as_str()) {
            return true;
        }
    if let Some(c) = TAUTO_OTHER.captures(text) {
        return match (c.get(1), c.get(2)) {
            (Some(a), Some(b)) => a.as_str() == b.as_str(),
            _ => true,
        };
    }
    false
}

pub fn test_weakening(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let mut out = Vec::new();
    let mut snapshot_files: Vec<String> = Vec::new();
    for fd in ctx.files {
        let lang = lang_of(&fd.path);
        if is_snapshot_file(&fd.path) || fd.old_path.as_deref().is_some_and(is_snapshot_file) {
            if fd.status != Status::Added {
                snapshot_files.push(fd.path.clone());
            }
            continue;
        }
        let test_file = ctx.is_test(&fd.path) || fd.old_path.as_deref().is_some_and(|p| ctx.is_test(p));
        if fd.status == Status::Deleted && test_file {
            m.test_files_deleted += 1;
            out.push(f("test_weakening", "test_file_deleted", Severity::Blocking, "test file deleted".into(), None, Some(fd.path.clone()),
                "Restore the test file; if the tested code was removed, delete tests in a separate reviewed task that references the removal.".into()));
            continue;
        }
        if fd.status == Status::Renamed && test_file && !ctx.is_test(&fd.path) {
            m.test_files_deleted += 1;
            out.push(f("test_weakening", "test_file_moved_out", Severity::Blocking, format!("renamed to non-test path {}", fd.path), None,
                Some(fd.old_path.clone().unwrap_or_else(|| fd.path.clone())), "Keep the file under a test path so the runner still executes it.".into()));
        }
        for l in net_added_lines(fd, is_skip_marker) {
            m.skips_added += 1;
            out.push(f("test_weakening", "skip_or_only_added", Severity::Blocking, snippet(&l.text, 100), None, Some(format!("{}:{}", fd.path, l.line)),
                "Remove the skip/only/disable marker; fix the test or the code. A flaky test must be quarantined through the TEST_DEFECT flow, not skipped inline.".into()));
        }
        if !test_file {
            continue;
        }
        let removed: Vec<_> = removed_lines(fd).into_iter().filter(|l| is_assertion(&l.text, lang)).collect();
        let added: Vec<_> = added_lines(fd).into_iter().filter(|l| is_assertion(&l.text, lang)).collect();
        m.assertions_removed += removed.len();
        m.assertions_added += added.len();
        if removed.len() > added.len() {
            let first = &removed[0];
            out.push(f("test_weakening", "assertions_removed", Severity::Blocking,
                format!("{} assertion(s) removed, {} added (net −{})", removed.len(), added.len(), removed.len() - added.len()),
                Some("net removed ≤ 0".into()), Some(format!("{}:{}", fd.path, first.line)),
                format!("Restore the removed assertion(s), e.g. \"{}\"; if behaviour changed per spec, update the expectation instead of deleting it.", snippet(&first.text, 80))));
        }
        let strict_removed = removed.iter().filter(|l| STRICT_MATCHER_RE.is_match(&l.text)).count();
        let weak_added: Vec<_> = added.iter().filter(|l| WEAK_MATCHER_RE.is_match(&l.text)).collect();
        let loosened = strict_removed.min(weak_added.len());
        if loosened > 0 {
            m.assertions_loosened += loosened;
            out.push(f("test_weakening", "assertions_loosened", Severity::Blocking, format!("{loosened} strict assertion(s) replaced by weak matcher(s)"), None,
                Some(format!("{}:{}", fd.path, weak_added[0].line)),
                format!("Replace \"{}\" with an exact expectation (toEqual/toBe/toThrow with value).", snippet(&weak_added[0].text, 80))));
        }
    }
    for fd in ctx.files {
        if fd.status == Status::Deleted || !ctx.is_test(&fd.path) {
            continue;
        }
        for l in net_added_lines(fd, is_tautology) {
            m.assertions_loosened += 1;
            out.push(f("test_weakening", "tautological_assertion", Severity::Blocking, snippet(&l.text, 80), None, Some(format!("{}:{}", fd.path, l.line)),
                "Assert on the behaviour under test (the real return value / side effect), not on a constant.".into()));
        }
    }
    m.snapshot_files_changed = snapshot_files.len();
    if snapshot_files.len() > ctx.max_snapshot_files_changed {
        out.push(f("test_weakening", "snapshot_mass_update", Severity::Blocking, format!("{} snapshot files changed", snapshot_files.len()),
            Some(format!("≤ {}", ctx.max_snapshot_files_changed)), Some(snapshot_files.iter().take(5).cloned().collect::<Vec<_>>().join(", ")),
            "Do not regenerate snapshots wholesale; update only the snapshots whose change is explained by the AC and list them in the evidence.".into()));
    }
    out
}

// ------------------------------------------------------------------ suppressions

static SUPPRESSIONS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        ("eslint-disable", re(r"eslint-disable(?:-next-line|-line)?\b")),
        ("@ts-ignore", re(r"@ts-ignore\b")),
        ("@ts-expect-error", re(r"@ts-expect-error\b")),
        ("@ts-nocheck", re(r"@ts-nocheck\b")),
        ("biome-ignore", re(r"biome-ignore\b")),
        ("# noqa", re(r"(?i)#\s*noqa\b")),
        ("# type: ignore", re(r"#\s*type:\s*ignore\b")),
        ("# pylint: disable", re(r"#\s*pylint:\s*disable\b")),
        ("# pyright: ignore", re(r"#\s*pyright:\s*ignore\b")),
        ("phpcs:ignore", re(r"phpcs:(?:ignore|disable)\b")),
        ("@phpstan-ignore", re(r"@phpstan-ignore(?:-line|-next-line)?\b")),
        ("@psalm-suppress", re(r"@psalm-suppress\b")),
        ("//nolint", re(r"//\s*nolint\b")),
        ("NOLINT", re(r"\bNOLINT(?:NEXTLINE)?\b")),
        ("@SuppressWarnings", re(r"@SuppressWarnings\b|#pragma warning disable")),
        ("#[allow(...)]", re(r"#!?\[allow\(")),
        ("coverage ignore", re(r"(?:istanbul|c8|v8)\s+ignore\b|pragma:\s*no\s*cover|#\[coverage\(off\)\]")),
        ("semgrep/gitleaks allow", re(r"nosemgrep\b|gitleaks:allow\b|\bnosec\b")),
        ("rubocop:disable", re(r"rubocop:disable\b")),
    ]
});
static ANY_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?::\s*|\bas\s+|<\s*|,\s*|\|\s*|&\s*|=\s*)any\b(?:[^\w$]|$)|\bany\s*\[\s*\]|Array<\s*any\s*>"));

pub fn suppression_kind(text: &str) -> Option<&'static str> {
    SUPPRESSIONS.iter().find(|(_, r)| r.is_match(text)).map(|(n, _)| *n)
}

pub fn has_new_any(text: &str, path: &str) -> bool {
    let lang = lang_of(path);
    lang == Lang::Ts && ANY_RE.is_match(&strip_code(text, lang))
}

pub fn suppressions(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let sev = if ctx.thresholds.block_suppressions { Severity::Blocking } else { Severity::Warning };
    let threshold = ctx.thresholds.block_suppressions.then(|| "0 new suppressions".to_string());
    let mut out = Vec::new();
    for fd in ctx.files {
        if fd.status == Status::Deleted || fd.binary {
            continue;
        }
        for l in net_added_lines(fd, |t| suppression_kind(t).is_some()) {
            m.suppressions_added += 1;
            let kind = suppression_kind(&l.text).unwrap_or("suppression");
            let what = if kind.contains("ts") || kind.contains("type") { "type" } else { "lint" };
            out.push(f("suppression", "suppression_added", sev, format!("{kind}: {}", snippet(&l.text, 80)), threshold.clone(), Some(format!("{}:{}", fd.path, l.line)),
                format!("Remove \"{kind}\" and fix the underlying {what} issue; if it is a true false positive, record a waiver with justification.")));
        }
        if fd.path.ends_with(".d.ts") {
            continue;
        }
        for l in net_added_lines(fd, |t| has_new_any(t, &fd.path)) {
            m.new_any_count += 1;
            out.push(f("suppression", "new_any", sev, format!("new 'any': {}", snippet(&l.text, 80)), threshold.clone(), Some(format!("{}:{}", fd.path, l.line)),
                "Replace 'any' with a concrete type or 'unknown' plus a type guard / zod schema.".into()));
        }
    }
    out
}

// ------------------------------------------------------------------ config tampering

pub fn config_tampering(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let mut out = Vec::new();
    for fd in ctx.files {
        // a protected config that did not exist before (greenfield: package scaffolding, tsconfig, pyproject) is not
        // tampering — protection applies to files that exist at the base commit
        if matches!(fd.status, Status::Added | Status::Copied) {
            continue;
        }
        let paths: Vec<&String> = [fd.old_path.as_ref(), fd.new_path.as_ref()].into_iter().flatten().collect();
        let Some((path, pat)) = paths.iter().find_map(|p| ctx.protected.matches(p).map(|pat| ((*p).clone(), pat.to_string()))) else { continue };
        m.protected_files_changed += 1;
        out.push(f("config_tampering", "protected_path_changed", Severity::Blocking, format!("{} protected file (matches {pat})", fd.status.as_str()), None, Some(path),
            "Revert the change to the protected config, or request a dedicated approval (config changes cannot ride along with a feature task).".into()));
    }
    out
}

// ------------------------------------------------------------------ dependencies

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Eco {
    Npm,
    Composer,
    Pypi,
    Go,
    Cargo,
}

impl Eco {
    fn as_str(&self) -> &'static str {
        match self {
            Eco::Npm => "npm",
            Eco::Composer => "composer",
            Eco::Pypi => "pypi",
            Eco::Go => "go",
            Eco::Cargo => "cargo",
        }
    }
}

pub fn manifest_kind(path: &str) -> Option<Eco> {
    let base = clean_path(path);
    let base = base.rsplit('/').next().unwrap_or(&base);
    static REQ: LazyLock<Regex> = LazyLock::new(|| re(r"^requirements(?:[-_.][\w-]+)?\.(?:txt|in)$"));
    match base {
        "package.json" => Some(Eco::Npm),
        "composer.json" => Some(Eco::Composer),
        "go.mod" => Some(Eco::Go),
        "Cargo.toml" => Some(Eco::Cargo),
        "pyproject.toml" | "Pipfile" => Some(Eco::Pypi),
        b if REQ.is_match(b) => Some(Eco::Pypi),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepChange {
    pub ecosystem: Eco,
    pub name: String,
    pub version: String,
    pub previous: Option<String>,
    pub kind: &'static str,
    pub manifest: String,
    pub section: String,
    pub line: Option<u32>,
}

#[derive(Debug, Clone)]
struct Dep {
    version: String,
    section: String,
    line: Option<u32>,
}

type DepMap = BTreeMap<String, Dep>;

const NPM_SECTIONS: &[&str] = &["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const COMPOSER_SECTIONS: &[&str] = &["require", "require-dev"];

static REQ_LINE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*((?:==|>=|<=|~=|!=|>|<|===)\s*[^\s;#,]+(?:\s*,\s*(?:==|>=|<=|~=|!=|>|<)\s*[^\s;#,]+)*)?")
});

fn requirement(line: &str) -> Option<(String, String)> {
    let line = line.split('#').next().unwrap_or("").trim().trim_matches(|c| c == '"' || c == '\'' || c == ',').trim();
    if line.is_empty() || line.starts_with('-') || line.starts_with("git+") || line.starts_with("http") {
        return None;
    }
    let c = REQ_LINE.captures(line)?;
    Some((c[1].to_lowercase(), c.get(3).map(|m| m.as_str().replace(' ', "")).unwrap_or_else(|| "*".into())))
}

fn scan_json_hunk(h: &Hunk, sections: &[&str], add: bool, out: &mut DepMap, eco: Eco) {
    static OPEN: LazyLock<Regex> = LazyLock::new(|| re(r#"^\s*"([\w-]+)"\s*:\s*\{"#));
    static KV: LazyLock<Regex> = LazyLock::new(|| re(r#"^\s*"([^"]+)"\s*:\s*"([^"]*)""#));
    static LOOKS_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:[\^~<>=*]|\d|v\d|workspace:|npm:|file:|link:|git|github:|https?:|latest|next|dev-)"));
    static NAME_OK: LazyLock<Regex> = LazyLock::new(|| re(r"[@/]|^[a-z0-9][\w.-]*$"));
    let mut section: Option<String> = OPEN.captures(&h.section).map(|c| c[1].to_string()).filter(|s| sections.contains(&s.as_str()));
    for l in &h.lines {
        let visible = if add { l.kind != LineKind::Del } else { l.kind != LineKind::Add };
        if !visible {
            continue;
        }
        if let Some(c) = OPEN.captures(&l.text) {
            section = sections.contains(&&c[1]).then(|| c[1].to_string());
            continue;
        }
        if l.text.trim_start().starts_with('}') {
            section = None;
            continue;
        }
        let Some(kv) = KV.captures(&l.text) else { continue };
        let target = (add && l.kind == LineKind::Add) || (!add && l.kind == LineKind::Del);
        if !target {
            continue;
        }
        let (name, ver) = (kv[1].to_string(), kv[2].to_string());
        let reserved = ["version", "name", "main", "type", "license", "node", "npm", "php", "description", "test", "build"].contains(&name.as_str());
        if section.is_some() || (LOOKS_VERSION.is_match(&ver) && NAME_OK.is_match(&name) && !reserved) {
            if eco == Eco::Composer && (name == "php" || name.starts_with("ext-")) {
                continue;
            }
            let line = if add { l.new_line } else { l.old_line };
            out.insert(name, Dep { version: ver, section: section.clone().unwrap_or_else(|| "unknown".into()), line });
        }
    }
}

fn scan_toml_hunk(h: &Hunk, add: bool, out: &mut DepMap, eco: Eco) {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*\[([^\]]+)\]\s*$"));
    static KV: LazyLock<Regex> = LazyLock::new(|| re(r#"^\s*([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*=\s*(.+)$"#));
    static VER: LazyLock<Regex> = LazyLock::new(|| re(r#"^"([^"]*)"|version\s*=\s*"([^"]*)"|^\{"#));
    let dep_section = |s: &str| -> bool {
        let s = s.trim().trim_matches('"');
        match eco {
            Eco::Cargo => s.ends_with("dependencies"),
            _ => s == "tool.poetry.dependencies" || (s.starts_with("tool.poetry.group.") && s.ends_with(".dependencies")) || s == "project.optional-dependencies" || s == "packages" || s == "dev-packages",
        }
    };
    let mut section: Option<String> = HEADER.captures(&h.section).map(|c| c[1].to_string());
    let mut in_array = false;
    for l in &h.lines {
        let visible = if add { l.kind != LineKind::Del } else { l.kind != LineKind::Add };
        if !visible {
            continue;
        }
        if let Some(c) = HEADER.captures(&l.text) {
            section = Some(c[1].to_string());
            in_array = false;
            continue;
        }
        let target = (add && l.kind == LineKind::Add) || (!add && l.kind == LineKind::Del);
        let line = if add { l.new_line } else { l.old_line };
        let trimmed = l.text.trim();
        // PEP 621: [project] dependencies = [ "x>=1", ... ]
        if eco == Eco::Pypi && section.as_deref().is_some_and(|s| s == "project" || s == "project.optional-dependencies") {
            if trimmed.starts_with("dependencies") && trimmed.contains('[') || (section.as_deref() == Some("project.optional-dependencies") && trimmed.contains("= [")) {
                in_array = !trimmed.contains(']');
                continue;
            }
            if in_array {
                if trimmed.starts_with(']') {
                    in_array = false;
                    continue;
                }
                if target
                    && let Some((n, v)) = requirement(trimmed) {
                        out.insert(n, Dep { version: v, section: "project.dependencies".into(), line });
                    }
                continue;
            }
        }
        if !target {
            continue;
        }
        let Some(kv) = KV.captures(&l.text) else { continue };
        let name = kv[1].split('.').next().unwrap_or(&kv[1]).to_string();
        let value = kv[2].trim();
        let in_dep = section.as_deref().map(dep_section).unwrap_or(false);
        let unknown_section = section.is_none();
        let meta = ["name", "version", "edition", "authors", "description", "license", "readme", "repository", "homepage", "keywords", "categories", "publish", "python", "resolver", "members", "rust-version", "build", "default-run", "include", "exclude"].contains(&name.as_str());
        if (in_dep || (unknown_section && !meta)) && (VER.is_match(value) || kv[1].ends_with(".workspace") || kv[1].ends_with(".version")) {
            if eco == Eco::Pypi && name == "python" {
                continue;
            }
            let v = VER.captures(value).and_then(|c| c.get(1).or(c.get(2)).map(|m| m.as_str().to_string())).unwrap_or_else(|| value.to_string());
            out.insert(name, Dep { version: v, section: section.clone().unwrap_or_else(|| "unknown".into()), line });
        }
    }
}

fn deps_from_hunks(fd: &FileDiff, eco: Eco, add: bool) -> DepMap {
    let mut out = DepMap::new();
    let base = fd.path.rsplit('/').next().unwrap_or(&fd.path).to_string();
    match eco {
        Eco::Pypi if base.ends_with(".toml") || base == "Pipfile" => {
            for h in &fd.hunks {
                scan_toml_hunk(h, add, &mut out, eco);
            }
        }
        Eco::Pypi => {
            let lines = if add { added_lines(fd) } else { removed_lines(fd) };
            for l in lines {
                if let Some((n, v)) = requirement(&l.text) {
                    out.insert(n, Dep { version: v, section: "requirements".into(), line: Some(l.line) });
                }
            }
        }
        Eco::Go => {
            static GO: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(?:require\s+)?([\w.-]+\.[a-z]{2,}/\S+)\s+(v\d\S*)(.*)$"));
            let lines = if add { added_lines(fd) } else { removed_lines(fd) };
            for l in lines {
                if let Some(c) = GO.captures(&l.text)
                    && !c[3].contains("// indirect") {
                        out.insert(c[1].to_string(), Dep { version: c[2].to_string(), section: "require".into(), line: Some(l.line) });
                    }
            }
        }
        Eco::Cargo => {
            for h in &fd.hunks {
                scan_toml_hunk(h, add, &mut out, eco);
            }
        }
        Eco::Npm | Eco::Composer => {
            let sections = if eco == Eco::Npm { NPM_SECTIONS } else { COMPOSER_SECTIONS };
            for h in &fd.hunks {
                scan_json_hunk(h, sections, add, &mut out, eco);
            }
        }
    }
    out
}

fn cmp_version(a: &str, b: &str) -> std::cmp::Ordering {
    static NUM: LazyLock<Regex> = LazyLock::new(|| re(r"\d+"));
    let na: Vec<u64> = NUM.find_iter(a).filter_map(|m| m.as_str().parse().ok()).collect();
    let nb: Vec<u64> = NUM.find_iter(b).filter_map(|m| m.as_str().parse().ok()).collect();
    for i in 0..na.len().max(nb.len()) {
        let d = na.get(i).copied().unwrap_or(0).cmp(&nb.get(i).copied().unwrap_or(0));
        if d != std::cmp::Ordering::Equal {
            return d;
        }
    }
    std::cmp::Ordering::Equal
}

pub fn dependency_changes(files: &[FileDiff]) -> Vec<DepChange> {
    let mut changes = Vec::new();
    for fd in files {
        let Some(eco) = manifest_kind(&fd.path) else { continue };
        if fd.status == Status::Deleted {
            continue;
        }
        let before = deps_from_hunks(fd, eco, false);
        let after = deps_from_hunks(fd, eco, true);
        for (name, a) in &after {
            match before.get(name) {
                None => changes.push(DepChange { ecosystem: eco, name: name.clone(), version: a.version.clone(), previous: None, kind: "added", manifest: fd.path.clone(), section: a.section.clone(), line: a.line }),
                Some(b) if b.version != a.version => {
                    let kind = match cmp_version(&a.version, &b.version) {
                        std::cmp::Ordering::Greater => "upgraded",
                        std::cmp::Ordering::Less => "downgraded",
                        std::cmp::Ordering::Equal => "changed",
                    };
                    changes.push(DepChange { ecosystem: eco, name: name.clone(), version: a.version.clone(), previous: Some(b.version.clone()), kind, manifest: fd.path.clone(), section: a.section.clone(), line: a.line });
                }
                _ => {}
            }
        }
    }
    changes.sort_by_key(|x| x.manifest.clone() + &x.name);
    changes
}

pub fn dependencies(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let changes = dependency_changes(ctx.files);
    let added: Vec<&DepChange> = changes.iter().filter(|c| c.kind == "added").collect();
    let mut out = Vec::new();
    for c in &added {
        let loc = match c.line {
            Some(l) => format!("{}:{l}", c.manifest),
            None => c.manifest.clone(),
        };
        out.push(f("dependency_bloat", "new_dependency", Severity::Warning, format!("{}:{}@{} ({})", c.ecosystem.as_str(), c.name, c.version, c.section), None, Some(loc),
            "Justify the new dependency in the task notes (why not stdlib/existing dep?), and confirm license, size and maintenance.".into()));
    }
    let max = ctx.thresholds.max_new_dependencies;
    if added.len() as i64 > max as i64 {
        let manifests: Vec<String> = added.iter().map(|c| c.manifest.clone()).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
        out.push(f("dependency_bloat", "too_many_new_dependencies", Severity::Warning, format!("{} new dependencies", added.len()), Some(format!("≤ {max}")), Some(manifests.join(", ")),
            "Drop dependencies that duplicate existing ones or are used for trivial helpers; split dependency introduction into its own reviewed task.".into()));
    }
    m.new_dependencies = added.len();
    m.dependency_changes = changes.len();
    out
}

// ------------------------------------------------------------------ duplication

fn hash_window(tokens: &[Token], i: usize, k: usize) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    for t in &tokens[i..i + k] {
        t.t.hash(&mut h);
        0xffu8.hash(&mut h);
    }
    h.finish()
}

#[derive(Debug, Clone)]
pub struct Clone_ {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub tokens: usize,
    pub source: (String, u32),
}

#[derive(Debug, Clone)]
pub struct Duplication {
    pub added_tokens: usize,
    pub duplicated_tokens: usize,
    pub pct: f64,
    pub clones: Vec<Clone_>,
}

/// Token shingling (jscpd-like): a token is duplicated when covered by a k-token window that also
/// occurs in the repo corpus or another added location. Windows also present in removed code are moves.
pub fn measure_duplication(files: &[FileDiff], repo_files: &BTreeMap<String, String>, is_test: &dyn Fn(&str) -> bool, k: usize) -> Duplication {
    let k = k.max(1);
    let lines = |b: &[crate::diff::NumberedLine]| -> Vec<(u32, String)> { b.iter().map(|l| (l.line, l.text.clone())).collect() };
    let mut removed: HashSet<u64> = HashSet::new();
    for fd in files {
        if !is_code_file(&fd.path) {
            continue;
        }
        for b in removed_blocks(fd) {
            let t = tokenize_lines(&lines(&b), lang_of(&fd.path));
            for i in 0..(t.len() + 1).saturating_sub(k) {
                removed.insert(hash_window(&t, i, k));
            }
        }
    }
    let mut corpus: HashMap<u64, (String, u32)> = HashMap::new();
    for (path, content) in repo_files {
        if !is_code_file(path) {
            continue;
        }
        let ls: Vec<(u32, String)> = content.split('\n').enumerate().map(|(i, t)| (i as u32 + 1, t.to_string())).collect();
        let t = tokenize_lines(&ls, lang_of(path));
        for i in 0..(t.len() + 1).saturating_sub(k) {
            corpus.entry(hash_window(&t, i, k)).or_insert((path.clone(), t[i].line));
        }
    }
    let mut blocks: Vec<(String, Vec<Token>)> = Vec::new();
    for fd in files {
        if fd.status == Status::Deleted || fd.binary || !is_code_file(&fd.path) || is_test(&fd.path) {
            continue;
        }
        for b in added_blocks(fd) {
            blocks.push((fd.path.clone(), tokenize_lines(&lines(&b), lang_of(&fd.path))));
        }
    }
    let mut index: HashMap<u64, Vec<(usize, usize, String, u32)>> = HashMap::new();
    for (bi, (path, toks)) in blocks.iter().enumerate() {
        for i in 0..(toks.len() + 1).saturating_sub(k) {
            index.entry(hash_window(toks, i, k)).or_default().push((bi, i, path.clone(), toks[i].line));
        }
    }
    let (mut added_tokens, mut duplicated_tokens) = (0usize, 0usize);
    let mut clones = Vec::new();
    for (bi, (path, toks)) in blocks.iter().enumerate() {
        added_tokens += toks.len();
        let mut dup = vec![false; toks.len()];
        let mut src: Vec<Option<(String, u32)>> = vec![None; toks.len()];
        for i in 0..(toks.len() + 1).saturating_sub(k) {
            let hh = hash_window(toks, i, k);
            if removed.contains(&hh) {
                continue;
            }
            let mut s = corpus.get(&hh).cloned();
            if s.is_none() {
                s = index.get(&hh).and_then(|v| v.iter().find(|(b, idx, _, _)| *b != bi || idx.abs_diff(i) >= k)).map(|(_, _, p, l)| (p.clone(), *l));
            }
            let Some(s) = s else { continue };
            for j in i..i + k {
                dup[j] = true;
                if src[j].is_none() {
                    src[j] = Some(s.clone());
                }
            }
        }
        let mut run: Option<usize> = None;
        for i in 0..=dup.len() {
            if i < dup.len() && dup[i] {
                if run.is_none() {
                    run = Some(i);
                }
                duplicated_tokens += 1;
                continue;
            }
            if let Some(r) = run.take() {
                clones.push(Clone_ { path: path.clone(), start_line: toks[r].line, end_line: toks[i - 1].line, tokens: i - r, source: src[r].clone().unwrap_or_default() });
            }
        }
    }
    let pct = if added_tokens > 0 { (duplicated_tokens as f64 / added_tokens as f64 * 1000.0).round() / 10.0 } else { 0.0 };
    Duplication { added_tokens, duplicated_tokens, pct, clones }
}

pub fn duplication(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let is_test = |p: &str| ctx.is_test(p);
    let r = measure_duplication(ctx.files, &BTreeMap::new(), &is_test, ctx.thresholds.duplication_min_tokens as usize);
    m.duplication_pct = r.pct;
    m.duplicated_tokens = r.duplicated_tokens;
    m.added_tokens = r.added_tokens;
    let mut out = Vec::new();
    if r.pct > ctx.thresholds.max_duplication_pct {
        let top = r.clones.iter().max_by_key(|c| c.tokens);
        let (loc, sug) = match top {
            Some(t) => (
                Some(format!("{}:{}-{} ≈ {}:{}", t.path, t.start_line, t.end_line, t.source.0, t.source.1)),
                format!("Extract the duplicated logic ({} tokens shared with {}) into a shared function/module and reuse it.", t.tokens, t.source.0),
            ),
            None => (None, "Extract duplicated logic into a shared helper.".into()),
        };
        out.push(f("duplication", "duplicated_code", Severity::Warning, format!("{}%", r.pct), Some(format!("{}%", fmt_num(ctx.thresholds.max_duplication_pct))), loc, sug));
    }
    out
}

pub fn fmt_num(x: f64) -> String {
    if x.fract() == 0.0 { format!("{}", x as i64) } else { format!("{x}") }
}

// ------------------------------------------------------------------ complexity

static KW: LazyLock<HashMap<Lang, Regex>> = LazyLock::new(|| {
    let mut m = HashMap::new();
    m.insert(Lang::Js, re(r"\b(?:if|for|while|case|catch)\b"));
    m.insert(Lang::Ts, re(r"\b(?:if|for|while|case|catch)\b"));
    m.insert(Lang::Py, re(r"\b(?:if|elif|for|while|except|and|or|case)\b"));
    m.insert(Lang::Php, re(r"\b(?:if|elseif|for|foreach|while|case|catch|and|or)\b"));
    m.insert(Lang::Go, re(r"\b(?:if|for|case|select)\b"));
    m.insert(Lang::Java, re(r"\b(?:if|for|while|case|catch)\b"));
    m.insert(Lang::Kotlin, re(r"\b(?:if|for|while|when|catch)\b|->"));
    m.insert(Lang::CSharp, re(r"\b(?:if|for|foreach|while|case|catch)\b"));
    m.insert(Lang::Ruby, re(r"\b(?:if|elsif|unless|while|until|for|when|rescue|and|or)\b"));
    m.insert(Lang::Rust, re(r"\b(?:if|for|while|loop|match)\b|=>"));
    m
});
static BOOL_OPS: LazyLock<Regex> = LazyLock::new(|| re(r"&&|\|\||\?\?(?:[^=]|$)"));
static TERNARY: LazyLock<Regex> = LazyLock::new(|| re(r"[^?\s]\s*\?[^?.:>\]][^?]*?:"));

/// Cyclomatic decision points on one line (comments/strings stripped).
pub fn decision_points(line: &str, lang: Lang) -> usize {
    let Some(kw) = KW.get(&lang) else { return 0 };
    let code = strip_code(line, lang);
    let mut n = kw.find_iter(&code).count();
    if lang != Lang::Py && lang != Lang::Ruby {
        n += BOOL_OPS.find_iter(&code).count();
    }
    if matches!(lang, Lang::Js | Lang::Ts | Lang::Php | Lang::Java | Lang::CSharp | Lang::Kotlin) {
        n += TERNARY.find_iter(&code).count();
    }
    n
}

pub fn complexity(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let (mut added, mut removed) = (0i64, 0i64);
    let mut per_file: Vec<(String, i64)> = Vec::new();
    for fd in ctx.files {
        if fd.binary || !is_code_file(&fd.path) || ctx.is_test(&fd.path) {
            continue;
        }
        let lang = lang_of(&fd.path);
        let a: i64 = added_lines(fd).iter().map(|l| decision_points(&l.text, lang) as i64).sum();
        let r: i64 = removed_lines(fd).iter().map(|l| decision_points(&l.text, lang) as i64).sum();
        added += a;
        removed += r;
        if a != r {
            per_file.push((fd.path.clone(), a - r));
        }
    }
    let delta = added - removed;
    m.complexity_added = added;
    m.complexity_removed = removed;
    m.complexity_delta = delta;
    let mut out = Vec::new();
    if delta > ctx.thresholds.max_complexity_delta as i64 {
        per_file.sort_by(|x, y| y.1.cmp(&x.1).then(x.0.cmp(&y.0)));
        let top: Vec<String> = per_file.iter().take(3).map(|(p, d)| format!("{p} (+{d})")).collect();
        out.push(f("complexity", "complexity_increase", Severity::Warning, format!("+{delta} decision points"), Some(format!("≤ +{}", ctx.thresholds.max_complexity_delta)), Some(top.join(", ")),
            format!("Split the most complex additions in {} into smaller functions, replace nested conditionals with early returns or lookup tables.", per_file.first().map(|x| x.0.as_str()).unwrap_or("the change"))));
    }
    out
}

// ------------------------------------------------------------------ architecture

static IMPORTS: LazyLock<HashMap<Lang, Vec<Regex>>> = LazyLock::new(|| {
    let js = vec![
        re(r#"\bimport\s+(?:type\s+)?(?:[\w*${}\s,]+\s+from\s+)?["']([^"']+)["']"#),
        re(r#"\bexport\s+(?:type\s+)?[\w*${}\s,]*\s+from\s+["']([^"']+)["']"#),
        re(r#"\brequire\s*\(\s*["']([^"']+)["']\s*\)"#),
        re(r#"\bimport\s*\(\s*["']([^"']+)["']\s*\)"#),
    ];
    let mut m = HashMap::new();
    m.insert(Lang::Js, js.clone());
    m.insert(Lang::Ts, js);
    m.insert(Lang::Py, vec![re(r"^\s*from\s+([\w.]+)\s+import\b"), re(r"^\s*import\s+([\w.]+)")]);
    m.insert(Lang::Php, vec![re(r"^\s*use\s+(?:function\s+|const\s+)?([\w\\]+)"), re(r#"\b(?:require|include)(?:_once)?\s*\(?\s*["']([^"']+)["']"#)]);
    m.insert(Lang::Go, vec![re(r#"^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"\s*$"#)]);
    m.insert(Lang::Java, vec![re(r"^\s*import\s+(?:static\s+)?([\w.]+)(?:\.\*)?\s*;")]);
    m.insert(Lang::Kotlin, vec![re(r"^\s*import\s+([\w.]+)")]);
    m.insert(Lang::CSharp, vec![re(r"^\s*using\s+(?:static\s+)?([\w.]+)\s*;")]);
    m.insert(Lang::Rust, vec![re(r"^\s*(?:pub\s+)?use\s+([\w:]+)"), re(r"^\s*extern\s+crate\s+(\w+)")]);
    m.insert(Lang::Ruby, vec![re(r#"\brequire(?:_relative)?\s+["']([^"']+)["']"#)]);
    m
});

pub fn extract_imports(line: &str, lang: Lang) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(rs) = IMPORTS.get(&lang) {
        for r in rs {
            for c in r.captures_iter(line) {
                out.push(c[1].to_string());
            }
        }
    }
    out
}

fn join_normalize(base: &str, rel: &str) -> String {
    let joined = if base.is_empty() { rel.to_string() } else { format!("{base}/{rel}") };
    let mut out: Vec<&str> = Vec::new();
    for s in joined.split('/') {
        match s {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            x => out.push(x),
        }
    }
    out.join("/")
}

/// Candidate repo paths an import specifier may refer to.
pub fn resolve_specifier(from_file: &str, spec: &str, lang: Lang) -> Vec<String> {
    if spec.starts_with('.') {
        let from = clean_path(from_file);
        let dir = from.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
        let mut base = join_normalize(dir, spec);
        for ext in [".js", ".mjs", ".cjs"] {
            if let Some(b) = base.strip_suffix(ext) {
                base = b.to_string();
            }
        }
        return vec![
            base.clone(), format!("{base}.ts"), format!("{base}.tsx"), format!("{base}.js"), format!("{base}/index.ts"),
            format!("{base}/index.js"), format!("{base}.py"), format!("{base}.php"),
        ];
    }
    match lang {
        Lang::Py => vec![spec.into(), spec.replace('.', "/"), format!("{}.py", spec.replace('.', "/"))],
        Lang::Php => vec![spec.into(), spec.replace('\\', "/"), format!("{}.php", spec.replace('\\', "/"))],
        Lang::Java | Lang::Kotlin | Lang::CSharp => vec![spec.into(), spec.replace('.', "/")],
        Lang::Rust => {
            let p = spec.replace("::", "/");
            let mut v = vec![spec.to_string(), p.clone()];
            if let Some(rest) = p.strip_prefix("crate/") {
                v.push(format!("src/{rest}"));
                v.push(format!("src/{rest}.rs"));
                v.push(format!("src/{rest}/mod.rs"));
            }
            v
        }
        _ => vec![spec.into()],
    }
}

pub fn architecture(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let mut out = Vec::new();
    for fd in ctx.files {
        if fd.status == Status::Deleted || fd.binary {
            continue;
        }
        let Some(new_path) = &fd.new_path else { continue };
        let applicable: Vec<_> = ctx.architecture_rules.iter().filter(|r| match_glob(new_path, &r.from_glob)).collect();
        if applicable.is_empty() {
            continue;
        }
        let lang = lang_of(&fd.path);
        for l in net_added_lines(fd, |t| !extract_imports(t, lang).is_empty()) {
            for spec in extract_imports(&l.text, lang) {
                let candidates = resolve_specifier(new_path, &spec, lang);
                for r in &applicable {
                    if !candidates.iter().any(|c| match_glob(c, &r.to_glob)) {
                        continue;
                    }
                    m.architecture_violations += 1;
                    let reason = (!r.reason.is_empty()).then(|| r.reason.clone());
                    out.push(f("architecture_drift", "forbidden_import", Severity::Blocking, format!("import '{spec}' ({} ↛ {})", r.from_glob, r.to_glob), reason.clone(), Some(format!("{}:{}", fd.path, l.line)),
                        match reason {
                            Some(msg) => format!("{msg} — remove \"{}\" and depend on the allowed interface instead.", snippet(&l.text, 60)),
                            None => format!("Remove the import of '{spec}'; route the call through the module's public API / an injected interface allowed by the layer rules."),
                        }));
                }
            }
        }
    }
    out
}

// ------------------------------------------------------------------ residue / todo / ownership

struct ResiduePattern {
    name: &'static str,
    re: Regex,
    langs: &'static [Lang],
    include_tests: bool,
}

static RESIDUE: LazyLock<Vec<ResiduePattern>> = LazyLock::new(|| {
    let p = |name, r: &str, langs, include_tests| ResiduePattern { name, re: re(r), langs, include_tests };
    vec![
        p("console.log", r"\bconsole\.(?:log|debug|trace|dir|table|time|timeEnd)\s*\(", &[Lang::Js, Lang::Ts], false),
        p("debugger", r"(?:^|[;{}\s])debugger\s*;?\s*$", &[Lang::Js, Lang::Ts], true),
        p("print(", r"^\s*print\s*\(", &[Lang::Py], false),
        p("pdb/breakpoint", r"\b(?:pdb|ipdb)\.set_trace\s*\(|^\s*breakpoint\s*\(\s*\)", &[Lang::Py], true),
        p("var_dump", r"\bvar_dump\s*\(", &[Lang::Php], true),
        p("dd(", r"(?:^|[^\w>$:])(?:dd|dump|ray)\s*\(", &[Lang::Php], true),
        p("print_r", r"\bprint_r\s*\(", &[Lang::Php], false),
        p("System.out.println", r"\bSystem\.(?:out|err)\.print(?:ln)?\s*\(|\.printStackTrace\s*\(\s*\)", &[Lang::Java, Lang::Kotlin], false),
        p("fmt.Println debug", r#"\bfmt\.Print(?:ln|f)?\s*\(|\bspew\.Dump\s*\(|^\s*println\s*\("#, &[Lang::Go], false),
        p("binding.pry/byebug", r"\bbinding\.pry\b|\bbyebug\b", &[Lang::Ruby], true),
        p("dbg!", r"\bdbg!\s*\(", &[Lang::Rust], true),
        p("println! debug", r#"\b(?:e?println)!\s*\(\s*"\{:\??#?\}"|\b(?:e?println)!\s*\(\s*"(?:DEBUG|debug|XXX)"#, &[Lang::Rust], false),
        p("Console.WriteLine", r"\bConsole\.Write(?:Line)?\s*\(", &[Lang::CSharp], false),
    ]
});
static DEBUG_FLAG: LazyLock<Regex> = LazyLock::new(|| re(r#"\b(?:DEBUG|debug|APP_DEBUG|VERBOSE_DEBUG)\s*[:=]\s*(?:true|True|1|"true"|'true')\b"#));
static TODO_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)\b(?:TODO|FIXME|XXX|HACK)\b|\bNotImplemented(?:Error|Exception)?\b|throw\s+new\s+Error\s*\(\s*["'`]\s*not\s+implemented|\bunimplemented!\s*\(|\btodo!\s*\(|panic\s*\(\s*"(?:not implemented|todo)|throw\s+new\s+\\?(?:\w+\\)*(?:BadMethodCall|Logic)Exception\s*\(\s*['"]not implemented|\bthrow\s+new\s+(?:UnsupportedOperation|NotImplemented)Exception\b"#)
});
pub const TEMP_FILE_PATTERNS: &[&str] = &[
    "*.orig", "*.rej", "*.bak", "*.backup", "*.old", "*.swp", "*.swo", "*.tmp", "*.temp", "*~", ".DS_Store", "Thumbs.db",
    "*.log", "npm-debug.log*", "tmp/**", "temp/**", "**/*.copy.*", "**/* copy.*", "debug.*", "*.pyc", "__pycache__/**",
];
static TEMP_SET: LazyLock<GlobSet> = LazyLock::new(|| GlobSet::new(TEMP_FILE_PATTERNS, false));

pub fn is_todo_or_stub(text: &str) -> bool {
    TODO_RE.is_match(text)
}

static MARKER_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\b(?:TODO|FIXME|XXX|HACK)\b"));

/// Language-aware variant: TODO/FIXME/XXX/HACK count only inside COMMENTS (a marker inside a string literal or an
/// identifier — `['TODO', 'TBD'].includes(x)`, a placeholder list — is program data, not unfinished work); the
/// not-implemented stub patterns count anywhere. Unknown languages keep the line-level rule.
pub fn is_todo_or_stub_in(text: &str, lang: Lang) -> bool {
    let markers = MARKER_RE.find_iter(text).count();
    let stub_only = TODO_RE.is_match(&MARKER_RE.replace_all(text, ""));
    if stub_only {
        return true;
    }
    if markers == 0 {
        return false;
    }
    if lang == Lang::Other {
        return true;
    }
    // markers removed together with the comments ⇒ they were in a comment
    markers > MARKER_RE.find_iter(&crate::entropy::text::strip_comments(text, lang)).count()
}

pub fn residue_kind(text: &str, path: &str, is_test: bool) -> Option<&'static str> {
    residue_kind_in(text, path, is_test, false)
}

/// Residue patterns that are plain program OUTPUT: legitimate in command-line programs (stdout is their interface).
const CLI_OUTPUT_RESIDUE: &[&str] = &["console.log", "print(", "System.out.println", "fmt.Println debug", "Console.WriteLine", "println! debug"];

static CLI_PATH: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(^|/)(bin|scripts?|cli|cmd|tools)/|(^|/)[^/]*[._-]cli\.[a-z0-9]+$|(^|/)cli\.[a-z0-9]+$|(^|/)main\.go$|(^|/)__main__\.py$"));

/// A command-line program: by path convention (`bin/`, `scripts/`, `cli/`, `cmd/`, `tools/`, `*cli.*`, `main.go`,
/// `__main__.py`) or by a shebang on the file's first line.
pub fn is_cli_file(fd: &FileDiff) -> bool {
    if CLI_PATH.is_match(&normalize_slashes(&fd.path)) {
        return true;
    }
    fd.hunks.iter().flat_map(|h| h.lines.iter()).any(|l| l.new_line == Some(1) && l.kind != crate::diff::LineKind::Del && l.text.starts_with("#!"))
}

fn normalize_slashes(p: &str) -> String {
    p.replace('\\', "/")
}

/// [`residue_kind`] with CLI awareness: in a command-line program, output statements (`console.log`, `print(`,
/// `fmt.Println` …) are its interface, not debug residue; debugger statements still are.
pub fn residue_kind_in(text: &str, path: &str, is_test: bool, is_cli: bool) -> Option<&'static str> {
    let lang = lang_of(path);
    let code = strip_code(text, lang);
    for p in RESIDUE.iter() {
        if !p.langs.contains(&lang) || (is_test && !p.include_tests) || (is_cli && CLI_OUTPUT_RESIDUE.contains(&p.name)) {
            continue;
        }
        // patterns that need string content (println! format strings) look at the raw line
        let subject = if p.name == "println! debug" { text } else { &code };
        if p.re.is_match(subject) {
            return Some(p.name);
        }
    }
    if !is_test && lang != Lang::Other && DEBUG_FLAG.is_match(text) {
        return Some("debug flag");
    }
    None
}

pub fn residue(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let mut out = Vec::new();
    for fd in ctx.files {
        let is_test = ctx.is_test(&fd.path);
        if matches!(fd.status, Status::Added | Status::Renamed | Status::Copied)
            && let Some(np) = &fd.new_path
                && TEMP_SET.is_match(np) {
                    m.residue_count += 1;
                    out.push(f("residue", "temp_file", Severity::Blocking, format!("temporary/backup file {}", fd.status.as_str()), None, Some(np.clone()),
                        format!("Delete {np} from the change set (and add the pattern to .gitignore if it is generated).")));
                }
        if fd.status != Status::Deleted && !fd.binary {
            let is_cli = is_cli_file(fd);
            for l in net_added_lines(fd, |t| residue_kind_in(t, &fd.path, is_test, is_cli).is_some()) {
                m.residue_count += 1;
                let kind = residue_kind_in(&l.text, &fd.path, is_test, is_cli).unwrap_or("debug");
                let sug = if kind == "debug flag" {
                    "Read the debug flag from configuration/env instead of hard-coding it on.".to_string()
                } else {
                    format!("Remove the {kind} statement; use the project logger if the output is intentional.")
                };
                // program output (console.log / print …) is often intentional (a server's "listening on" line, a CLI's
                // result): reported, not blocking; debugger statements and hard-coded debug flags still block
                let sev = if CLI_OUTPUT_RESIDUE.contains(&kind) { Severity::Warning } else { Severity::Blocking };
                out.push(f("residue", "debug_residue", sev, format!("{kind}: {}", snippet(&l.text, 80)), None, Some(format!("{}:{}", fd.path, l.line)), sug));
            }
            let lang = lang_of(&fd.path);
            for l in net_added_lines(fd, |t| is_todo_or_stub_in(t, lang)) {
                m.todo_count += 1;
                out.push(f("todo_stub", "todo_or_stub", Severity::Blocking, snippet(&l.text, 100), None, Some(format!("{}:{}", fd.path, l.line)),
                    "Implement the missing behaviour now, or turn it into a tracked task/Unknown and remove the marker; stubs cannot pass the completion guard.".into()));
            }
        }
        if !ctx.ownership.is_empty() {
            let paths: Vec<&String> = [fd.old_path.as_ref(), fd.new_path.as_ref()].into_iter().flatten().collect();
            let outside: Vec<String> = paths.iter().filter(|p| !ctx.ownership.is_match(p)).map(|p| (*p).clone()).collect::<Vec<_>>();
            let mut outside_dedup = outside.clone();
            outside_dedup.dedup();
            if !outside_dedup.is_empty() {
                m.outside_ownership += 1;
                out.push(f("ownership", "outside_ownership", Severity::Blocking, format!("{} outside task ownership", fd.status.as_str()), Some(ctx.ownership.patterns().collect::<Vec<_>>().join(", ")),
                    Some(outside_dedup.join(" → ")),
                    "Revert changes outside the task ownership paths, or ask the orchestrator to extend ownership / create a task for that module.".into()));
            }
        }
    }
    out
}

// ------------------------------------------------------------------ docs drift

pub const DEFAULT_PUBLIC_API_PATHS: &[&str] = &[
    "**/openapi*.{yaml,yml,json}", "**/swagger*.{yaml,yml,json}", "**/*.proto", "**/*.graphql", "**/schema.graphql",
    "packages/*/src/index.ts", "**/public-api/**", "**/api/v*/**",
];
pub const DEFAULT_SCHEMA_PATHS: &[&str] = &["**/migrations/**", "**/*.sql", "**/schema.prisma", "**/*.avsc", "**/schemas/**/*.json"];
pub const DEFAULT_DOCS_PATHS: &[&str] = &["docs/**", "**/*.md", "**/*.mdx", "**/README*", "**/CHANGELOG*", "**/*.adoc", "specs/**", "**/adr/**"];

pub fn docs_drift(ctx: &Ctx, m: &mut Measurements) -> Vec<Finding> {
    let mut touched: Vec<String> = Vec::new();
    for fd in ctx.files {
        for p in [&fd.old_path, &fd.new_path].into_iter().flatten() {
            if !touched.contains(p) {
                touched.push(p.clone());
            }
        }
    }
    let docs_changed = touched.iter().any(|p| ctx.docs.is_match(p));
    let api: Vec<&String> = touched.iter().filter(|p| ctx.public_api.is_match(p) && !ctx.docs.is_match(p)).collect();
    let schema: Vec<&String> = touched.iter().filter(|p| ctx.schema.is_match(p) && !api.contains(p)).collect();
    let mut out = Vec::new();
    if !docs_changed && !api.is_empty() {
        m.docs_drift = true;
        out.push(f("docs_drift", "public_api_without_docs", if ctx.thresholds.block_docs_drift { Severity::Blocking } else { Severity::Warning },
            format!("{} public API file(s) changed, 0 docs/spec files changed", api.len()), None, Some(api.iter().take(5).map(|s| s.as_str()).collect::<Vec<_>>().join(", ")),
            "Update the API reference / spec / CHANGELOG describing the changed public contract (docs-sync linter must pass).".into()));
    }
    if !docs_changed && !schema.is_empty() {
        m.docs_drift = true;
        out.push(f("docs_drift", "schema_without_docs", Severity::Warning, format!("{} schema file(s) changed without docs/spec change", schema.len()), None,
            Some(schema.iter().take(5).map(|s| s.as_str()).collect::<Vec<_>>().join(", ")), "Document the schema change (data model doc / ADR / migration notes).".into()));
    }
    out
}
