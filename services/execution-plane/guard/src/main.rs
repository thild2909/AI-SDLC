//! `msn-guard` — gRPC GuardService server, plus debugging CLI modes:
//!   msn-guard [serve]
//!   msn-guard check-shell "<cmd>" [--autonomy L2] [--protected <glob>]...
//!   msn-guard audit-diff <file|->
//!   msn-guard parse-diff <file|->
//!   msn-guard scan-secrets <file|-> [--pii] [--redact]
//!   msn-guard check-egress <METHOD> <URL> --rule "<rule>"... [--var k=v]... [--ip <addr>]...
use msn_guard::pb::{EgressRequest, ScanRequest, ShellRequest};
use msn_guard::service::{self, Config};
use msn_guard::{diff, entropy};
use std::io::Read;
use std::process::ExitCode;

const USAGE: &str = "usage:
  msn-guard [serve]                         start the gRPC server (env MSN_GUARD_PORT, MSN_GUARD_HOST, MSN_GUARD_DNS_PIN_TTL_SEC)
  msn-guard check-shell \"<cmd>\" [--autonomy L0..L4] [--protected <glob>]...
  msn-guard audit-diff <file|->
  msn-guard parse-diff <file|->
  msn-guard scan-secrets <file|-> [--pii] [--redact]
  msn-guard check-egress <METHOD> <URL> --rule \"<rule>\"... [--var k=v]... [--ip <addr>]...";

fn read_input(path: &str) -> Result<String, String> {
    if path == "-" {
        let mut s = String::new();
        std::io::stdin().read_to_string(&mut s).map_err(|e| e.to_string())?;
        Ok(s)
    } else {
        std::fs::read_to_string(path).map_err(|e| format!("cannot read {path}: {e}"))
    }
}

fn flag_values(args: &[String], name: &str) -> Vec<String> {
    args.windows(2).filter(|w| w[0] == name).map(|w| w[1].clone()).collect()
}

fn check_shell(args: &[String]) -> Result<ExitCode, String> {
    let cmd = args.first().ok_or("check-shell needs a command")?;
    let autonomy = flag_values(args, "--autonomy").pop().unwrap_or_else(|| "L1".into());
    let req = ShellRequest { command: cmd.clone(), autonomy, protected_paths: flag_values(args, "--protected") };
    let a = service::shell_analysis(&req);
    println!("verdict: {}", a.verdict);
    println!("parse_ok: {}  compound: {}  side_effect_class: {}", a.parse_ok, a.compound, a.side_effect_class);
    for (i, s) in a.segments.iter().enumerate() {
        println!("  [{}] op={:<8} {:<15} {:?} flags={:?}", i + 1, if s.operator.is_empty() { "-" } else { &s.operator }, s.category, s.argv, s.flags);
    }
    for r in &a.reasons {
        println!("  reason: {r}");
    }
    if !a.touched_paths.is_empty() {
        println!("  touched: {:?}", a.touched_paths);
    }
    Ok(match a.verdict.as_str() {
        "allow" => ExitCode::SUCCESS,
        "ask" => ExitCode::from(2),
        _ => ExitCode::from(3),
    })
}

fn audit_diff(args: &[String]) -> Result<ExitCode, String> {
    let text = read_input(args.first().ok_or("audit-diff needs a file")?)?;
    let r = entropy::audit(&text, &entropy::Thresholds::default(), &entropy::AuditConfig::default()).map_err(|e| e.to_string())?;
    println!("{}", entropy::format_for_agent(&r, 200));
    println!("measurements: {:?}", r.measurements);
    Ok(if r.within_thresholds { ExitCode::SUCCESS } else { ExitCode::from(3) })
}

