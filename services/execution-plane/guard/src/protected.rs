//! Protected paths (docs/03 §8.1, docs/06 §7.1 config tampering): lint/type/CI/test-runner configs and
//! evaluation assets agents may never modify. Defaults are always on; callers add task-specific globs.
//!
//! Besides direct matches this module catches *indirect* hits:
//! - deleting/moving a parent directory (`rm -rf tools` when `tools/evaluator/**` is protected);
//! - wildcard operands (`rm -rf too*`, `rm tsconfig.js?n`);
//! - absolute / unknown-cwd paths, which are checked at every suffix (we do not know the workspace root);
//! - paths escaping the workspace via `..`.
use std::sync::Arc;
use crate::glob::{GlobSet, glob_to_regex, has_glob_meta, literal_prefix, normalize_path, sample_path};

/// Union of the v2 policy and entropy-auditor default protected paths.
pub const DEFAULT_PROTECTED_PATHS: &[&str] = &[
    // lint / format / type configs
    ".eslintrc", ".eslintrc*", "eslint.config.*", ".eslintignore", ".prettierrc*", "prettier.config.*", "biome.json",
    "biome.jsonc", ".stylelintrc*", "tsconfig*.json", "jsconfig*.json", ".golangci.*", "ruff.toml", ".ruff.toml",
    ".flake8", "mypy.ini", ".pylintrc", ".rubocop.yml", "phpstan.neon*", "phpcs.xml*", "psalm.xml", ".editorconfig",
    "setup.cfg", "clippy.toml", ".clippy.toml", "rustfmt.toml", ".rustfmt.toml",
    // CI
    ".github/workflows/**", ".github/actions/**", ".gitlab-ci.yml", ".gitlab/ci/**", ".circleci/**", "Jenkinsfile",
    "azure-pipelines.yml", "bitbucket-pipelines.yml", ".buildkite/**", "CODEOWNERS", ".github/CODEOWNERS",
    ".husky/**", "lefthook.yml", ".pre-commit-config.yaml",
    // test runner / coverage configs
    "vitest.config.*", "vitest.workspace.*", "jest.config.*", "playwright.config.*", "cypress.config.*",
    "karma.conf.*", ".mocharc*", "pytest.ini", "tox.ini", ".coveragerc", "codecov.yml", ".codecov.yml", ".nycrc*",
    ".c8rc*", "phpunit.xml*",
    // security scanners
    ".semgrep*", ".semgrep/**", ".gitleaks.toml", ".trivyignore", ".snyk", "sonar-project.properties",
    // evaluation integrity (held-out benches are untouchable by agents)
    "**/evaluator/**", "**/evaluators/**", "bench/**", "**/heldout/**", "**/held-out/**", "**/held_out/**",
    ".aeip/**", ".msn/**",
];

/// Why a path counts as protected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Hit {
    /// Direct match of the pattern.
    Direct(String),
    /// The operand is a parent directory of a protected pattern.
    Parent(String),
    /// A wildcard operand that can expand to a protected path.
    Wildcard(String),
    /// The path escapes the workspace root via `..`.
    EscapesRoot,
}

impl Hit {
    pub fn describe(&self, path: &str) -> String {
        match self {
            Hit::Direct(p) => format!("write to protected path '{path}' (matches {p})"),
            Hit::Parent(p) => format!("'{path}' is a parent directory of protected path {p}"),
            Hit::Wildcard(p) => format!("wildcard operand '{path}' can expand to protected path {p}"),
            Hit::EscapesRoot => format!("path '{path}' escapes the workspace root"),
        }
    }
}

/// Default protected set, compiled once.
static DEFAULT_SET: std::sync::LazyLock<Arc<ProtectedSet>> = std::sync::LazyLock::new(|| Arc::new(ProtectedSet::new(DEFAULT_PROTECTED_PATHS)));

/// Defaults (cached) + per-request extra patterns.
#[derive(Debug, Clone)]
pub struct Protected {
    sets: Vec<Arc<ProtectedSet>>,
}

