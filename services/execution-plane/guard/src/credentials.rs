//! Secretless credential substitution (docs/03 §8.2, port of aeip `sandbox/src/credentials.ts`).
//!
//! The sandbox only ever sees placeholders `msn_cred_<token>` bound to (tenant, task, host, path,
//! methods, expiry). The proxy swaps placeholder → real short-lived secret ONLY when every binding
//! constraint holds, and only inside `Authorization`, `Proxy-Authorization`, `x-api-key` or the
//! password of HTTP Basic auth — never URL, query, body or other headers. Any mismatch denies the
//! whole request. Denial reasons never contain secret material.
//!
//! The guard itself is stateless: bindings and resolved secrets are passed per call by the caller
//! (credential proxy), which owns issuance, storage and revocation.
use crate::egress::{HostKind, classify_host, host_matches, match_path, parse_request_url};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::LazyLock;

pub const PLACEHOLDER_PREFIX: &str = "msn_cred_";
/// Headers in which a placeholder may be substituted (lower-case).
pub const SUBSTITUTABLE_HEADERS: &[&str] = &["authorization", "proxy-authorization", "x-api-key"];
/// Request-scope control headers (consumed, never forwarded): bind the request to a tenant/task.
pub const TENANT_HEADER: &str = "x-msn-tenant-id";
pub const TASK_HEADER: &str = "x-msn-task-id";

static PLACEHOLDER_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"msn_cred_[A-Za-z0-9]{16,64}").expect("static regex"));

#[derive(Debug, Clone, Default)]
pub struct Binding {
    pub placeholder: String,
    /// Exact DNS host or `*.suffix` (one label).
    pub host_pattern: String,
    /// Egress-DSL path pattern (`/repos/acme/**`); empty = any path.
    pub path_pattern: String,
    /// Empty = any method.
    pub methods: Vec<String>,
    pub secret_ref: String,
    /// Unix seconds; 0 = invalid (bindings must expire).
    pub expires_at_unix: i64,
    pub tenant_id: String,
    pub task_id: String,
}

#[derive(Debug, Clone)]
pub struct Request<'a> {
    pub bindings: &'a [Binding],
    pub method: &'a str,
    pub url: &'a str,
    pub headers: &'a BTreeMap<String, String>,
    pub resolved_secrets: &'a BTreeMap<String, String>,
    pub now_unix: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub ok: bool,
    pub headers: BTreeMap<String, String>,
    pub denied_reason: String,
    pub substituted: usize,
}

fn deny(reason: impl Into<String>) -> Outcome {
    Outcome { ok: false, headers: BTreeMap::new(), denied_reason: reason.into(), substituted: 0 }
}

fn mentions_placeholder(s: &str) -> bool {
    s.to_ascii_lowercase().contains(PLACEHOLDER_PREFIX)
}

struct Ctx<'a> {
    host: String,
    segments: Vec<String>,
    method: String,
    req_tenant: Option<&'a str>,
    req_task: Option<&'a str>,
    bound_scope: Option<(String, String)>,
}