fn parse_diff(args: &[String]) -> Result<ExitCode, String> {
    let text = read_input(args.first().ok_or("parse-diff needs a file")?)?;
    let files = diff::parse(&text).map_err(|e| e.to_string())?;
    for f in &files {
        println!(
            "{:<9} {}{}{}{}",
            f.status.as_str(),
            f.path,
            f.old_path.as_ref().filter(|o| Some(*o) != f.new_path.as_ref() && f.new_path.is_some()).map(|o| format!(" (from {o})")).unwrap_or_default(),
            if f.binary { " [binary]" } else { "" },
            if f.mode_changed() { format!(" [mode {} → {}]", f.old_mode.clone().unwrap_or_default(), f.new_mode.clone().unwrap_or_default()) } else { String::new() }
        );
        for h in &f.hunks {
            let add = h.lines.iter().filter(|l| l.kind == diff::LineKind::Add).count();
            let del = h.lines.iter().filter(|l| l.kind == diff::LineKind::Del).count();
            println!("    @@ -{},{} +{},{} @@ +{add} -{del} {}", h.old_start, h.old_lines, h.new_start, h.new_lines, h.section);
        }
    }
    let st = diff::stats(&files);
    println!("files={} added={} removed={} binary={}", st.files, st.added, st.removed, st.binary);
    Ok(ExitCode::SUCCESS)
}

fn scan_secrets(args: &[String]) -> Result<ExitCode, String> {
    let text = read_input(args.first().ok_or("scan-secrets needs a file")?)?;
    let req = ScanRequest { text, redact: args.iter().any(|a| a == "--redact"), include_pii: args.iter().any(|a| a == "--pii") };
    let r = service::scan(&req);
    for f in &r.findings {
        println!("{:<24} [{}..{}) {}", f.kind, f.start, f.end, f.preview);
    }
    if req.redact {
        println!("---\n{}", r.redacted);
    }
    Ok(if r.findings.is_empty() { ExitCode::SUCCESS } else { ExitCode::from(3) })
}

fn check_egress(args: &[String]) -> Result<ExitCode, String> {
    if args.len() < 2 {
        return Err("check-egress needs METHOD and URL".into());
    }
    let vars = flag_values(args, "--var").into_iter().filter_map(|kv| kv.split_once('=').map(|(k, v)| (k.to_string(), v.to_string()))).collect();
    let req = EgressRequest { rules: flag_values(args, "--rule"), method: args[0].clone(), url: args[1].clone(), resolved_ips: flag_values(args, "--ip"), vars };
    let d = service::egress_decision(&req, None, 0);
    println!("allowed: {}\nreason: {}\nmatched_rule: {}", d.allowed, d.reason, d.matched_rule);
    Ok(if d.allowed { ExitCode::SUCCESS } else { ExitCode::from(3) })
}

async fn serve() -> Result<ExitCode, String> {
    let cfg = Config::from_env()?;
    let addr = cfg.addr()?;
    let listener = tokio::net::TcpListener::bind(addr).await.map_err(|e| format!("cannot bind {addr}: {e}"))?;
    eprintln!("msn-guard: GuardService + grpc.health.v1 listening on {addr} (dns pin ttl {}s)", cfg.dns_pin_ttl_sec);
    let shutdown = async {
        let _ = tokio::signal::ctrl_c().await;
        eprintln!("msn-guard: shutdown signal received, draining");
    };
    service::serve(listener, cfg, shutdown).await.map_err(|e| format!("server error: {e}"))?;
    eprintln!("msn-guard: stopped");
    Ok(ExitCode::SUCCESS)
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (mode, rest) = match args.split_first() {
        Some((m, r)) => (m.as_str(), r.to_vec()),
        None => ("serve", vec![]),
    };
    let result = match mode {
        "serve" => serve().await,
        "check-shell" => check_shell(&rest),
        "audit-diff" => audit_diff(&rest),
        "parse-diff" => parse_diff(&rest),
        "scan-secrets" => scan_secrets(&rest),
        "check-egress" => check_egress(&rest),
        "-h" | "--help" | "help" => {
            println!("{USAGE}");
            Ok(ExitCode::SUCCESS)
        }
        other => Err(format!("unknown mode {other:?}\n{USAGE}")),
    };
    match result {
        Ok(c) => c,
        Err(e) => {
            eprintln!("msn-guard: {e}");
            ExitCode::from(1)
        }
    }
}
