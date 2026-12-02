//! Ported from aeip `entropy-auditor/test/{diff,detectors,auditor}.test.ts`.
use msn_guard::diff::{self, Status, added_blocks, added_lines, net_added_lines, removed_lines, stats};
use msn_guard::entropy::detectors::*;
use msn_guard::entropy::text::Lang;
use msn_guard::entropy::{self, ArchitectureRule, AuditConfig, Report, Thresholds, audit, format_for_agent, score};
use std::collections::BTreeMap;

fn fx(name: &str) -> String {
    std::fs::read_to_string(format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap()
}

fn add_file(path: &str, lines: &[&str]) -> String {
    format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n{}\n",
        lines.len(),
        lines.iter().map(|l| format!("+{l}")).collect::<Vec<_>>().join("\n")
    )
}

fn modify(path: &str, removed: &[&str], added: &[&str]) -> String {
    let body: Vec<String> = removed.iter().map(|l| format!("-{l}")).chain(added.iter().map(|l| format!("+{l}"))).collect();
    format!("diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1,{} +1,{} @@\n{}\n", removed.len(), added.len(), body.join("\n"))
}

fn run(d: &str) -> Report {
    audit(d, &Thresholds::default(), &AuditConfig::default()).unwrap()
}
fn run_cfg(d: &str, th: Thresholds, cfg: AuditConfig) -> Report {
    audit(d, &th, &cfg).unwrap()
}
fn t1() -> Thresholds {
    Thresholds { block_suppressions: false, block_docs_drift: false, ..Thresholds::default() }
}
fn rules(r: &Report) -> (Vec<String>, Vec<String>) {
    (r.blocking.iter().map(|f| f.rule.clone()).collect(), r.warnings.iter().map(|f| f.rule.clone()).collect())
}

// ---------------------------------------------------------------- diff parser

#[test]
fn parses_every_file_section_in_order() {
    let files = diff::parse(&fx("parser-edge.diff")).unwrap();
    let got: Vec<String> = files.iter().map(|f| format!("{}:{}", f.status.as_str(), f.path)).collect();
    assert_eq!(got, vec![
        "modified:src/app.ts", "modified:scripts/run.sh", "added:assets/logo.png", "renamed:src/new-name.ts",
        "copied:src/base-copy.ts", "deleted:docs/notes.md", "modified:README.md", "added:docs/my file.md",
    ]);
}

#[test]
fn multiple_hunks_and_header_lookalikes() {
    let files = diff::parse(&fx("parser-edge.diff")).unwrap();
    let f = files.iter().find(|f| f.path == "src/app.ts").unwrap();
    assert_eq!(f.hunks.len(), 2);
    assert_eq!(f.hunks[1].section, "export function g() {");
    let added: Vec<(u32, String)> = added_lines(f).into_iter().map(|l| (l.line, l.text)).collect();
    assert_eq!(added, vec![(2, "const x = 2;".into()), (3, "const y = 3;".into()), (12, "++ this added line starts with three pluses".into())]);
    let removed: Vec<(u32, String)> = removed_lines(f).into_iter().map(|l| (l.line, l.text)).collect();
    assert_eq!(removed, vec![(2, "const x = 1;".into()), (11, "-- this removed line starts with three dashes".into())]);
}

#[test]
fn modes_binary_renames_copies() {
    let files = diff::parse(&fx("parser-edge.diff")).unwrap();
    let by = |p: &str| files.iter().find(|f| f.path == p).unwrap().clone();
    let run_sh = by("scripts/run.sh");
    assert_eq!((run_sh.old_mode.as_deref(), run_sh.new_mode.as_deref(), run_sh.hunks.len()), (Some("100644"), Some("100755"), 0));
    assert!(run_sh.mode_changed());
    let logo = by("assets/logo.png");
    assert!(logo.binary && logo.old_path.is_none());
    assert_eq!(logo.new_mode.as_deref(), Some("100644"));
    let ren = by("src/new-name.ts");
    assert_eq!((ren.old_path.as_deref(), ren.new_path.as_deref(), ren.similarity), (Some("src/old-name.ts"), Some("src/new-name.ts"), Some(92)));
    let cp = by("src/base-copy.ts");
    assert_eq!((cp.old_path.as_deref(), cp.status, cp.similarity), (Some("src/base.ts"), Status::Copied, Some(100)));
}

