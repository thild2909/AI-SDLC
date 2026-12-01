//! Egress allowlist DSL (docs/03 §8.2, port of aeip `sandbox/src/egress.ts`):
//! `"GET,POST api.github.com/repos/{org}/**"`
//!   methods  := METHOD(,METHOD)* | *
//!   host     := DNS name | *.DNS name (one label wildcard) | IP literal (explicit opt-in) [:port]
//!   path     := /seg/seg… where seg = literal | * (one segment) | ** (any depth) | a*b; default /**
//! Variables (`{org}`) are bound before parsing and must be DNS/path-safe.
//!
//! Anti-smuggling: URLs are parsed by hand so ambiguous inputs are REJECTED rather than normalised:
//! userinfo, %-encoded host, backslashes, CR/LF/NUL/whitespace, IP literals in any spelling (dotted,
//! integer, octal, hex, bracketed v6), encoded slashes/dots, dot-segments, empty segments.
//! Cloud metadata endpoints are blocked unconditionally; private ranges unless `allow_private`.
pub mod dns;
pub mod ip;

pub use dns::{DnsPinCache, PinResult, check_resolved_ips};
use ip::{is_metadata_ip, is_public_ip, parse_ipv6, parse_loose_ipv4};
use std::collections::HashMap;

pub const HTTP_METHODS: &[&str] = &["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

/// Hostnames that resolve to instance metadata services — blocked unconditionally.
pub const METADATA_HOSTNAMES: &[&str] = &[
    "metadata.google.internal", "metadata", "metadata.goog", "instance-data", "instance-data.ec2.internal",
    "metadata.azure.com", "metadata.oraclecloud.com", "metadata.packet.net", "metadata.platformequinix.com",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EgressError(pub String);

impl std::fmt::Display for EgressError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

fn e<T>(m: impl Into<String>) -> Result<T, EgressError> {
    Err(EgressError(m.into()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKind {
    Dns(String),
    V4(String),
    V6(String),
}

impl HostKind {
    pub fn host(&self) -> &str {
        match self {
            HostKind::Dns(h) | HostKind::V4(h) | HostKind::V6(h) => h,
        }
    }
    pub fn is_ip(&self) -> bool {
        !matches!(self, HostKind::Dns(_))
    }
}

fn label_ok(l: &str) -> bool {
    let b = l.as_bytes();
    !b.is_empty()
        && b.len() <= 63
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        && b[0] != b'-'
        && b[b.len() - 1] != b'-'
}

/// Validate and classify a host string (already split from port). Errors on anything ambiguous.
pub fn classify_host(raw: &str) -> Result<HostKind, EgressError> {
    if raw.is_empty() {
        return e("empty host");
    }
    if raw.chars().any(|c| matches!(c, '%' | '\0' | '\r' | '\n' | '\t' | ' ' | '\\' | '@' | '/' | '?' | '#') || c.is_control() || !c.is_ascii()) {
        return e(format!("host contains forbidden characters: {raw:?}"));
    }
    let mut h = raw.to_ascii_lowercase();
    if h.starts_with('[') {
        if !h.ends_with(']') {
            return e("unterminated IPv6 literal");
        }
        let inner = &h[1..h.len() - 1];
        if parse_ipv6(inner).is_none() {
            return e(format!("invalid IPv6 literal {raw}"));
        }
        return Ok(HostKind::V6(inner.to_string()));
    }
    if h.ends_with('.') {
        h.pop();
    }
    if h.contains(':') {
        return e(format!("unbracketed ':' in host {raw}"));
    }
    if let Some(v4) = parse_loose_ipv4(&h) {
        return Ok(HostKind::V4(format!("{}.{}.{}.{}", v4[0], v4[1], v4[2], v4[3])));
    }
    if h.len() > 253 {
        return e("host too long");
    }
    let labels: Vec<&str> = h.split('.').collect();
    if labels.iter().any(|l| !label_ok(l)) {
        return e(format!("host is not DNS-safe: {raw:?}"));
    }
    if labels.last().map(|l| l.bytes().all(|b| b.is_ascii_digit())).unwrap_or(false) {
        return e(format!("numeric TLD not allowed: {raw}"));
    }
    Ok(HostKind::Dns(h))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EgressRule {
    pub source: String,
    /// None = any method.
    pub methods: Option<Vec<String>>,
    /// Lowercased host, `*.suffix` wildcard, or canonical IP.
    pub host: String,
    pub host_is_ip: bool,
    pub port: Option<u16>,
    pub path_segments: Vec<String>,
}

pub fn parse_rule(source: &str) -> Result<EgressRule, EgressError> {
    let s = source.trim();
    if s.contains(['\0', '\r', '\n']) {
        return e("rule contains control characters");
    }
    let Some(sp) = s.find(' ').filter(|p| *p > 0) else {
        return e(format!("rule must be \"METHODS host/path\": {source}"));
    };
    let methods_part = &s[..sp];
    let target = s[sp + 1..].trim();
    if target.chars().any(char::is_whitespace) {
        return e(format!("whitespace in rule target: {source}"));
    }
    if target.contains('{') || target.contains('}') {
        return e(format!("unbound variable in rule: {source}"));
    }
    let methods = if methods_part == "*" {
        None
    } else {
        let mut ms = Vec::new();
        for m in methods_part.split(',') {
            let u = m.trim().to_ascii_uppercase();
            if !HTTP_METHODS.contains(&u.as_str()) {
                return e(format!("unknown method {m} in {source}"));
            }
            ms.push(u);
        }
        Some(ms)
    };
    if target.contains("://") {
        return e("rule must not include a scheme");
    }
    let (authority, path) = match target.find('/') {
        Some(i) => (&target[..i], &target[i..]),
        None => (target, "/**"),
    };
    let (mut host_part, mut port) = (authority, None);
    if !authority.starts_with('[') {
        if let Some((h, p)) = authority.rsplit_once(':')
            && !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()) {
                host_part = h;
                port = Some(p.parse::<u32>().map_err(|_| EgressError("invalid port".into()))?);
            }
    } else if let Some(idx) = authority.find("]:") {
        host_part = &authority[..=idx];
        port = Some(authority[idx + 2..].parse::<u32>().map_err(|_| EgressError("invalid port".into()))?);
    }
    if let Some(p) = port
        && !(1..=65535).contains(&p) {
            return e(format!("invalid port in {source}"));
        }
    let (host, host_is_ip) = if let Some(suffix) = host_part.strip_prefix("*.") {
        match classify_host(suffix)? {
            HostKind::Dns(h) => {
                if h.split('.').count() < 2 {
                    return e("wildcard suffix too broad");
                }
                (format!("*.{h}"), false)
            }
            _ => return e("wildcard only allowed on DNS names"),
        }
    } else {
        if host_part.contains('*') {
            return e(format!("wildcard must be a leading \"*.\" label: {source}"));
        }
        let k = classify_host(host_part)?;
        let ip = k.is_ip();
        (ip_canonical_or(k), ip)
    };
    let path_segments: Vec<String> = path.split('/').skip(1).map(String::from).collect();
    for seg in &path_segments {
        if seg == "." || seg == ".." || seg.contains('%') || seg.contains('\\') {
            return e(format!("invalid path segment \"{seg}\" in {source}"));
        }
        if seg.contains("**") && seg != "**" {
            return e(format!("\"**\" must be a whole segment in {source}"));
        }
    }
    Ok(EgressRule { source: source.to_string(), methods, host, host_is_ip, port: port.map(|p| p as u16), path_segments })
}

fn ip_canonical_or(k: HostKind) -> String {
    match &k {
        HostKind::Dns(h) => h.clone(),
        HostKind::V4(h) | HostKind::V6(h) => ip::canonical_ip(h).unwrap_or_else(|| h.clone()),
    }
}

/// Bind `{var}` placeholders. Values must be DNS/path-safe: `[A-Za-z0-9._-]+`, not `.`/`..`.
pub fn bind_vars(rule: &str, vars: &HashMap<String, String>) -> Result<String, EgressError> {
    let mut out = String::new();
    let mut rest = rule;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let Some(end) = rest[start..].find('}') else {
            return e(format!("unterminated variable in rule: {rule}"));
        };
        let name = &rest[start + 1..start + end];
        let Some(val) = vars.get(name) else {
            return e(format!("unbound variable {{{name}}} in rule: {rule}"));
        };
        if val.is_empty() || val == "." || val == ".." || !val.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-') {
            return e(format!("unsafe value for variable {{{name}}}"));
        }
        out.push_str(val);
        rest = &rest[start + end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

#[derive(Debug, Clone)]
pub struct EgressOptions {
    pub allow_ip_literals: bool,
    pub allow_private: bool,
    /// Ports allowed when a rule does not pin one.
    pub allowed_ports: Vec<u16>,
}

impl Default for EgressOptions {
    fn default() -> Self {
        EgressOptions { allow_ip_literals: false, allow_private: false, allowed_ports: vec![80, 443] }
    }
}

#[derive(Debug, Clone)]
pub struct EgressPolicy {
    pub rules: Vec<EgressRule>,
    pub opts: EgressOptions,
}

pub fn compile_policy<S: AsRef<str>>(rules: &[S], opts: EgressOptions) -> Result<EgressPolicy, EgressError> {
    let mut parsed = Vec::new();
    for r in rules {
        let rule = parse_rule(r.as_ref())?;
        if !rule.host.starts_with("*.") {
            if !rule.host_is_ip && METADATA_HOSTNAMES.contains(&rule.host.as_str()) {
                return e(format!("rule targets cloud metadata host: {}", rule.source));
            }
            if rule.host_is_ip {
                if is_metadata_ip(&rule.host) {
                    return e(format!("rule targets cloud metadata address: {}", rule.source));
                }
                if !opts.allow_ip_literals {
                    return e(format!("IP literal rule requires allow_ip_literals: {}", rule.source));
                }
            }
        }
        parsed.push(rule);
    }
    Ok(EgressPolicy { rules: parsed, opts })
}

fn seg_match(pat: &str, seg: &str) -> bool {
    // `*` within a segment
    let parts: Vec<&str> = pat.split('*').collect();
    if parts.len() == 1 {
        return pat == seg;
    }
    let mut pos = 0;
    for (i, p) in parts.iter().enumerate() {
        if i == 0 {
            if !seg.starts_with(p) {
                return false;
            }
            pos = p.len();
        } else if i == parts.len() - 1 {
            return seg.len() >= pos + p.len() && seg[pos..].ends_with(p);
        } else {
            match seg[pos..].find(p) {
                Some(j) => pos += j + p.len(),
                None => return false,
            }
        }
    }
    true
}

pub fn match_path(pattern: &[String], path: &[String]) -> bool {
    fn go(p: &[String], s: &[String]) -> bool {
        let Some(first) = p.first() else { return s.is_empty() };
        if first == "**" {
            return (0..=s.len()).any(|k| go(&p[1..], &s[k..]));
        }
        let Some(seg) = s.first() else { return false };
        if first == "*" {
            return !seg.is_empty() && go(&p[1..], &s[1..]);
        }
        seg_match(first, seg) && go(&p[1..], &s[1..])
    }
    go(pattern, path)
}

pub fn host_matches(rule_host: &str, host: &str) -> bool {
    match rule_host.strip_prefix('*') {
        Some(suffix) => host.len() > suffix.len() && host.ends_with(suffix) && !host[..host.len() - suffix.len()].contains('.'),
        None => rule_host == host,
    }
}

#[derive(Debug, Clone)]
pub struct ParsedUrl {
    pub scheme: String,
    pub host: HostKind,
    pub port: u16,
    pub segments: Vec<String>,
    pub path: String,
}

fn percent_decode(s: &str) -> Result<String, EgressError> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return e("invalid percent-encoding in path");
            }
            let h = std::str::from_utf8(&b[i + 1..i + 3]).map_err(|_| EgressError("invalid percent-encoding in path".into()))?;
            out.push(u8::from_str_radix(h, 16).map_err(|_| EgressError("invalid percent-encoding in path".into()))?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| EgressError("invalid UTF-8 after percent-decoding".into()))
}

pub fn parse_request_url(url: &str) -> Result<ParsedUrl, EgressError> {
    if url.chars().any(|c| matches!(c, '\0' | '\r' | '\n' | '\t' | ' ' | '\\') || c.is_control()) {
        return e("url contains whitespace, control characters or backslashes");
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        return e("malformed url");
    };
    if scheme.is_empty() || !scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b)) {
        return e("malformed url");
    }
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return e(format!("scheme {scheme} not allowed"));
    }
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    let after = &rest[auth_end..];
    if authority.contains('@') {
        return e("userinfo in url is not allowed");
    }
    let mut port: u16 = if scheme == "https" { 443 } else { 80 };
    let host_raw;
    if authority.starts_with('[') {
        let Some(close) = authority.find(']') else { return e("malformed authority") };
        host_raw = &authority[..=close];
        let tail = &authority[close + 1..];
        if !tail.is_empty() {
            let Some(p) = tail.strip_prefix(':') else { return e("malformed authority") };
            port = parse_port(p)?;
        }
    } else {
        match authority.split_once(':') {
            Some((h, p)) => {
                host_raw = h;
                port = parse_port(p)?;
            }
            None => host_raw = authority,
        }
    }
    let host = classify_host(host_raw)?;
    let path_end = after.find(['?', '#']).unwrap_or(after.len());
    let raw_path = if path_end == 0 { "/" } else { &after[..path_end] };
    if !raw_path.starts_with('/') {
        return e("path must be absolute");
    }
    let lower = raw_path.to_ascii_lowercase();
    if ["%2f", "%5c", "%2e", "%00"].iter().any(|x| lower.contains(x)) {
        return e("encoded slash, backslash, dot or NUL in path (smuggling)");
    }
    let decoded = percent_decode(raw_path)?;
    if decoded.chars().any(|c| matches!(c, '\0' | '\r' | '\n' | '\\') || c.is_control()) {
        return e("control characters in decoded path");
    }
    let segments: Vec<String> = decoded.split('/').skip(1).map(String::from).collect();
    for (i, seg) in segments.iter().enumerate() {
        if seg == "." || seg == ".." {
            return e("dot-segment in path (traversal)");
        }
        if seg.is_empty() && i != segments.len() - 1 {
            return e("empty path segment");
        }
    }
    Ok(ParsedUrl { scheme, host, port, segments, path: decoded })
}

fn parse_port(p: &str) -> Result<u16, EgressError> {
    if p.is_empty() || p.len() > 5 || !p.bytes().all(|b| b.is_ascii_digit()) {
        return e("invalid port");
    }
    match p.parse::<u32>() {
        Ok(n) if (1..=65535).contains(&n) => Ok(n as u16),
        _ => e("invalid port"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub allowed: bool,
    pub reason: String,
    pub rule: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub path: Option<String>,
}

fn deny(reason: impl Into<String>) -> Decision {
    Decision { allowed: false, reason: reason.into(), rule: None, host: None, port: None, path: None }
}

pub fn check_egress(policy: &EgressPolicy, method: &str, url: &str) -> Decision {
    let m = method.to_ascii_uppercase();
    if !HTTP_METHODS.contains(&m.as_str()) {
        return deny(format!("method {method:?} not allowed"));
    }
    let u = match parse_request_url(url) {
        Ok(u) => u,
        Err(err) => return deny(err.0),
    };
    let host = match &u.host {
        HostKind::Dns(h) => h.clone(),
        HostKind::V4(h) | HostKind::V6(h) => ip::canonical_ip(h).unwrap_or_else(|| h.clone()),
    };
    let ctx = |mut d: Decision| {
        d.host = Some(host.clone());
        d.port = Some(u.port);
        d.path = Some(u.path.clone());
        d
    };
    match &u.host {
        HostKind::Dns(h) => {
            if METADATA_HOSTNAMES.contains(&h.as_str()) {
                return ctx(deny(format!("cloud metadata host {h} is always blocked")));
            }
            if (h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h.ends_with(".internal") && h.starts_with("metadata")) && !policy.opts.allow_private {
                return ctx(deny(format!("{h} is a local/private name and is blocked")));
            }
        }
        _ => {
            if is_metadata_ip(&host) {
                return ctx(deny(format!("cloud metadata address {host} is always blocked")));
            }
            if !policy.opts.allow_ip_literals {
                return ctx(deny(format!("IP literal host {host} not allowed")));
            }
            if !policy.opts.allow_private && !is_public_ip(&host) {
                return ctx(deny(format!("private/reserved address {host} blocked")));
            }
        }
    }
    for r in &policy.rules {
        if !host_matches(&r.host, &host) {
            continue;
        }
        let port_ok = match r.port {
            Some(p) => p == u.port,
            None => policy.opts.allowed_ports.contains(&u.port),
        };
        if !port_ok {
            continue;
        }
        if let Some(ms) = &r.methods
            && !ms.contains(&m) {
                continue;
            }
        if !match_path(&r.path_segments, &u.segments) {
            continue;
        }
        let mut d = ctx(deny("matched allowlist rule"));
        d.allowed = true;
        d.rule = Some(r.source.clone());
        return d;
    }
    ctx(deny(format!("no allowlist rule matches {m} {host}:{}{}", u.port, u.path)))
}

/// Full RPC-level check: bind vars, compile (IP-literal rules are the explicit opt-in for IP literals),
/// match, then validate resolved IPs (+ optional pin cache). Fail-closed on any invalid rule.
pub fn check_request(
    rules: &[String],
    vars: &HashMap<String, String>,
    method: &str,
    url: &str,
    resolved_ips: &[String],
    pins: Option<(&DnsPinCache, u64)>,
) -> Decision {
    let mut bound = Vec::new();
    for r in rules {
        match bind_vars(r, vars) {
            Ok(b) => bound.push(b),
            Err(err) => return deny(format!("invalid egress rule: {err}")),
        }
    }
    let explicit_ip = bound.iter().filter_map(|r| parse_rule(r).ok()).any(|r| r.host_is_ip);
    let opts = EgressOptions { allow_ip_literals: explicit_ip, ..EgressOptions::default() };
    let policy = match compile_policy(&bound, opts) {
        Ok(p) => p,
        Err(err) => return deny(format!("invalid egress rule: {err}")),
    };
    let mut d = check_egress(&policy, method, url);
    if !d.allowed {
        return d;
    }
    let host = d.host.clone().unwrap_or_default();
    let is_ip = ip::classify_ip(&host).is_some();
    if resolved_ips.is_empty() {
        if !is_ip {
            d.reason.push_str("; DNS not pinned (no resolved_ips supplied)");
        }
        return d;
    }
    if is_ip {
        // literal: the "resolved" address must be the literal itself
        let canon = ip::canonical_ip(&host);
        if resolved_ips.iter().any(|r| ip::canonical_ip(r) != canon) {
            return Decision { allowed: false, reason: "resolved address differs from IP literal".into(), ..d };
        }
        return d;
    }
    let r = match pins {
        Some((cache, now)) => cache.check(&host, resolved_ips, now),
        None => check_resolved_ips(&host, resolved_ips, None, false),
    };
    if !r.ok {
        return Decision { allowed: false, reason: r.reason.unwrap_or_else(|| "DNS check failed".into()), ..d };
    }
    d.reason.push_str("; DNS answers public and pinned");
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> EgressPolicy {
        compile_policy(
            &[
                "GET,POST api.github.com/repos/acme/**",
                "GET registry.mirror.aeip.internal/**",
                "POST model-relay.aeip.internal/v1/messages",
                "GET *.cdn.example.com/assets/*.js",
                "GET files.example.com:8443/pub/*",
            ],
            EgressOptions::default(),
        )
        .unwrap()
    }
    fn ok(m: &str, u: &str) -> Decision {
        check_egress(&policy(), m, u)
    }
    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn parses_rules() {
        let r = parse_rule("GET,POST api.github.com/repos/acme/**").unwrap();
        assert_eq!(r.methods, Some(s(&["GET", "POST"])));
        assert_eq!(r.host, "api.github.com");
        assert_eq!(r.path_segments, s(&["repos", "acme", "**"]));
        assert_eq!(parse_rule("* Example.COM.").unwrap().host, "example.com");
        assert_eq!(parse_rule("* example.com").unwrap().path_segments, s(&["**"]));
        assert_eq!(parse_rule("GET example.com:8080/x").unwrap().port, Some(8080));
    }

    #[test]
    fn rejects_bad_rules() {
        for bad in [
            "FETCH example.com/x", "GET", "GET https://example.com/x", "GET exa%6dple.com/x", "GET user@example.com/x",
            "GET example.com/../x", "GET example.com/a**", "GET ex*ample.com/x", "GET *.com/x",
            "GET api.github.com/repos/{org}/**", "GET exam ple.com/x", "GET example.com/%2e%2e/x", "GET exa\u{0}mple.com",
            "GET exa\r\nmple.com",
        ] {
            assert!(parse_rule(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn ip_and_metadata_rules() {
        assert!(compile_policy(&["GET 10.0.0.1/x"], EgressOptions::default()).unwrap_err().0.contains("allow_ip_literals"));
        assert!(compile_policy(&["GET 10.0.0.1/x"], EgressOptions { allow_ip_literals: true, ..Default::default() }).is_ok());
        let both = EgressOptions { allow_ip_literals: true, allow_private: true, ..Default::default() };
        assert!(compile_policy(&["GET 169.254.169.254/x"], both).unwrap_err().0.contains("metadata"));
        assert!(compile_policy(&["GET metadata.google.internal/x"], EgressOptions::default()).unwrap_err().0.contains("metadata"));
        assert!(compile_policy(&["GET [::1]/x"], EgressOptions::default()).unwrap_err().0.contains("allow_ip_literals"));
    }

    #[test]
    fn binds_vars() {
        let mut v = HashMap::new();
        v.insert("org".to_string(), "acme".to_string());
        assert_eq!(bind_vars("GET api.github.com/repos/{org}/**", &v).unwrap(), "GET api.github.com/repos/acme/**");
        v.insert("org".to_string(), "ac/me".to_string());
        assert!(bind_vars("GET api.github.com/repos/{org}/**", &v).unwrap_err().0.contains("unsafe"));
        assert!(bind_vars("GET api.github.com/{x}", &HashMap::new()).is_err());
    }

    #[test]
    fn glob_semantics() {
        assert!(match_path(&s(&["a", "*"]), &s(&["a", "b"])));
        assert!(!match_path(&s(&["a", "*"]), &s(&["a", "b", "c"])));
        assert!(match_path(&s(&["a", "**"]), &s(&["a"])));
        assert!(match_path(&s(&["a", "**", "z"]), &s(&["a", "b", "c", "z"])));
        assert!(match_path(&s(&["*.js"]), &s(&["app.js"])));
        assert!(!match_path(&s(&["*.js"]), &s(&["app.css"])));
    }

    #[test]
    fn allows_matching() {
        assert!(ok("GET", "https://api.github.com/repos/acme/web/pulls").allowed);
        assert!(ok("post", "https://API.GitHub.com./repos/acme/web/issues?x=1").allowed);
        assert_eq!(ok("POST", "https://model-relay.aeip.internal/v1/messages").rule.as_deref(), Some("POST model-relay.aeip.internal/v1/messages"));
        assert!(ok("GET", "https://a.cdn.example.com/assets/app.js").allowed);
        assert!(ok("GET", "https://files.example.com:8443/pub/x.tgz").allowed);
        assert!(ok("GET", "https://api.github.com:443/repos/acme/x").allowed);
    }

    #[test]
    fn denies_non_matching() {
        for (m, u) in [
            ("DELETE", "https://api.github.com/repos/acme/web"),
            ("GET", "https://api.github.com/repos/evil/web"),
            ("GET", "https://model-relay.aeip.internal/v1/messages"),
            ("GET", "https://api.github.com:8443/repos/acme/x"),
            ("GET", "https://a.b.cdn.example.com/assets/app.js"),
            ("GET", "https://cdn.example.com/assets/app.js"),
            ("GET", "https://api.github.com.evil.com/repos/acme/x"),
            ("GET", "ftp://api.github.com/repos/acme/x"),
            ("TRACE", "https://api.github.com/repos/acme/x"),
        ] {
            assert!(!ok(m, u).allowed, "{m} {u}");
        }
    }

    #[test]
    fn rejects_smuggling() {
        for u in [
            "https://evil.com@api.github.com/repos/acme/x",
            "https://api.github.com%2f@evil.com/repos/acme/x",
            "https://api.github.com/repos/acme/../evil/x",
            "https://api.github.com/repos/acme/%2e%2e/evil",
            "https://api.github.com/repos/acme%2fevil/x",
            "https://api.github.com/repos/acme/x%00",
            "https://api.github.com/repos/acme/x\r\nHost: evil.com",
            "https://api.github.com\\@evil.com/repos/acme/x",
            "https://api.github.com /repos/acme/x",
            "https://api.github.com/repos//acme/x",
            "https://api.gith%75b.com/repos/acme/x",
            "https://api.github.com/repos/acme/%zz",
            "https://api.github.com/repos/acme/%",
            "https://user:pw@api.github.com/repos/acme/x",
            "https://api.github.com:0/repos/acme/x",
            "https://api.github.com:99999/repos/acme/x",
            "https://api.github.com/repos/acme/x\u{0}",
        ] {
            assert!(!ok("GET", u).allowed, "{u:?}");
        }
    }

    #[test]
    fn blocks_metadata_and_private_ips() {
        let open = compile_policy(&["* meta.example.com/**"], EgressOptions { allow_ip_literals: true, ..Default::default() }).unwrap();
        for u in [
            "http://169.254.169.254/latest/meta-data/", "http://2852039166/latest", "http://0xa9fea9fe/",
            "http://0251.0376.0251.0376/", "http://[::ffff:169.254.169.254]/", "http://metadata.google.internal/computeMetadata/v1/",
            "http://[fd00:ec2::254]/",
        ] {
            let d = check_egress(&open, "GET", u);
            assert!(!d.allowed, "{u}");
            assert!(d.reason.contains("metadata"), "{u}: {}", d.reason);
        }
        for u in [
            "http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://10.1.2.3/", "http://192.168.0.1/",
            "http://[::1]/", "http://[fd00::1]/", "http://100.64.0.1/", "http://localhost/", "http://[fe80::1]/",
        ] {
            assert!(!check_egress(&open, "GET", u).allowed, "{u}");
        }
        assert!(check_egress(&policy(), "GET", "http://8.8.8.8/").reason.contains("IP literal"));
        let ip_ok = compile_policy(&["GET 8.8.8.8/**", "GET 10.0.0.5/**"], EgressOptions { allow_ip_literals: true, ..Default::default() }).unwrap();
        assert!(check_egress(&ip_ok, "GET", "http://8.8.8.8/dns").allowed);
        assert!(!check_egress(&ip_ok, "GET", "http://10.0.0.5/x").allowed);
        let private = compile_policy(&["GET 10.0.0.5/**"], EgressOptions { allow_ip_literals: true, allow_private: true, ..Default::default() }).unwrap();
        assert!(check_egress(&private, "GET", "http://10.0.0.5/x").allowed);
        assert!(!check_egress(&private, "GET", "http://169.254.169.254/x").allowed);
    }

    #[test]
    fn classify_host_disguised() {
        assert_eq!(classify_host("2130706433").unwrap(), HostKind::V4("127.0.0.1".into()));
        assert_eq!(classify_host("0x7f.1").unwrap(), HostKind::V4("127.0.0.1".into()));
        assert_eq!(classify_host("0177.0.0.1").unwrap(), HostKind::V4("127.0.0.1".into()));
        assert!(classify_host("1.2.3.999").is_err());
        assert!(classify_host("a_b.com").is_err());
        assert!(classify_host("exämple.com").is_err());
        assert!(matches!(classify_host("[2606:4700::1111]").unwrap(), HostKind::V6(_)));
    }

    #[test]
    fn request_level() {
        let mut vars = HashMap::new();
        vars.insert("org".into(), "acme".into());
        let rules = s(&["GET,POST api.github.com/repos/{org}/**"]);
        let d = check_request(&rules, &vars, "GET", "https://api.github.com/repos/acme/x", &s(&["140.82.112.6"]), None);
        assert!(d.allowed, "{}", d.reason);
        assert_eq!(d.rule.as_deref(), Some("GET,POST api.github.com/repos/acme/**"));
        let d = check_request(&rules, &vars, "GET", "https://api.github.com/repos/acme/x", &s(&["10.0.0.1"]), None);
        assert!(!d.allowed);
        let d = check_request(&rules, &HashMap::new(), "GET", "https://api.github.com/repos/acme/x", &[], None);
        assert!(!d.allowed && d.reason.contains("invalid egress rule"));
        // IP literals only when a rule names the IP explicitly
        let d = check_request(&s(&["GET 8.8.8.8/**"]), &HashMap::new(), "GET", "http://8.8.8.8/x", &[], None);
        assert!(d.allowed);
        let d = check_request(&s(&["GET 8.8.8.8/**"]), &HashMap::new(), "GET", "http://8.8.4.4/x", &[], None);
        assert!(!d.allowed);
    }
}