/// Resolve and validate one placeholder → secret (no secret in errors).
fn resolve<'r>(req: &'r Request<'_>, ctx: &mut Ctx<'_>, ph: &str) -> Result<&'r str, String> {
    let matches: Vec<&Binding> = req.bindings.iter().filter(|b| b.placeholder == ph).collect();
    let b = match matches.as_slice() {
        [] => return Err("unknown or revoked credential placeholder".into()),
        [b] => *b,
        _ => return Err("credential placeholder bound more than once".into()),
    };
    if b.tenant_id.is_empty() || b.task_id.is_empty() {
        return Err("credential binding lacks tenant/task scope".into());
    }
    if ctx.req_tenant.is_some_and(|t| t != b.tenant_id) || ctx.req_task.is_some_and(|t| t != b.task_id) {
        return Err("credential placeholder bound to another tenant/task".into());
    }
    match &ctx.bound_scope {
        Some((t, k)) if *t != b.tenant_id || *k != b.task_id => return Err("placeholders from different tenants/tasks in one request".into()),
        None => ctx.bound_scope = Some((b.tenant_id.clone(), b.task_id.clone())),
        _ => {}
    }
    if b.expires_at_unix <= 0 {
        return Err("credential binding has no expiry".into());
    }
    if b.expires_at_unix <= req.now_unix {
        return Err("credential placeholder expired".into());
    }
    let hp = b.host_pattern.trim().to_ascii_lowercase();
    let hp_ok = match hp.strip_prefix("*.") {
        Some(suffix) => matches!(classify_host(suffix), Ok(HostKind::Dns(ref h)) if h.contains('.')),
        None => matches!(classify_host(&hp), Ok(HostKind::Dns(_))),
    };
    if !hp_ok {
        return Err("credential binding has an invalid host pattern".into());
    }
    let hp = hp.trim_end_matches('.').to_string();
    if !host_matches(&hp, &ctx.host) {
        return Err(format!("host {} outside credential scope", ctx.host));
    }
    if !b.methods.is_empty() && !b.methods.iter().any(|m| m.trim().eq_ignore_ascii_case(&ctx.method)) {
        return Err(format!("method {} outside credential scope", ctx.method));
    }
    let pp = b.path_pattern.trim();
    if !pp.is_empty() && pp != "/**" && pp != "**" {
        if !pp.starts_with('/') || pp.split('/').any(|s| s == ".." || s == ".") || pp.contains('%') {
            return Err("credential binding has an invalid path pattern".into());
        }
        let pat: Vec<String> = pp.split('/').skip(1).map(String::from).collect();
        if !match_path(&pat, &ctx.segments) {
            return Err("path outside credential scope".into());
        }
    }
    let secret = req.resolved_secrets.get(&b.secret_ref).map(|s| s.as_str()).unwrap_or("");
    if secret.is_empty() {
        return Err("secret for credential binding is unavailable".into());
    }
    if secret.chars().any(|c| c.is_control()) || mentions_placeholder(secret) {
        return Err("resolved secret contains forbidden characters".into());
    }
    Ok(secret)
}

/// Substitute placeholders in auth headers. Fail-closed on any ambiguity.
pub fn substitute(req: &Request<'_>) -> Outcome {
    if mentions_placeholder(req.url) {
        return deny("credential placeholder in URL is not allowed");
    }
    let u = match parse_request_url(req.url) {
        Ok(u) => u,
        Err(e) => return deny(format!("invalid url: {e}")),
    };
    let HostKind::Dns(host) = &u.host else {
        return deny("credentials are only substituted for DNS hosts");
    };
    let method = req.method.trim().to_ascii_uppercase();
    if !crate::egress::HTTP_METHODS.contains(&method.as_str()) {
        return deny(format!("method {method:?} not allowed"));
    }
    // header-name sanity + duplicates differing only by case (smuggling)
    let mut seen = std::collections::HashSet::new();
    for name in req.headers.keys() {
        let l = name.to_ascii_lowercase();
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)) {
            return deny("invalid header name");
        }
        if !seen.insert(l) {
            return deny(format!("duplicate header {name} (case variants)"));
        }
    }
    let get = |k: &str| req.headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| v.as_str());
    let mut ctx = Ctx {
        host: host.clone(),
        segments: u.segments.clone(),
        method,
        req_tenant: get(TENANT_HEADER),
        req_task: get(TASK_HEADER),
        bound_scope: None,
    };
    let mut out = BTreeMap::new();
    let mut substituted = 0usize;
    for (name, value) in req.headers {
        let lname = name.to_ascii_lowercase();
        if lname == TENANT_HEADER || lname == TASK_HEADER {
            continue;
        }
        if value.contains(['\r', '\n', '\0']) {
            return deny(format!("control characters in header {name}"));
        }
        let decoded_basic = basic_payload(value);
        let any_ph = mentions_placeholder(value) || decoded_basic.as_ref().is_some_and(|d| mentions_placeholder(d));
        if !any_ph {
            out.insert(name.clone(), value.clone());
            continue;
        }
        if !SUBSTITUTABLE_HEADERS.contains(&lname.as_str()) {
            return deny(format!("placeholder not allowed in header {name}"));
        }
        // HTTP Basic: placeholder may only be the password
        if let Some(decoded) = decoded_basic {
            let scheme = value.split_whitespace().next().unwrap_or("Basic");
            let Some((user, pass)) = decoded.split_once(':') else {
                return deny(format!("malformed Basic credentials in header {name}"));
            };
            if mentions_placeholder(user) {
                return deny("placeholder in Basic-auth username is not allowed");
            }
            let found: Vec<String> = PLACEHOLDER_RE.find_iter(pass).map(|m| m.as_str().to_string()).collect();
            if found.len() != 1 || found[0] != pass {
                return deny("Basic-auth password must be exactly one credential placeholder");
            }
            let secret = match resolve(req, &mut ctx, &found[0]) {
                Ok(s) => s,
                Err(r) => return deny(r),
            };
            out.insert(name.clone(), format!("{scheme} {}", STANDARD.encode(format!("{user}:{secret}"))));
            substituted += 1;
            continue;
        }
        if value.split_whitespace().next().is_some_and(|s| s.eq_ignore_ascii_case("basic")) {
            return deny(format!("placeholder in non-decodable Basic credentials in header {name}"));
        }
        // every msn_cred_ mention must be a well-formed placeholder
        let well_formed: usize = PLACEHOLDER_RE.find_iter(value).count();
        if value.to_ascii_lowercase().matches(PLACEHOLDER_PREFIX).count() != well_formed || value.contains("MSN_CRED_") {
            return deny(format!("malformed credential placeholder in header {name}"));
        }
        let mut v = value.clone();
        let phs: Vec<String> = {
            let mut x: Vec<String> = PLACEHOLDER_RE.find_iter(value).map(|m| m.as_str().to_string()).collect();
            x.sort();
            x.dedup();
            x
        };
        for ph in phs {
            let secret = match resolve(req, &mut ctx, &ph) {
                Ok(s) => s,
                Err(r) => return deny(r),
            };
            v = v.replace(&ph, secret);
            substituted += 1;
        }
        out.insert(name.clone(), v);
    }
    Outcome { ok: true, headers: out, denied_reason: String::new(), substituted }
}

