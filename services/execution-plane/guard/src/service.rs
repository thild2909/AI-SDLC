//! tonic implementation of `msn.guard.v1.GuardService` + server bootstrap (health, graceful shutdown).
use crate::credentials::{self, Binding};
use crate::egress::{self, DnsPinCache};
use crate::entropy::{self, ArchitectureRule, AuditConfig, Thresholds};
use crate::pb::guard_service_server::{GuardService, GuardServiceServer};
use crate::pb::*;
use crate::{diff, secrets, shell};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tonic::{Request, Response, Status};

pub const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_SCAN_BYTES: usize = 16 * 1024 * 1024;

/// Typed configuration from the environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub dns_pin_ttl_sec: u64,
}

impl Config {
    pub const DEFAULT_PORT: u16 = 50091;

    pub fn from_env() -> Result<Config, String> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let port = match get("MSN_GUARD_PORT").filter(|s| !s.trim().is_empty()) {
            None => Self::DEFAULT_PORT,
            Some(p) => p.trim().parse::<u16>().map_err(|_| format!("MSN_GUARD_PORT must be a port number, got {p:?}"))?,
        };
        let host = get("MSN_GUARD_HOST").filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "0.0.0.0".into());
        let dns_pin_ttl_sec = match get("MSN_GUARD_DNS_PIN_TTL_SEC").filter(|s| !s.trim().is_empty()) {
            None => 300,
            Some(v) => v.trim().parse::<u64>().map_err(|_| format!("MSN_GUARD_DNS_PIN_TTL_SEC must be an integer, got {v:?}"))?,
        };
        Ok(Config { host, port, dns_pin_ttl_sec })
    }

    pub fn addr(&self) -> Result<SocketAddr, String> {
        format!("{}:{}", self.host, self.port).parse().map_err(|e| format!("invalid listen address: {e}"))
    }
}

#[derive(Debug, Clone)]
pub struct Guard {
    pins: Arc<DnsPinCache>,
}

impl Guard {
    pub fn new(cfg: &Config) -> Self {
        Guard { pins: Arc::new(DnsPinCache::new(cfg.dns_pin_ttl_sec)) }
    }
}

fn now_unix() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

// ------------------------------------------------------------------ conversions (pure; used by CLI too)

pub fn shell_analysis(req: &ShellRequest) -> ShellAnalysis {
    let a = shell::analyze(&req.command, &req.autonomy, &req.protected_paths);
    ShellAnalysis {
        parse_ok: a.parse_ok,
        compound: a.compound,
        segments: a
            .segments
            .iter()
            .map(|s| ShellSegment { argv: s.argv.clone(), operator: s.operator.clone(), category: s.category.as_str().into(), flags: s.flags.clone() })
            .collect(),
        verdict: a.verdict.as_str().into(),
        reasons: a.reasons,
        touched_paths: a.touched_paths,
        side_effect_class: a.side_effect_class,
    }
}

pub fn egress_decision(req: &EgressRequest, pins: Option<&DnsPinCache>, now: u64) -> EgressDecision {
    let vars: HashMap<String, String> = req.vars.clone().into_iter().collect();
    let d = egress::check_request(&req.rules, &vars, &req.method, &req.url, &req.resolved_ips, pins.map(|p| (p, now)));
    EgressDecision { allowed: d.allowed, reason: d.reason, matched_rule: d.rule.unwrap_or_default() }
}

pub fn substitute(req: &SubstituteRequest) -> SubstituteResponse {
    let bindings: Vec<Binding> = req
        .bindings
        .iter()
        .map(|b| Binding {
            placeholder: b.placeholder.clone(),
            host_pattern: b.host_pattern.clone(),
            path_pattern: b.path_pattern.clone(),
            methods: b.methods.clone(),
            secret_ref: b.secret_ref.clone(),
            expires_at_unix: b.expires_at_unix,
            tenant_id: b.tenant_id.clone(),
            task_id: b.task_id.clone(),
        })
        .collect();
    let headers: BTreeMap<String, String> = req.headers.clone().into_iter().collect();
    let secrets: BTreeMap<String, String> = req.resolved_secrets.clone().into_iter().collect();
    let now = if req.now_unix > 0 { req.now_unix } else { now_unix() };
    let o = credentials::substitute(&credentials::Request { bindings: &bindings, method: &req.method, url: &req.url, headers: &headers, resolved_secrets: &secrets, now_unix: now });
    SubstituteResponse { ok: o.ok, headers: o.headers.into_iter().collect(), denied_reason: o.denied_reason, substituted: o.substituted as i32 }
}

pub fn scan(req: &ScanRequest) -> ScanResponse {
    let r = secrets::scan(&req.text, req.redact, req.include_pii);
    ScanResponse {
        findings: r.findings.into_iter().map(|f| Finding { kind: f.kind.into(), start: f.start as i32, end: f.end as i32, preview: f.preview }).collect(),
        redacted: r.redacted,
    }
}

pub fn parsed_diff(files: &[diff::FileDiff]) -> ParsedDiff {
    ParsedDiff {
        files: files
            .iter()
            .map(|f| FileDiff {
                old_path: f.old_path.clone().unwrap_or_default(),
                new_path: f.new_path.clone().unwrap_or_default(),
                status: f.status.as_str().into(),
                binary: f.binary,
                hunks: f
                    .hunks
                    .iter()
                    .map(|h| Hunk {
                        old_start: h.old_start as i32,
                        old_lines: h.old_lines as i32,
                        new_start: h.new_start as i32,
                        new_lines: h.new_lines as i32,
                        added: h.lines.iter().filter(|l| l.kind == diff::LineKind::Add).map(|l| l.text.clone()).collect(),
                        removed: h.lines.iter().filter(|l| l.kind == diff::LineKind::Del).map(|l| l.text.clone()).collect(),
                    })
                    .collect(),
            })
            .collect(),
    }
}

