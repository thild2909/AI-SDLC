//! Property / fuzz-style tests (proptest) for the shell tokenizer, diff parser, egress URL parser and
//! secret scanner: never panic on arbitrary input, round-trip invariants, fail-closed invariants.
use msn_guard::diff::{self, DiffLine, FileDiff, Hunk, LineKind, Status};
use msn_guard::shell::{self, Verdict};
use msn_guard::{egress, secrets};
use proptest::prelude::*;

fn shellish() -> impl Strategy<Value = String> {
    // biased toward shell metacharacters
    proptest::collection::vec(
        prop_oneof![
            Just("git".to_string()), Just("push".to_string()), Just(" ".to_string()), Just("'".to_string()), Just("\"".to_string()),
            Just("$(".to_string()), Just(")".to_string()), Just("`".to_string()), Just("&&".to_string()), Just("|".to_string()),
            Just(";".to_string()), Just("\n".to_string()), Just("<<EOF".to_string()), Just("EOF".to_string()), Just("\\".to_string()),
            Just("{".to_string()), Just("}".to_string()), Just(",".to_string()), Just("$'".to_string()), Just("<(".to_string()),
            Just("rm -rf".to_string()), Just("tools".to_string()), Just(">".to_string()), Just("#".to_string()), Just("(".to_string()),
            "[a-z]{1,6}".prop_map(|s| s),
            any::<char>().prop_map(|c| c.to_string()),
        ],
        0..40,
    )
    .prop_map(|v| v.concat())
}

fn word() -> impl Strategy<Value = String> {
    "[A-Za-z0-9_./=:@%+-]{1,12}"
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, .. ProptestConfig::default() })]

    #[test]
    fn shell_never_panics(s in shellish()) {
        let a = shell::analyze(&s, "L2", &[]);
        if !a.parse_ok {
            prop_assert_eq!(a.verdict, Verdict::Deny);
        }
    }

    #[test]
    fn shell_never_panics_on_arbitrary_unicode(s in "\\PC{0,200}") {
        let _ = shell::analyze(&s, "L4", &["tools/**".to_string()]);
    }

    /// Quoting each word (single, double or backslash-escaped) yields the same argv.
    #[test]
    fn quoting_is_transparent(words in proptest::collection::vec(word(), 1..6), style in 0u8..3) {
        let plain = words.join(" ");
        let quoted: Vec<String> = words.iter().map(|w| match style {
            0 => format!("'{w}'"),
            1 => format!("\"{w}\""),
            _ => w.chars().map(|c| format!("\\{c}")).collect(),
        }).collect();
        let a = shell::parse(&plain);
        let b = shell::parse(&quoted.join(" "));
        if let (Ok(a), Ok(b)) = (a, b) {
            prop_assert_eq!(&a.parts[0].argv[1..], &b.parts[0].argv[1..]);
        }
    }

    /// A git push hidden after any allowed prefix + operator is never allowed below L3.
    #[test]
    fn compound_never_inherits_allow(prefix in prop_oneof![Just("ls"), Just("git status"), Just("echo hi"), Just("npm test")],
                                     op in prop_oneof![Just("&&"), Just("||"), Just(";"), Just("|"), Just("&"), Just("\n")]) {
        let cmd = format!("{prefix} {op} git push");
        prop_assert_ne!(shell::analyze(&cmd, "L2", &[]).verdict, Verdict::Allow);
    }

    #[test]
    fn diff_parser_never_panics(s in "(?s).{0,400}") {
        let _ = diff::parse(&s);
    }

    #[test]
    fn diff_parser_never_panics_on_diffish(lines in proptest::collection::vec(prop_oneof![
        Just("diff --git a/x b/x".to_string()), Just("--- a/x".to_string()), Just("+++ b/x".to_string()),
        Just("@@ -1,2 +1,3 @@".to_string()), Just("@@ -0,0 +1 @@ f".to_string()), Just("+add".to_string()), Just("-del".to_string()),
        Just(" ctx".to_string()), Just("\\ No newline at end of file".to_string()), Just("rename from a".to_string()),
        Just("Binary files a/x and b/x differ".to_string()), Just("GIT binary patch".to_string()), Just(String::new()),
        "[ -~]{0,20}".prop_map(|s| s),
    ], 0..30)) {
        let _ = diff::parse(&lines.join("\n"));
        let _ = msn_guard::entropy::audit(&lines.join("\n"), &Default::default(), &Default::default());
    }

    #[test]
    fn diff_render_roundtrip(files in proptest::collection::vec(file_diff(), 1..4)) {
        let text = diff::render(&files);
        let parsed = diff::parse(&text).unwrap();
        prop_assert_eq!(parsed.len(), files.len());
        for (p, f) in parsed.iter().zip(files.iter()) {
            prop_assert_eq!(&p.path, &f.path);
            prop_assert_eq!(p.status, f.status);
            prop_assert_eq!(p.hunks.len(), f.hunks.len());
            for (ph, fh) in p.hunks.iter().zip(f.hunks.iter()) {
                prop_assert_eq!(&ph.lines, &fh.lines);
            }
        }
        // CRLF variant parses identically
        let crlf = diff::parse(&text.replace('\n', "\r\n")).unwrap();
        prop_assert_eq!(crlf.len(), parsed.len());
    }

    #[test]
    fn egress_never_panics(url in "\\PC{0,80}", method in "[A-Za-z]{0,8}") {
        let p = egress::compile_policy(&["GET,POST api.github.com/repos/acme/**"], Default::default()).unwrap();
        let d = egress::check_egress(&p, &method, &url);
        if d.allowed {
            prop_assert!(url.to_ascii_lowercase().contains("api.github.com"));
        }
        let _ = egress::parse_rule(&url);
    }

    #[test]
    fn scanner_redaction_is_complete(prefix in "[ -~]{0,30}", suffix in "[ -~]{0,30}") {
        let secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let text = format!("{prefix} {secret} {suffix}");
        let r = secrets::scan(&text, true, true);
        prop_assert!(!r.redacted.contains(secret));
        for f in &r.findings {
            prop_assert!(f.start < f.end);
            prop_assert!(f.end <= text.chars().count());
        }
    }
}