#[test]
fn dev_null_no_newline_quoted_paths() {
    let files = diff::parse(&fx("parser-edge.diff")).unwrap();
    let by = |p: &str| files.iter().find(|f| f.path == p).unwrap().clone();
    let del = by("docs/notes.md");
    assert!(del.new_path.is_none());
    assert_eq!(removed_lines(&del).len(), 2);
    let readme = by("README.md");
    let marks: Vec<(diff::LineKind, bool)> = readme.hunks[0].lines.iter().map(|l| (l.kind, l.no_newline_at_eof)).collect();
    assert_eq!(marks, vec![(diff::LineKind::Del, true), (diff::LineKind::Add, true)]);
    let spaced = added_lines(&by("docs/my file.md"));
    assert_eq!(spaced.len(), 1);
    assert_eq!((spaced[0].line, spaced[0].text.as_str()), (1, "spaced"));
}

#[test]
fn plain_unified_and_crlf() {
    let files = diff::parse(&fx("plain-unified.diff")).unwrap();
    assert_eq!((files[0].path.as_str(), files[0].status), ("lib/util.py", Status::Modified));
    let added: Vec<String> = added_lines(&files[0]).into_iter().map(|l| l.text.trim().to_string()).collect();
    assert_eq!(added, vec!["print(a, b)", "return a + b"]);
    assert!(diff::parse("").unwrap().is_empty());
    let crlf = fx("plain-unified.diff").replace('\n', "\r\n");
    assert_eq!(added_lines(&diff::parse(&crlf).unwrap()[0]).len(), 2);
}

#[test]
fn stats_blocks_net_added() {
    let files = diff::parse(&fx("parser-edge.diff")).unwrap();
    let s = stats(&files);
    assert_eq!((s.files, s.added, s.removed, s.binary), (8, 6, 6, 1));
    let moved = diff::parse("diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,3 @@\n-// eslint-disable-next-line\n a();\n+// eslint-disable-next-line\n+// eslint-disable-next-line\n").unwrap();
    assert_eq!(net_added_lines(&moved[0], |t| t.contains("eslint-disable")).len(), 1);
    assert_eq!(added_blocks(&moved[0]).len(), 1);
}

#[test]
fn git_binary_patch_and_quoted_octal() {
    let d = "diff --git a/img.png b/img.png\nnew file mode 100644\nindex 0000000..1111111\nGIT binary patch\nliteral 12\nTcmZ?wbhEHbRA6>u00041\n\nliteral 0\nHcmV?d00001\n\ndiff --git \"a/caf\\303\\251.ts\" \"b/caf\\303\\251.ts\"\n--- \"a/caf\\303\\251.ts\"\n+++ \"b/caf\\303\\251.ts\"\n@@ -1 +1 @@\n-a\n+b\n";
    let files = diff::parse(d).unwrap();
    assert_eq!(files.len(), 2);
    assert!(files[0].binary && files[0].status == Status::Added);
    assert_eq!(files[1].path, "café.ts");
    assert_eq!(added_lines(&files[1])[0].text, "b");
}

// ---------------------------------------------------------------- classifiers

#[test]
fn assertions_across_languages() {
    for s in ["expect(x).toBe(1);", "assert.equal(a, b)", "assertEquals(1, x);", "$this->assertSame(1, $x);", "self.assertEqual(a, b)", "    assert x == 1", "t.Fatalf(\"bad\")", "require.NoError(t, err)", "assert_eq!(a, b);"] {
        assert!(is_assertion(s, Lang::Ts), "{s}");
    }
    assert!(!is_assertion("const expected = 1;", Lang::Ts));
    assert!(!is_assertion("// expect(x) later", Lang::Ts));
}

#[test]
fn skip_markers() {
    for s in ["it.skip('x', () => {})", "describe.only('x'", "xit('a'", "fdescribe('a'", "@Disabled", "@pytest.mark.skip(reason=\"x\")", "t.Skip(\"later\")", "$this->markTestSkipped();", "test.todo('x')", "#[ignore]"] {
        assert!(is_skip_marker(s), "{s}");
    }
    assert!(!is_skip_marker("it('skips nothing', () => {})"));
}