impl Protected {
    /// Defaults + extra patterns.
    pub fn with_defaults<S: AsRef<str>>(extra: &[S]) -> Self {
        let mut sets = vec![DEFAULT_SET.clone()];
        let extra: Vec<&str> = extra.iter().map(|s| s.as_ref().trim()).filter(|s| !s.is_empty()).collect();
        if !extra.is_empty() {
            sets.push(Arc::new(ProtectedSet::new(&extra)));
        }
        Protected { sets }
    }

    /// Only the given patterns (no defaults).
    pub fn new<S: AsRef<str>>(patterns: &[S]) -> Self {
        Protected { sets: vec![Arc::new(ProtectedSet::new(patterns))] }
    }

    /// Direct match on a workspace-relative path (used for diffs).
    pub fn matches(&self, path: &str) -> Option<&str> {
        if is_writable_exception(path) {
            return None;
        }
        self.sets.iter().find_map(|s| s.matches(path))
    }

    /// See [`ProtectedSet::check`].
    pub fn check(&self, raw: &str, container: bool, anchored: bool) -> Option<Hit> {
        if !container && is_writable_exception(raw) {
            return None;
        }
        // `mkdir -p .msn/checks` (the manifests directory itself) — agents create it before writing their manifest;
        // a recursive/container operation on it (rm -r, mv, chmod -R) stays protected
        if !container && is_checks_dir(raw) {
            return None;
        }
        self.sets.iter().find_map(|s| s.check(raw, container, anchored))
    }
}