/// Decoded `user:pass` of an HTTP Basic header value, if it is one.
fn basic_payload(value: &str) -> Option<String> {
    let mut it = value.split_whitespace();
    let scheme = it.next()?;
    if !scheme.eq_ignore_ascii_case("basic") {
        return None;
    }
    let payload = it.next()?;
    if it.next().is_some() {
        return None;
    }
    let bytes = STANDARD.decode(payload).ok()?;
    String::from_utf8(bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "ghs_REALSECRETvalue0123456789abcdefghijkl";
    const PH: &str = "msn_cred_0123456789abcdef0123456789abcdef";
    const NOW: i64 = 1_796_083_200; // 2026-12-01

    fn binding() -> Binding {
        Binding {
            placeholder: PH.into(),
            host_pattern: "api.github.com".into(),
            path_pattern: "/repos/acme/**".into(),
            methods: vec!["GET".into(), "POST".into()],
            secret_ref: "vault://gh/app".into(),
            expires_at_unix: NOW + 600,
            tenant_id: "t1".into(),
            task_id: "task1".into(),
        }
    }

    fn run(bindings: &[Binding], method: &str, url: &str, headers: &[(&str, &str)], now: i64) -> Outcome {
        let h: BTreeMap<String, String> = headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let mut s = BTreeMap::new();
        s.insert("vault://gh/app".to_string(), SECRET.to_string());
        substitute(&Request { bindings, method, url, headers: &h, resolved_secrets: &s, now_unix: now })
    }

    fn no_secret(o: &Outcome) {
        assert!(!format!("{o:?}").contains(SECRET) || o.ok, "secret leaked in denial: {o:?}");
        assert!(!o.denied_reason.contains(SECRET));
    }

    #[test]
    fn substitutes_in_scope_auth_headers() {
        let bearer = format!("Bearer {PH}");
        let o = run(&[binding()], "GET", "https://api.github.com/repos/acme/web/pulls", &[("Authorization", &bearer), ("Accept", "application/json")], NOW);
        assert!(o.ok, "{}", o.denied_reason);
        assert_eq!(o.headers["Authorization"], format!("Bearer {SECRET}"));
        assert_eq!(o.headers["Accept"], "application/json");
        assert_eq!(o.substituted, 1);
        let o = run(&[binding()], "POST", "https://api.github.com/repos/acme/web", &[("x-api-key", PH)], NOW);
        assert!(o.ok);
        assert_eq!(o.headers["x-api-key"], SECRET);
    }

    #[test]
    fn basic_auth_password_only() {
        let v = format!("Basic {}", STANDARD.encode(format!("x-access-token:{PH}")));
        let o = run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", &v)], NOW);
        assert!(o.ok, "{}", o.denied_reason);
        let dec = basic_payload(&o.headers["Authorization"]).unwrap();
        assert_eq!(dec, format!("x-access-token:{SECRET}"));
        let v = format!("Basic {}", STANDARD.encode(format!("{PH}:x")));
        assert!(!run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", &v)], NOW).ok);
        let v = format!("Basic {}", STANDARD.encode(format!("u:pre{PH}")));
        assert!(!run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", &v)], NOW).ok);
        let v = format!("Basic {PH}");
        assert!(!run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", &v)], NOW).ok);
    }

    #[test]
    fn denies_out_of_scope() {
        let bearer = format!("Bearer {PH}");
        let auth = [("Authorization", bearer.as_str())];
        let cases: Vec<Outcome> = vec![
            run(&[binding()], "GET", "https://evil.com/repos/acme/x", &auth, NOW),
            run(&[binding()], "GET", "https://api.github.com.evil.com/repos/acme/x", &auth, NOW),
            run(&[binding()], "DELETE", "https://api.github.com/repos/acme/x", &auth, NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/other/x", &auth, NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/acme/../other", &auth, NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", &bearer), (TENANT_HEADER, "t2")], NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", &bearer), (TASK_HEADER, "task2")], NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", &format!("Bearer msn_cred_{}", "f".repeat(32)))], NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("X-Forwarded-For", PH)], NOW),
            run(&[binding()], "GET", &format!("https://api.github.com/repos/acme/x?token={PH}"), &auth, NOW),
            run(&[binding()], "GET", "https://8.8.8.8/repos/acme/x", &auth, NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &auth, NOW + 601),
            run(&[], "GET", "https://api.github.com/repos/acme/x", &auth, NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", "Bearer msn_cred_short")], NOW),
            run(&[binding()], "GET", "https://api.github.com/repos/acme/x", &[("Authorization", &bearer), ("authorization", "x")], NOW),
            run(&[Binding { expires_at_unix: 0, ..binding() }], "GET", "https://api.github.com/repos/acme/x", &auth, NOW),
            run(&[Binding { tenant_id: String::new(), ..binding() }], "GET", "https://api.github.com/repos/acme/x", &auth, NOW),
            run(&[Binding { secret_ref: "missing".into(), ..binding() }], "GET", "https://api.github.com/repos/acme/x", &auth, NOW),
            run(&[Binding { host_pattern: "10.0.0.1".into(), ..binding() }], "GET", "https://api.github.com/repos/acme/x", &auth, NOW),
            run(&[binding(), binding()], "GET", "https://api.github.com/repos/acme/x", &auth, NOW),
        ];
        for (i, o) in cases.iter().enumerate() {
            assert!(!o.ok, "case {i} should deny: {o:?}");
            assert!(o.headers.is_empty());
            no_secret(o);
        }
        assert_eq!(cases[11].denied_reason, "credential placeholder expired");
    }

    #[test]
    fn wildcard_host_and_any_path() {
        let b = Binding { host_pattern: "*.npm.example.com".into(), path_pattern: String::new(), methods: vec![], ..binding() };
        let o = run(std::slice::from_ref(&b), "PUT", "https://reg.npm.example.com/anything/x", &[("Authorization", &format!("Bearer {PH}"))], NOW);
        assert!(o.ok, "{}", o.denied_reason);
        assert!(!run(&[b], "PUT", "https://a.b.npm.example.com/x", &[("Authorization", &format!("Bearer {PH}"))], NOW).ok);
    }

    #[test]
    fn passthrough_without_placeholders_strips_control_headers() {
        let o = run(&[], "GET", "https://example.com/", &[("Accept", "*/*"), (TENANT_HEADER, "t1")], NOW);
        assert!(o.ok);
        assert_eq!(o.substituted, 0);
        assert!(!o.headers.contains_key(TENANT_HEADER));
    }
}