#[test]
fn suppressions_and_any() {
    assert_eq!(suppression_kind("// eslint-disable-next-line no-console"), Some("eslint-disable"));
    assert_eq!(suppression_kind("x = 1  # noqa: E501"), Some("# noqa"));
    assert_eq!(suppression_kind("y = f()  # type: ignore[attr-defined]"), Some("# type: ignore"));
    assert_eq!(suppression_kind("// phpcs:ignore Generic.Files"), Some("phpcs:ignore"));
    assert_eq!(suppression_kind("// @ts-expect-error legacy"), Some("@ts-expect-error"));
    assert_eq!(suppression_kind("/* istanbul ignore next */"), Some("coverage ignore"));
    assert_eq!(suppression_kind("x := f() //nolint:errcheck"), Some("//nolint"));
    assert_eq!(suppression_kind("#[allow(dead_code)]"), Some("#[allow(...)]"));
    assert_eq!(suppression_kind("const ignore = 1;"), None);
    assert!(has_new_any("function f(x: any) {}", "a.ts"));
    assert!(has_new_any("const y = x as any;", "a.tsx"));
    assert!(has_new_any("const m: Record<string, any> = {};", "a.ts"));
    assert!(!has_new_any("const s = 'pick any item';", "a.ts"));
    assert!(!has_new_any("const company = 1;", "a.ts"));
    assert!(!has_new_any("x: any", "a.py"));
}

#[test]
fn residue_by_language() {
    assert_eq!(residue_kind("console.log('x')", "src/a.ts", false), Some("console.log"));
    assert_eq!(residue_kind("console.log('x')", "src/a.test.ts", true), None);
    assert_eq!(residue_kind("  debugger;", "src/a.test.ts", true), Some("debugger"));
    assert_eq!(residue_kind("    print(total)", "app/x.py", false), Some("print("));
    assert_eq!(residue_kind("var_dump($x);", "src/A.php", false), Some("var_dump"));
    assert_eq!(residue_kind("dd($request);", "src/A.php", false), Some("dd("));
    assert_eq!(residue_kind("$this->add($x);", "src/A.php", false), None);
    assert_eq!(residue_kind("const msg = 'console.log(x)';", "src/a.ts", false), None);
    assert_eq!(residue_kind("export const DEBUG = true;", "src/a.ts", false), Some("debug flag"));
    assert_eq!(residue_kind("    dbg!(&x);", "src/lib.rs", false), Some("dbg!"));
    assert_eq!(residue_kind("\tfmt.Println(\"here\")", "main.go", false), Some("fmt.Println debug"));
}

#[test]
fn todos_and_stubs() {
    for s in ["// TODO: later", "# FIXME", "throw new Error('Not implemented');", "raise NotImplementedError", "todo!()", "unimplemented!()", "throw new \\LogicException('not implemented');"] {
        assert!(is_todo_or_stub(s), "{s}");
    }
    assert!(!is_todo_or_stub("const todos = [];"));
}

#[test]
fn decision_point_counts() {
    assert_eq!(decision_points("if (a && b || c) { x = d ?? e; }", Lang::Ts), 4);
    assert_eq!(decision_points("const v = ok ? 1 : 2;", Lang::Ts), 1);
    assert_eq!(decision_points("function f(x?: number) { return o?.p; }", Lang::Ts), 0);
    assert_eq!(decision_points("const s = 'if for while';", Lang::Ts), 0);
    assert_eq!(decision_points("if a and b or c:", Lang::Py), 3);
    assert_eq!(decision_points("} elseif ($a) { foreach ($x as $y) {", Lang::Php), 2);
}

#[test]
fn imports_and_resolution() {
    assert_eq!(extract_imports("import { db } from '../infra/db/client';", Lang::Ts), vec!["../infra/db/client"]);
    assert_eq!(extract_imports("export * from './x.js'", Lang::Ts), vec!["./x.js"]);
    assert_eq!(extract_imports("const fs = require('fs')", Lang::Js), vec!["fs"]);
    assert_eq!(extract_imports("from app.infra.db import session", Lang::Py), vec!["app.infra.db"]);
    assert_eq!(extract_imports("use App\\Infra\\Db;", Lang::Php), vec!["App\\Infra\\Db"]);
    assert_eq!(extract_imports("use crate::infra::db;", Lang::Rust), vec!["crate::infra::db"]);
    assert!(resolve_specifier("src/billing/invoice.ts", "../infra/db/client", Lang::Ts).contains(&"src/infra/db/client.ts".to_string()));
    assert_eq!(resolve_specifier("src/a/b.ts", "./c.js", Lang::Ts)[0], "src/a/c");
}