/// The declared-checks manifests (`.msn/checks.json`, `.msn/checks/<task>.json`) live under the protected `.msn/`
/// tree but are written by the builder agent itself: the harness reads them and runs the declared commands itself
/// at completion. Only single-file writes are exempt (a recursive operation on `.msn` stays protected).
static WRITABLE_EXCEPTION: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)(^|/)\.msn/checks(\.json|/[^/*?\[{]+\.json)$").expect("static regex"));

static CHECKS_DIR: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)^(?:\./|/workspace/)?\.msn/checks/?$").expect("static regex"));

/// Exactly the `.msn/checks` directory (no wildcard, no traversal): only the agents' own manifests live there.
pub fn is_checks_dir(raw: &str) -> bool {
    CHECKS_DIR.is_match(&raw.replace('\\', "/"))
}

pub fn is_writable_exception(raw: &str) -> bool {
    let p = raw.replace('\\', "/");
    if p.split('/').any(|s| s == "..") {
        return false;
    }
    WRITABLE_EXCEPTION.is_match(&p)
}

#[derive(Debug, Clone)]
pub struct ProtectedSet {
    set: GlobSet,
    prefixes: Vec<(String, Vec<String>)>,
    samples: Vec<(String, String)>,
}

impl ProtectedSet {
    pub fn new<S: AsRef<str>>(patterns: &[S]) -> Self {
        // a literal directory (`tools/evaluator`) also protects everything below it
        let mut expanded: Vec<String> = Vec::new();
        for p in patterns {
            let p = p.as_ref().trim().trim_end_matches('/').to_string();
            if p.is_empty() {
                continue;
            }
            if !p.contains(['*', '?', '[', '{']) {
                expanded.push(format!("{p}/**"));
            }
            expanded.push(p);
        }
        let patterns = &expanded;
        let set = GlobSet::new(patterns.iter(), true);
        let prefixes = patterns
            .iter()
            .map(|p| (p.as_str().to_string(), literal_prefix(p.as_str())))
            .filter(|(_, pre)| !pre.is_empty())
            .collect();
        let samples = patterns.iter().map(|p| (p.as_str().to_string(), sample_path(p.as_str()))).collect();
        ProtectedSet { set, prefixes, samples }
    }

    /// Direct match on a workspace-relative path (used for diffs).
    pub fn matches(&self, path: &str) -> Option<&str> {
        match normalize_path(path) {
            Some(n) => self.set.matches_operand(&n),
            None => self.set.matches(path),
        }
    }

    /// Full check of a write/delete operand.
    /// * `container`: the operation affects everything below the path (rm -r, mv, chmod -R, find -delete).
    /// * `anchored`: the path is known to be workspace-relative; otherwise every suffix is checked.
    pub fn check(&self, raw: &str, container: bool, anchored: bool) -> Option<Hit> {
        let Some(norm) = normalize_path(raw) else {
            return Some(Hit::EscapesRoot);
        };
        let segs: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();
        let suffixes: Vec<String> = if anchored {
            vec![segs.join("/")]
        } else {
            (0..segs.len().max(1)).map(|i| segs[i.min(segs.len())..].join("/")).collect()
        };
        for cand in &suffixes {
            if cand.is_empty() {
                continue;
            }
            if let Some(p) = self.set.matches_operand(cand) {
                return Some(Hit::Direct(p.to_string()));
            }
            if has_glob_meta(cand) {
                let re = glob_to_regex(&format!("/{cand}"), true);
                for (pat, sample) in &self.samples {
                    if !sample.is_empty() && (re.is_match(sample) || sample_suffix_match(&re, sample)) {
                        return Some(Hit::Wildcard(pat.clone()));
                    }
                }
                for (pat, pre) in &self.prefixes {
                    for k in 1..=pre.len() {
                        if re.is_match(&pre[..k].join("/")) {
                            return Some(Hit::Wildcard(pat.clone()));
                        }
                    }
                }
            }
            if container {
                let cs: Vec<String> = cand.split('/').map(|s| s.to_lowercase()).collect();
                for (pat, pre) in &self.prefixes {
                    if cs.len() <= pre.len() && cs.iter().zip(pre.iter()).all(|(a, b)| *a == b.to_lowercase()) {
                        return Some(Hit::Parent(pat.clone()));
                    }
                }
            }
        }
        None
    }
}

fn sample_suffix_match(re: &regex::Regex, sample: &str) -> bool {
    // basename-style samples (`tsconfig.json`) may sit at any depth
    let base = sample.rsplit('/').next().unwrap_or(sample);
    re.is_match(base)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ported_protected_cases() {
        let p = Protected::with_defaults::<&str>(&[]);
        for path in [
            "tsconfig.json", "packages/a/tsconfig.build.json", ".eslintrc.cjs", "eslint.config.js",
            ".github/workflows/ci.yml", "vitest.config.ts", "jest.config.js", "bench/cases/1.json",
            "eval/heldout/x.json", "tools/evaluator/score.ts", "TSCONFIG.JSON", "./a/../tsconfig.json",
            ".\\.github\\workflows\\x.yml",
        ] {
            assert!(p.check(path, false, true).is_some(), "{path}");
        }
        assert_eq!(p.check("../outside.txt", false, true), Some(Hit::EscapesRoot));
        assert!(p.check("src/app.ts", false, true).is_none());
    }

    #[test]
    fn parent_and_wildcards() {
        let p = Protected::with_defaults(&["tools/evaluator"]);
        assert!(matches!(p.check("tools", true, true), Some(Hit::Parent(_))));
        assert!(matches!(p.check("./TOOLS/", true, true), Some(Hit::Parent(_))));
        assert!(p.check("tools", false, true).is_none());
        assert!(p.check("toolsx", true, true).is_none());
        assert!(matches!(p.check("too*", true, true), Some(Hit::Wildcard(_))));
        assert!(matches!(p.check("tsconfig.js?n", false, true), Some(Hit::Wildcard(_))));
        assert!(matches!(p.check(".github", true, true), Some(Hit::Parent(_))));
        assert!(p.check("/abs/repo/tools/evaluator/x", false, false).is_some());
        assert!(p.check("dist", true, true).is_none());
    }

    #[test]
    fn checks_manifests_are_writable() {
        let p = Protected::with_defaults::<&str>(&[]);
        for path in [".msn/checks.json", ".msn/checks/t_1.json", "/workspace/.msn/checks/t_1.json", "./.msn/checks.json"] {
            assert!(p.check(path, false, path.starts_with('/') == false).is_none(), "{path}");
            assert!(p.matches(path).is_none(), "{path}");
        }
        // the rest of .msn stays protected, and so does a recursive operation on the manifests directory
        assert!(p.check(".msn/policy.json", false, true).is_some());
        assert!(p.check(".msn/checks/../policy.json", false, true).is_some());
        assert!(p.check(".msn/checks", true, true).is_some());
        assert!(p.check(".msn/checks/*.json", false, true).is_some());
    }
}