fn path() -> impl Strategy<Value = String> {
    "[a-z]{1,6}(/[a-z]{1,6}){0,2}\\.(ts|py|go|rs|md)"
}

fn text_line() -> impl Strategy<Value = String> {
    "[ -~]{0,30}".prop_map(|s| s.trim_end().to_string())
}

fn file_diff() -> impl Strategy<Value = FileDiff> {
    (path(), prop_oneof![Just(Status::Modified), Just(Status::Added), Just(Status::Deleted)], proptest::collection::vec((0u8..3, text_line()), 1..8))
        .prop_map(|(p, status, raw)| {
            let lines: Vec<(LineKind, String)> = raw
                .into_iter()
                .map(|(k, t)| {
                    let kind = match status {
                        Status::Added => LineKind::Add,
                        Status::Deleted => LineKind::Del,
                        _ => [LineKind::Add, LineKind::Del, LineKind::Context][k as usize],
                    };
                    (kind, t)
                })
                .collect();
            let old_lines = lines.iter().filter(|(k, _)| *k != LineKind::Add).count() as u32;
            let new_lines = lines.iter().filter(|(k, _)| *k != LineKind::Del).count() as u32;
            let (old_start, new_start) = (if old_lines == 0 { 0 } else { 1 }, if new_lines == 0 { 0 } else { 1 });
            let (mut o, mut n) = (old_start, new_start);
            let dl: Vec<DiffLine> = lines
                .into_iter()
                .map(|(kind, text)| {
                    let (ol, nl) = match kind {
                        LineKind::Add => {
                            n += 1;
                            (None, Some(n - 1))
                        }
                        LineKind::Del => {
                            o += 1;
                            (Some(o - 1), None)
                        }
                        LineKind::Context => {
                            o += 1;
                            n += 1;
                            (Some(o - 1), Some(n - 1))
                        }
                    };
                    DiffLine { kind, text, old_line: ol, new_line: nl, no_newline_at_eof: false }
                })
                .collect();
            let hunk = Hunk { old_start, old_lines, new_start, new_lines, section: String::new(), lines: dl };
            FileDiff {
                old_path: if status == Status::Added { None } else { Some(p.clone()) },
                new_path: if status == Status::Deleted { None } else { Some(p.clone()) },
                path: p,
                status,
                binary: false,
                old_mode: None,
                new_mode: None,
                similarity: None,
                hunks: vec![hunk],
            }
        })
}