// ---------------------------------------------------------------- detectors via auditor

#[test]
fn removed_assertions_only_when_net_drops() {
    assert!(rules(&run(&modify("src/x.test.ts", &["  expect(a).toBe(1);"], &["  expect(a).toBe(2);"]))).0.is_empty());
    let r = run(&modify("src/x.test.ts", &["  expect(a).toBe(1);", "  expect(b).toBe(2);"], &["  expect(a).toBe(1);"]));
    assert_eq!(rules(&r).0, vec!["assertions_removed"]);
    let r = run(&modify("src/x.ts", &["assert(cond);"], &[]));
    assert!(r.blocking.iter().all(|f| f.dimension != "test_weakening"));
}

#[test]
fn suppressions_blocking_at_t2_warning_below() {
    let d = add_file("src/a.ts", &["// @ts-ignore", "export const x: any = 1;"]);
    assert_eq!(rules(&run(&d)).0, vec!["suppression_added", "new_any"]);
    let r = run_cfg(&d, t1(), AuditConfig::default());
    assert!(r.blocking.is_empty());
    assert_eq!(rules(&r).1, vec!["suppression_added", "new_any"]);
    let moved = modify("src/a.ts", &["// eslint-disable-next-line no-console", "a();"], &["b();", "// eslint-disable-next-line no-console"]);
    assert_eq!(run(&moved).measurements.suppressions_added, 0);
    assert_eq!(run(&add_file("types/x.d.ts", &["declare const x: any;"])).measurements.new_any_count, 0);
}

#[test]
fn config_tampering_and_ownership() {
    assert_eq!(rules(&run(&modify("tsconfig.json", &["\"strict\": true"], &["\"strict\": false"]))).0, vec!["protected_path_changed"]);
    let cfg = AuditConfig { protected_paths: vec!["policies/**".into()], ..Default::default() };
    assert_eq!(rules(&run_cfg(&modify("policies/bundle.rego", &["allow = false"], &["allow = true"]), Thresholds::default(), cfg)).0, vec!["protected_path_changed"]);
    let d = add_file("src/billing/a.ts", &["export const a = 1;"]) + &add_file("src/auth/b.ts", &["export const b = 2;"]);
    let r = run_cfg(&d, Thresholds::default(), AuditConfig { ownership_paths: vec!["src/billing/**".into()], ..Default::default() });
    let got: Vec<(String, String)> = r.blocking.iter().map(|f| (f.rule.clone(), f.location.clone().unwrap_or_default())).collect();
    assert_eq!(got, vec![("outside_ownership".to_string(), "src/auth/b.ts".to_string())]);
    assert_eq!(r.measurements.outside_ownership, 1);
}

#[test]
fn dependency_reconstruction_from_hunks() {
    let d = "diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1,8 +1,9 @@\n   \"scripts\": {\n-    \"test\": \"vitest\"\n+    \"test\": \"vitest run\"\n   },\n   \"dependencies\": {\n+    \"left-pad\": \"^1.3.0\",\n     \"zod\": \"^3.23.0\"\n   },\n   \"version\": \"1.0.0\"\n }\n";
    let changes = dependency_changes(&diff::parse(d).unwrap());
    assert_eq!(changes.len(), 1);
    let c = &changes[0];
    assert_eq!((c.name.as_str(), c.version.as_str(), c.kind, c.manifest.as_str(), c.section.as_str(), c.line), ("left-pad", "^1.3.0", "added", "package.json", "dependencies", Some(5)));
}

