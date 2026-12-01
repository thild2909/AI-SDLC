//! Throughput smoke benchmark (ignored by default):
//!   cargo test --release --test perf -- --ignored --nocapture
use msn_guard::{diff, egress, entropy, secrets, shell};
use std::time::Instant;

fn per_op(label: &str, n: u32, f: impl Fn()) -> f64 {
    let t = Instant::now();
    for _ in 0..n {
        f();
    }
    let us = t.elapsed().as_secs_f64() * 1e6 / n as f64;
    println!("{label:<48} {us:>10.1} µs/op");
    us
}

#[test]
#[ignore]
fn throughput() {
    let protected = vec!["tools/evaluator/**".to_string()];
    per_op("shell: simple (git status)", 20_000, || {
        shell::analyze("git status", "L2", &protected);
    });
    per_op("shell: compound with bash -c + heredoc", 5_000, || {
        shell::analyze("cd src && npm test && bash -c 'git add -A; git commit -m x' && cat <<EOF > notes.md\nhello\nEOF", "L2", &protected);
    });
    per_op("shell: with extra protected globs", 5_000, || {
        shell::analyze("rm -rf build && cp a b", "L3", &protected);
    });
    let rules = vec!["GET,POST api.github.com/repos/{org}/**".to_string(), "GET *.npmjs.org/**".to_string()];
    let vars = [("org".to_string(), "acme".to_string())].into_iter().collect();
    per_op("egress: check_request + ips", 20_000, || {
        egress::check_request(&rules, &vars, "GET", "https://api.github.com/repos/acme/x/pulls?state=open", &["140.82.112.6".to_string()], None);
    });
    let text = "lorem ipsum ".repeat(800) + "ghp_abcdefghijklmnopqrstuvwxyz0123456789 a@b.io";
    per_op("secrets: scan 10 KB with PII + redact", 500, || {
        secrets::scan(&text, true, true);
    });
    let mut big = String::new();
    for i in 0..200 {
        big.push_str(&format!("diff --git a/src/f{i}.ts b/src/f{i}.ts\n--- a/src/f{i}.ts\n+++ b/src/f{i}.ts\n@@ -1,3 +1,4 @@\n a();\n-b({i});\n+c({i});\n+if (x && y) {{ z(); }}\n d();\n"));
    }
    println!("diff size: {} KB, 200 files", big.len() / 1024);
    per_op("diff: parse 200-file diff", 200, || {
        diff::parse(&big).unwrap();
    });
    let us = per_op("entropy: audit 200-file diff", 50, || {
        entropy::audit(&big, &Default::default(), &Default::default()).unwrap();
    });
    assert!(us < 500_000.0, "entropy audit too slow: {us} µs");
}