pub fn entropy_inputs(req: &EntropyRequest) -> (Thresholds, AuditConfig) {
    let th = match &req.thresholds {
        None => Thresholds::default(),
        Some(t) => Thresholds {
            max_duplication_pct: t.max_duplication_pct,
            max_new_dependencies: t.max_new_dependencies,
            max_complexity_delta: t.max_complexity_delta,
            block_suppressions: t.block_suppressions,
            block_docs_drift: t.block_docs_drift,
            duplication_min_tokens: t.duplication_min_tokens,
        },
    };
    let cfg = AuditConfig {
        protected_paths: req.protected_paths.clone(),
        ownership_paths: req.ownership_paths.clone(),
        architecture_rules: req.architecture_rules.iter().map(|r| ArchitectureRule { from_glob: r.from_glob.clone(), to_glob: r.to_glob.clone(), reason: r.reason.clone() }).collect(),
        public_api_globs: req.public_api_globs.clone(),
        docs_globs: req.docs_globs.clone(),
        test_globs: vec![],
    };
    (th, cfg)
}

pub fn entropy_report(r: &entropy::Report) -> EntropyReport {
    let conv = |f: &entropy::Finding| EntropyFinding {
        dimension: f.dimension.into(),
        severity: f.severity.as_str().into(),
        value: f.value.clone(),
        threshold: f.threshold.clone().unwrap_or_default(),
        location: f.location.clone().unwrap_or_default(),
        suggestion: f.suggestion.clone(),
        rule: f.rule.clone(),
    };
    EntropyReport { score: r.score, blocking: r.blocking.iter().map(conv).collect(), warnings: r.warnings.iter().map(conv).collect(), within_thresholds: r.within_thresholds }
}

#[allow(clippy::result_large_err)] // tonic::Status is the RPC error type
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, Status> {
    tokio::task::spawn_blocking(f).await.map_err(|e| Status::internal(format!("worker failed: {e}")))
}

#[tonic::async_trait]
impl GuardService for Guard {
    async fn analyze_shell(&self, request: Request<ShellRequest>) -> Result<Response<ShellAnalysis>, Status> {
        let req = request.into_inner();
        Ok(Response::new(blocking(move || shell_analysis(&req)).await?))
    }

    async fn check_egress(&self, request: Request<EgressRequest>) -> Result<Response<EgressDecision>, Status> {
        let req = request.into_inner();
        let now = now_unix().max(0) as u64;
        Ok(Response::new(egress_decision(&req, Some(&self.pins), now)))
    }

    async fn substitute_credentials(&self, request: Request<SubstituteRequest>) -> Result<Response<SubstituteResponse>, Status> {
        Ok(Response::new(substitute(&request.into_inner())))
    }

    async fn scan_secrets(&self, request: Request<ScanRequest>) -> Result<Response<ScanResponse>, Status> {
        let req = request.into_inner();
        if req.text.len() > MAX_SCAN_BYTES {
            return Err(Status::invalid_argument(format!("text larger than {MAX_SCAN_BYTES} bytes")));
        }
        Ok(Response::new(blocking(move || scan(&req)).await?))
    }

    async fn parse_diff(&self, request: Request<DiffRequest>) -> Result<Response<ParsedDiff>, Status> {
        let req = request.into_inner();
        let files = blocking(move || diff::parse(&req.unified_diff)).await?.map_err(|e| Status::invalid_argument(e.to_string()))?;
        Ok(Response::new(parsed_diff(&files)))
    }

    async fn audit_entropy(&self, request: Request<EntropyRequest>) -> Result<Response<EntropyReport>, Status> {
        let req = request.into_inner();
        let report = blocking(move || {
            let (th, cfg) = entropy_inputs(&req);
            entropy::audit(&req.unified_diff, &th, &cfg)
        })
        .await?
        .map_err(|e| Status::invalid_argument(e.to_string()))?;
        Ok(Response::new(entropy_report(&report)))
    }
}

/// Serve GuardService + grpc.health.v1 on an already-bound listener until `shutdown` resolves.
pub async fn serve(listener: TcpListener, cfg: Config, shutdown: impl Future<Output = ()> + Send) -> Result<(), tonic::transport::Error> {
    let (mut reporter, health) = tonic_health::server::health_reporter();
    reporter.set_serving::<GuardServiceServer<Guard>>().await;
    reporter.set_service_status("", tonic_health::ServingStatus::Serving).await;
    let svc = GuardServiceServer::new(Guard::new(&cfg)).max_decoding_message_size(MAX_MESSAGE_BYTES).max_encoding_message_size(MAX_MESSAGE_BYTES);
    tonic::transport::Server::builder()
        .add_service(health)
        .add_service(svc)
        .serve_with_incoming_shutdown(tokio_stream::wrappers::TcpListenerStream::new(listener), shutdown)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_from_env() {
        let c = Config::from_lookup(|_| None).unwrap();
        assert_eq!(c, Config { host: "0.0.0.0".into(), port: 50091, dns_pin_ttl_sec: 300 });
        let c = Config::from_lookup(|k| (k == "MSN_GUARD_PORT").then(|| "6000".to_string())).unwrap();
        assert_eq!(c.port, 6000);
        assert!(Config::from_lookup(|k| (k == "MSN_GUARD_PORT").then(|| "x".to_string())).is_err());
        assert!(Config::from_lookup(|k| (k == "MSN_GUARD_DNS_PIN_TTL_SEC").then(|| "-1".to_string())).is_err());
    }
}