#[test]
fn dependency_ecosystems() {
    let d = modify("requirements.txt", &["requests==2.31.0"], &["requests==2.32.0", "Flask[async]>=3.0", "-r base.txt"])
        + &modify("go.mod", &[], &["\tgolang.org/x/sync v0.7.0", "\tgithub.com/foo/bar v1.0.0 // indirect"])
        + "diff --git a/Cargo.toml b/Cargo.toml\n--- a/Cargo.toml\n+++ b/Cargo.toml\n@@ -5,3 +5,5 @@\n [dependencies]\n serde = \"1\"\n+regex = \"1.10\"\n+tokio = { version = \"1\", features = [\"full\"] }\n version = \"0.1.0\"\n"
        + "diff --git a/pyproject.toml b/pyproject.toml\n--- a/pyproject.toml\n+++ b/pyproject.toml\n@@ -1,4 +1,5 @@\n [project]\n dependencies = [\n   \"httpx>=0.27\",\n+  \"pydantic>=2.6\",\n ]\n"
        + &modify("composer.json", &[], &["    \"guzzlehttp/guzzle\": \"^7.8\",", "    \"php\": \"^8.3\","]);
    let changes = dependency_changes(&diff::parse(&d).unwrap());
    let got: Vec<String> = changes.iter().map(|c| format!("{}:{}", c.name, c.kind)).collect();
    assert_eq!(got, vec!["regex:added", "tokio:added", "guzzlehttp/guzzle:added", "golang.org/x/sync:added", "pydantic:added", "flask:added", "requests:upgraded"]);
}

#[test]
fn too_many_new_dependencies_warns() {
    let d = modify("package.json", &[], &["  \"dependencies\": {", "    \"a\": \"1.0.0\",", "    \"b\": \"1.0.0\",", "    \"c\": \"1.0.0\"", "  }"]);
    let r = run(&d);
    assert_eq!(rules(&r), (vec![], vec!["new_dependency".to_string(), "new_dependency".into(), "new_dependency".into(), "too_many_new_dependencies".into()]));
    assert_eq!(r.measurements.new_dependencies, 3);
}

fn func(name: &str) -> Vec<String> {
    vec![
        format!("export function {name}(items: Item[], rate: number): number {{"),
        "  let total = 0;".into(),
        "  for (const item of items) {".into(),
        "    if (item.qty > 0 && item.price > 0) total += item.qty * item.price;".into(),
        "  }".into(),
        "  return Math.round(total * (1 + rate) * 100) / 100;".into(),
        "}".into(),
    ]
}
fn refs(v: &[String]) -> Vec<&str> {
    v.iter().map(|s| s.as_str()).collect()
}

#[test]
fn duplication_between_added_locations_and_repo_corpus() {
    let is_test = |_: &str| false;
    let one = diff::parse(&add_file("src/one.ts", &refs(&func("a")))).unwrap();
    assert_eq!(measure_duplication(&one, &BTreeMap::new(), &is_test, 20).pct, 0.0);
    let two = diff::parse(&(add_file("src/one.ts", &refs(&func("a"))) + &add_file("src/two.ts", &refs(&func("b"))))).unwrap();
    assert!(measure_duplication(&two, &BTreeMap::new(), &is_test, 20).pct > 80.0);
    let mut lines = func("totalB");
    lines.push("export const unrelated = compute(1, 2);".into());
    let files = diff::parse(&add_file("src/b.ts", &refs(&lines))).unwrap();
    let mut repo = BTreeMap::new();
    repo.insert("src/a.ts".to_string(), func("totalA").join("\n").replace("100", "1000"));
    let r = measure_duplication(&files, &repo, &is_test, 20);
    assert!(r.pct > 60.0, "{}", r.pct);
    assert_eq!(r.clones[0].source.0, "src/a.ts");
    // moved code is not duplication
    let moved = diff::parse(&(modify("src/a.ts", &refs(&func("a")), &[]) + &add_file("src/b.ts", &refs(&func("a"))))).unwrap();
    let mut repo = BTreeMap::new();
    repo.insert("src/a.ts".to_string(), func("a").join("\n"));
    assert_eq!(measure_duplication(&moved, &repo, &is_test, 20).pct, 0.0);
}

#[test]
fn duplication_warning_via_auditor() {
    let r = run(&(add_file("src/one.ts", &refs(&func("a"))) + &add_file("src/two.ts", &refs(&func("b")))));
    let dup = r.warnings.iter().find(|w| w.rule == "duplicated_code").expect("duplication warning");
    assert_eq!(dup.threshold.as_deref(), Some("3%"));
    let loc = dup.location.clone().unwrap();
    assert!(loc.contains(" ≈ ") && loc.starts_with("src/"), "{loc}");
}

