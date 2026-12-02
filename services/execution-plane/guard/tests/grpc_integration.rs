//! Starts the real tonic server on an ephemeral port and calls every RPC (+ grpc.health.v1) with a
//! tonic client, then shuts it down gracefully.
use msn_guard::pb::guard_service_client::GuardServiceClient;
use msn_guard::pb::*;
use msn_guard::service::{self, Config};
use tonic::Code;
use tonic_health::pb::HealthCheckRequest;
use tonic_health::pb::health_client::HealthClient;

const PH: &str = "msn_cred_0123456789abcdef0123456789abcdef";

async fn start() -> (String, tokio::sync::oneshot::Sender<()>, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let cfg = Config { host: "127.0.0.1".into(), port: addr.port(), dns_pin_ttl_sec: 60 };
    let h = tokio::spawn(async move {
        service::serve(listener, cfg, async {
            let _ = rx.await;
        })
        .await
        .unwrap();
    });
    (format!("http://{addr}"), tx, h)
}

async fn client(url: &str) -> GuardServiceClient<tonic::transport::Channel> {
    for _ in 0..50 {
        if let Ok(c) = GuardServiceClient::connect(url.to_string()).await {
            return c;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("server did not come up at {url}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_rpc_over_the_wire() {
    let (url, stop, handle) = start().await;
    let mut c = client(&url).await;

    // ---- health
    let channel = tonic::transport::Endpoint::from_shared(url.clone()).unwrap().connect().await.unwrap();
    let mut health = HealthClient::new(channel);
    let st = health.check(HealthCheckRequest { service: "msn.guard.v1.GuardService".into() }).await.unwrap().into_inner();
    assert_eq!(st.status, 1, "SERVING");
    let st = health.check(HealthCheckRequest { service: String::new() }).await.unwrap().into_inner();
    assert_eq!(st.status, 1);

    // ---- AnalyzeShell
    let a = c
        .analyze_shell(ShellRequest { command: "git status && bash -c 'git push'".into(), autonomy: "L1".into(), protected_paths: vec![] })
        .await
        .unwrap()
        .into_inner();
    assert!(a.parse_ok && a.compound);
    assert_eq!(a.verdict, "deny");
    assert!(a.segments.iter().any(|s| s.argv == ["git", "push"] && s.category == "git_mutating" && s.operator == "-c"));
    assert_eq!(a.side_effect_class, "SE3");
    let a = c
        .analyze_shell(ShellRequest { command: "rm -rf tools".into(), autonomy: "L4".into(), protected_paths: vec!["tools/evaluator".into()] })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(a.verdict, "deny");
    assert_eq!(a.touched_paths, vec!["tools"]);
    let a = c.analyze_shell(ShellRequest { command: "echo 'x".into(), autonomy: "L4".into(), protected_paths: vec![] }).await.unwrap().into_inner();
    assert!(!a.parse_ok);
    assert_eq!(a.verdict, "deny");
    let a = c.analyze_shell(ShellRequest { command: "npm test".into(), autonomy: "L2".into(), protected_paths: vec![] }).await.unwrap().into_inner();
    assert_eq!(a.verdict, "allow");

    // ---- CheckEgress (vars, DNS pinning across calls)
    let rules = vec!["GET,POST api.github.com/repos/{org}/**".to_string()];
    let vars: std::collections::HashMap<String, String> = [("org".to_string(), "acme".to_string())].into();
    let req = |ips: &[&str], url: &str| EgressRequest {
        rules: rules.clone(),
        method: "GET".into(),
        url: url.into(),
        resolved_ips: ips.iter().map(|s| s.to_string()).collect(),
        vars: vars.clone(),
    };
    let d = c.check_egress(req(&["140.82.112.6"], "https://api.github.com/repos/acme/web")).await.unwrap().into_inner();
    assert!(d.allowed, "{}", d.reason);
    assert_eq!(d.matched_rule, "GET,POST api.github.com/repos/acme/**");
    let d = c.check_egress(req(&["140.82.112.9"], "https://api.github.com/repos/acme/web")).await.unwrap().into_inner();
    assert!(!d.allowed && d.reason.contains("rebinding"), "{}", d.reason);
    let d = c.check_egress(req(&[], "http://169.254.169.254/latest/meta-data")).await.unwrap().into_inner();
    assert!(!d.allowed);
    let d = c.check_egress(req(&[], "https://evil.com@api.github.com/repos/acme/x")).await.unwrap().into_inner();
    assert!(!d.allowed && d.reason.contains("userinfo"));

    // ---- SubstituteCredentials
    let binding = CredentialBinding {
        placeholder: PH.into(),
        host_pattern: "api.github.com".into(),
        path_pattern: "/repos/acme/**".into(),
        methods: vec!["GET".into()],
        secret_ref: "vault://gh".into(),
        expires_at_unix: 4_000_000_000,
        tenant_id: "t1".into(),
        task_id: "task1".into(),
    };
    let sreq = |url: &str, header: &str| SubstituteRequest {
        bindings: vec![binding.clone()],
        method: "GET".into(),
        url: url.into(),
        headers: [("Authorization".to_string(), header.to_string()), ("x-msn-tenant-id".to_string(), "t1".to_string())].into(),
        resolved_secrets: [("vault://gh".to_string(), "ghs_realsecret".to_string())].into(),
        now_unix: 0,
    };
    let s = c.substitute_credentials(sreq("https://api.github.com/repos/acme/x", &format!("Bearer {PH}"))).await.unwrap().into_inner();
    assert!(s.ok, "{}", s.denied_reason);
    assert_eq!(s.headers["Authorization"], "Bearer ghs_realsecret");
    assert!(!s.headers.contains_key("x-msn-tenant-id"));
    assert_eq!(s.substituted, 1);
    let s = c.substitute_credentials(sreq("https://evil.com/repos/acme/x", &format!("Bearer {PH}"))).await.unwrap().into_inner();
    assert!(!s.ok && s.headers.is_empty() && !s.denied_reason.contains("ghs_realsecret"));

    // ---- ScanSecrets
    let r = c
        .scan_secrets(ScanRequest { text: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 mail a@b.io".into(), redact: true, include_pii: true })
        .await
        .unwrap()
        .into_inner();
    let kinds: Vec<&str> = r.findings.iter().map(|f| f.kind.as_str()).collect();
    assert_eq!(kinds, vec!["github_token", "email"]);
    assert_eq!(r.redacted, "token [REDACTED:github_token] mail [REDACTED:email]");
    assert_eq!((r.findings[0].start, r.findings[0].end), (6, 46));

    // ---- ParseDiff
    let diff_text = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n";
    let p = c.parse_diff(DiffRequest { unified_diff: diff_text.into() }).await.unwrap().into_inner();
    assert_eq!(p.files.len(), 1);
    let f = &p.files[0];
    assert_eq!((f.old_path.as_str(), f.new_path.as_str(), f.status.as_str(), f.binary), ("src/a.ts", "src/a.ts", "modified", false));
    assert_eq!((f.hunks[0].added.clone(), f.hunks[0].removed.clone()), (vec!["new".to_string()], vec!["old".to_string()]));
    let err = c.parse_diff(DiffRequest { unified_diff: "@@ -1 +1 @@\n-a\n+b\n".into() }).await.unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);

    // ---- AuditEntropy
    let bad = "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1,3 @@\n a();\n+// @ts-ignore\n+console.log(1);\n";
    let r = c
        .audit_entropy(EntropyRequest {
            unified_diff: bad.into(),
            thresholds: None,
            protected_paths: vec![],
            ownership_paths: vec!["src/**".into()],
            architecture_rules: vec![ArchitectureRule { from_glob: "src/**".into(), to_glob: "moment".into(), reason: "no moment".into() }],
            public_api_globs: vec![],
            docs_globs: vec![],
        })
        .await
        .unwrap()
        .into_inner();
    assert!(!r.within_thresholds);
    let b: Vec<&str> = r.blocking.iter().map(|f| f.rule.as_str()).collect();
    assert_eq!(b, vec!["suppression_added"]); // console.log is program output: a warning (detectors::residue)
    assert!(r.warnings.iter().any(|f| f.rule == "debug_residue"));
    assert!(r.blocking.iter().all(|f| !f.suggestion.is_empty() && !f.location.is_empty()));
    assert_eq!(r.score, 13.0); // one blocking suppression + one warning-level residue
    let r = c
        .audit_entropy(EntropyRequest {
            unified_diff: bad.into(),
            thresholds: Some(EntropyThresholds { max_duplication_pct: 3.0, max_new_dependencies: 2, max_complexity_delta: 10, block_suppressions: false, block_docs_drift: false, duplication_min_tokens: 0 }),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_inner();
    assert!(r.blocking.is_empty()); // suppressions not blocking; console.log residue is a warning
    assert!(r.warnings.iter().any(|f| f.rule == "suppression_added") && r.warnings.iter().any(|f| f.rule == "debug_residue"));

    // ---- graceful shutdown
    stop.send(()).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), handle).await.expect("server stops").unwrap();
}