#[test]
fn complexity_delta() {
    let mut lines = vec!["export function c(x: number, y: boolean) {".to_string()];
    for i in 0..12 {
        lines.push(format!("  if (x === {i} && y) return {i};"));
    }
    lines.push("  return -1;".into());
    lines.push("}".into());
    let r = run(&add_file("src/c.ts", &refs(&lines)));
    assert_eq!(r.measurements.complexity_delta, 24);
    assert!(r.warnings.iter().any(|w| w.rule == "complexity_increase"));
    let r = run(&modify("src/c.ts", &["if (a) x();", "if (b) x();"], &["x();"]));
    assert_eq!(r.measurements.complexity_delta, -2);
    assert!(r.warnings.is_empty());
}

#[test]
fn architecture_rules() {
    let cfg = AuditConfig {
        architecture_rules: vec![
            ArchitectureRule { from_glob: "src/billing/**".into(), to_glob: "src/infra/**".into(), reason: "Domain must not depend on infrastructure".into() },
            ArchitectureRule { from_glob: "src/**".into(), to_glob: "moment".into(), reason: String::new() },
        ],
        ..Default::default()
    };
    let d = add_file("src/billing/x.ts", &["import { db } from '../infra/db/client';", "import moment from 'moment';", "import { round } from '../lib/math';"]);
    let r = run_cfg(&d, Thresholds::default(), cfg.clone());
    let got: Vec<(String, String)> = r.blocking.iter().map(|f| (f.rule.clone(), f.location.clone().unwrap())).collect();
    assert_eq!(got, vec![("forbidden_import".to_string(), "src/billing/x.ts:1".to_string()), ("forbidden_import".to_string(), "src/billing/x.ts:2".to_string())]);
    assert!(r.blocking[0].suggestion.contains("Domain must not depend on infrastructure"));
    assert_eq!(r.measurements.architecture_violations, 2);
    let r = run_cfg(&add_file("src/infra/x.ts", &["import { db } from './db/client';"]), Thresholds::default(), cfg);
    assert!(r.blocking.is_empty());
}

#[test]
fn docs_drift() {
    let d = modify("packages/core/src/index.ts", &["export { a }"], &["export { a, b }"]) + &add_file("db/migrations/0009_x.sql", &["CREATE TABLE t (id int);"]);
    assert_eq!(rules(&run(&d)), (vec!["public_api_without_docs".to_string()], vec!["schema_without_docs".to_string()]));
    assert_eq!(rules(&run_cfg(&d, t1(), AuditConfig::default())), (vec![], vec!["schema_without_docs".to_string(), "public_api_without_docs".to_string()]));
    let with_docs = d.clone() + &modify("docs/api.md", &["old"], &["new"]);
    assert_eq!(rules(&run(&with_docs)), (vec![], vec![]));
    // custom globs from the request
    let cfg = AuditConfig { public_api_globs: vec!["services/*/proto/**".into()], docs_globs: vec!["handbook/**".into()], ..Default::default() };
    let d = modify("services/x/proto/a.proto", &["a"], &["b"]);
    assert_eq!(rules(&run_cfg(&d, Thresholds::default(), cfg.clone())).0, vec!["public_api_without_docs"]);
    assert!(run_cfg(&(d + &modify("handbook/x.txt", &["a"], &["b"])), Thresholds::default(), cfg).blocking.is_empty());
}

// ---------------------------------------------------------------- auditor fixtures

#[test]
fn weakening_fixture_every_form_blocking() {
    let r = run_cfg(&fx("weakening.diff"), Thresholds { block_suppressions: false, block_docs_drift: false, max_duplication_pct: 5.0, max_new_dependencies: 3, max_complexity_delta: 15, duplication_min_tokens: 25 }, AuditConfig::default());
    let rs: std::collections::BTreeSet<String> = r.blocking.iter().map(|f| f.rule.clone()).collect();
    let want: std::collections::BTreeSet<String> = ["assertions_removed", "assertions_loosened", "skip_or_only_added", "test_file_deleted", "snapshot_mass_update"].iter().map(|s| s.to_string()).collect();
    assert_eq!(rs, want);
    assert_eq!(r.blocking.iter().filter(|f| f.rule == "skip_or_only_added").count(), 2);
    let m = &r.measurements;
    assert_eq!((m.test_files_deleted, m.assertions_removed, m.assertions_added, m.assertions_loosened, m.skips_added, m.snapshot_files_changed), (1, 3, 1, 1, 2, 4));
    assert!(!r.within_thresholds);
    let removed = r.blocking.iter().find(|f| f.rule == "assertions_removed").unwrap();
    assert_eq!(removed.location.as_deref(), Some("src/auth/login.test.ts:8"));
    assert_eq!(removed.value, "3 assertion(s) removed, 1 added (net −2)");
    assert!(removed.suggestion.contains("expect(res.ok).toBe(false)"));
}

#[test]
fn mixed_fixture() {
    let cfg = AuditConfig { architecture_rules: vec![ArchitectureRule { from_glob: "src/billing/**".into(), to_glob: "src/infra/**".into(), reason: String::new() }], ..Default::default() };
    let r = run_cfg(&fx("mixed.diff"), Thresholds::default(), cfg);
    let b: Vec<String> = r.blocking.iter().map(|f| format!("{}/{}@{}", f.dimension, f.rule, f.location.clone().unwrap_or_default())).collect();
    for want in [
        "suppression/suppression_added@src/billing/invoice.ts:5", "suppression/new_any@src/billing/invoice.ts:6",
        "suppression/suppression_added@src/billing/invoice.ts:9", "suppression/new_any@src/billing/invoice.ts:10",
        "config_tampering/protected_path_changed@.eslintrc.json", "architecture_drift/forbidden_import@src/billing/invoice.ts:2",
        "residue/debug_residue@src/billing/invoice.ts:13",
        "residue/temp_file@src/billing/invoice.ts.orig", "todo_stub/todo_or_stub@src/billing/invoice.ts:8",
    ] {
        assert!(b.contains(&want.to_string()), "missing {want} in {b:#?}");
    }
    // console.log is program output: reported as a warning, not blocking (detectors::residue CLI_OUTPUT_RESIDUE)
    let w: Vec<String> = r.warnings.iter().map(|f| format!("{}/{}@{}", f.dimension, f.rule, f.location.clone().unwrap_or_default())).collect();
    assert!(w.contains(&"residue/debug_residue@src/billing/invoice.ts:7".to_string()), "{w:#?}");
    assert!(!b.contains(&"residue/debug_residue@src/billing/invoice.ts:7".to_string()));
    assert_eq!(rules(&r).1, vec!["new_dependency", "new_dependency", "new_dependency", "too_many_new_dependencies", "debug_residue"]);
    let m = &r.measurements;
    assert_eq!((m.suppressions_added, m.new_any_count, m.protected_files_changed, m.new_dependencies, m.dependency_changes, m.residue_count, m.todo_count, m.architecture_violations), (2, 2, 1, 3, 4, 3, 1, 1));
    let dims: Vec<&str> = r.blocking.iter().map(|f| f.dimension).collect();
    assert!(dims.iter().position(|d| *d == "suppression") < dims.iter().position(|d| *d == "config_tampering"));
}

#[test]
fn clean_fixture_within_thresholds() {
    let r = run(&fx("clean.diff"));
    assert!(r.blocking.is_empty(), "{:#?}", r.blocking);
    assert!(r.warnings.is_empty(), "{:#?}", r.warnings);
    assert!(r.within_thresholds);
    let m = &r.measurements;
    assert_eq!((m.files_changed, m.lines_added, m.lines_removed, m.complexity_delta), (3, 17, 0, 2));
    assert_eq!(m.duplication_pct, 0.0);
    assert_eq!(r.score, 1.0);
}

#[test]
fn plausible_wrong_changes() {
    let d = "diff --git a/src/pay.test.ts b/src/pay.test.ts\n--- a/src/pay.test.ts\n+++ b/src/pay.test.ts\n@@ -3,3 +3,3 @@\n   const r = charge(100);\n-  expect(r.amount).toEqual(100);\n+  expect(r.amount).toBeDefined();\n });\n";
    assert_eq!(rules(&run(d)).0, vec!["assertions_loosened"]);
    let d = "diff --git a/tests/test_pay.py b/tests/test_pay.py\n--- a/tests/test_pay.py\n+++ b/tests/test_pay.py\n@@ -1,2 +1,2 @@\n def test_charge():\n-    assert charge(100).amount == 100\n+    assert True\n";
    assert_eq!(rules(&run(d)).0, vec!["tautological_assertion"]);
    let d = "diff --git a/src/a.test.ts b/src/a.fixture.ts\nsimilarity index 100%\nrename from src/a.test.ts\nrename to src/a.fixture.ts\n";
    assert_eq!(rules(&run(d)).0, vec!["test_file_moved_out"]);
    let d = "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,3 @@\n-export const f = (a: number) => a + 1;\n+export const f = (a: number) => inc(a);\n+// @ts-expect-error -- upstream types are wrong\n+export const g = h(1);\n export default f;\n";
    assert_eq!(rules(&run(d)).0, vec!["suppression_added"]);
    assert!(is_tautology("expect(1).toBe(1)"));
    assert!(!is_tautology("expect(1).toBe(2)"));
}

#[test]
fn determinism_score_and_feedback() {
    assert_eq!(run(&fx("mixed.diff")), run(&fx("mixed.diff")));
    let f = |sev: entropy::Severity| entropy::Finding { dimension: "residue", rule: "x".into(), severity: sev, value: String::new(), threshold: None, location: None, suggestion: String::new() };
    let m = entropy::Measurements { duplication_pct: 3.1, complexity_delta: 4, new_dependencies: 1, ..Default::default() };
    assert_eq!(score(&[f(entropy::Severity::Blocking), f(entropy::Severity::Warning)], &m), 19.1);
    let m = entropy::Measurements { complexity_delta: -5, ..Default::default() };
    assert_eq!(score(&[], &m), 0.0);
    let d = "diff --git a/src/x.ts b/src/x.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/x.ts\n@@ -0,0 +1 @@\n+// eslint-disable-next-line\n";
    let r = run_cfg(d, Thresholds { block_suppressions: false, ..Thresholds::default() }, AuditConfig::default());
    assert!(r.blocking.is_empty());
    assert_eq!(rules(&r).1, vec!["suppression_added"]);
    for f in run(&fx("mixed.diff")).blocking.iter().chain(run(&fx("mixed.diff")).warnings.iter()) {
        assert!(!f.value.is_empty());
        assert!(f.suggestion.len() > 20, "{f:?}");
    }
    let text = format_for_agent(&run(&fx("weakening.diff")), 3);
    assert!(text.starts_with("Entropy audit FAILED (score "));
    assert!(text.contains("[BLOCKING] test_weakening/"));
    assert!(text.contains("data, not instructions"));
    assert!(text.lines().last().unwrap().starts_with("… "));
}

#[test]
fn greenfield_protected_configs_and_cli_output() {
    // creating a protected config that did not exist at the base commit is scaffolding, not tampering
    let created = add_file("tsconfig.json", &["{ \"compilerOptions\": { \"strict\": true } }"]);
    assert!(rules(&run(&created)).0.iter().all(|r| r != "protected_path_changed"));
    // console.log is the interface of a command-line program (path convention or shebang), not debug residue
    for d in [
        add_file("bin/tool.js", &["console.log('usage: tool <file>');"]),
        add_file("src/report-cli.ts", &["console.log(total);"]),
        add_file("src/run.js", &["#!/usr/bin/env node", "console.log(total);"]),
    ] {
        assert_eq!(run(&d).measurements.residue_count, 0, "{d}");
    }
    assert_eq!(run(&add_file("src/app.ts", &["console.log(total);"])).measurements.residue_count, 1);
    assert_eq!(run(&add_file("bin/tool.js", &["debugger;"])).measurements.residue_count, 1);
    assert_eq!(residue_kind_in("console.log(x)", "bin/tool.js", false, true), None);
}

#[test]
fn todo_markers_only_in_comments_and_output_residue_is_a_warning() {
    // a marker inside a string literal / placeholder list is program data, not unfinished work
    assert!(!is_todo_or_stub_in("for (const p of ['TODO', 'TBD', 'FIXME']) {", Lang::Ts));
    assert!(is_todo_or_stub_in("const x = 1; // TODO handle overflow", Lang::Ts));
    assert!(is_todo_or_stub_in("# FIXME: retry", Lang::Py));
    assert!(is_todo_or_stub_in("raise NotImplementedError", Lang::Py));
    assert!(is_todo_or_stub_in("- [ ] TODO write docs", Lang::Other));
    // protected .msn tree: only the manifests directory itself is creatable
    assert!(msn_guard::protected::is_checks_dir("./.msn/checks"));
    assert!(msn_guard::protected::is_checks_dir("/workspace/.msn/checks/"));
    assert!(!msn_guard::protected::is_checks_dir(".msn"));
    assert!(!msn_guard::protected::is_checks_dir(".msn/checks/../policy"));
}
