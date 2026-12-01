//! Secret / PII scanner and redactor (port of aeip `policy/src/redaction.ts` + `sandbox` token shapes,
//! plus a Shannon-entropy detector for generic credential assignments).
//!
//! Rules run in priority order; a later match overlapping an earlier one is ignored. Offsets in
//! [`Finding`] are **Unicode scalar (char) offsets**, `end` exclusive. Previews never contain the secret.
use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub kind: &'static str,
    /// char offset of the redacted span
    pub start: usize,
    pub end: usize,
    pub preview: String,
    pub pii: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanResult {
    pub findings: Vec<Finding>,
    /// Redacted text (only when requested; otherwise empty).
    pub redacted: String,
}

type Validator = fn(&str) -> bool;

struct Rule {
    kind: &'static str,
    re: Regex,
    pii: bool,
    /// capture group holding the secret (0 = whole match)
    group: usize,
    validate: Option<Validator>,
}

fn rule(kind: &'static str, re: &str, group: usize, pii: bool, validate: Option<Validator>) -> Rule {
    Rule { kind, re: Regex::new(re).unwrap_or_else(|e| panic!("bad static regex for {kind}: {e}")), pii, group, validate }
}

/// Shannon entropy in bits per character.
pub fn shannon_entropy(s: &str) -> f64 {
    let n = s.chars().count();
    if n == 0 {
        return 0.0;
    }
    let mut counts: std::collections::HashMap<char, usize> = std::collections::HashMap::new();
    for c in s.chars() {
        *counts.entry(c).or_default() += 1;
    }
    counts.values().map(|&c| {
        let p = c as f64 / n as f64;
        -p * p.log2()
    }).sum()
}

/// Minimum entropy (bits/char) for the generic high-entropy assignment detector.
pub const ENTROPY_THRESHOLD: f64 = 3.5;
pub const ENTROPY_MIN_LEN: usize = 16;

fn high_entropy(v: &str) -> bool {
    let v = v.trim_matches(|c| c == '"' || c == '\'');
    let has_digit = v.chars().filter(|c| c.is_ascii_digit()).count() >= 2;
    let has_alpha = v.chars().any(|c| c.is_ascii_alphabetic());
    // snake_case / kebab-case / dotted identifiers are names, not secrets
    let identifier = v.split(['_', '-', '.']).filter(|s| !s.is_empty()).count() >= 2
        && v.split(['_', '-', '.']).all(|s| s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()) && s.len() <= 12);
    if identifier {
        return false;
    }
    let placeholder = v.starts_with("msn_cred_") || v.starts_with("${") || v.contains("REDACTED") || v.chars().all(|c| c == 'x' || c == 'X' || c == '*');
    v.chars().count() >= ENTROPY_MIN_LEN && has_digit && has_alpha && !placeholder && shannon_entropy(v) >= ENTROPY_THRESHOLD
}

pub fn luhn(raw: &str) -> bool {
    let d: Vec<u32> = raw.chars().filter(|c| c.is_ascii_digit()).filter_map(|c| c.to_digit(10)).collect();
    if raw.chars().any(|c| !(c.is_ascii_digit() || c == ' ' || c == '-')) || !(13..=19).contains(&d.len()) {
        return false;
    }
    if d.iter().all(|x| *x == d[0]) {
        return false;
    }
    let mut sum = 0;
    for (i, n) in d.iter().rev().enumerate() {
        let mut n = *n;
        if i % 2 == 1 {
            n *= 2;
            if n > 9 {
                n -= 9;
            }
        }
        sum += n;
    }
    sum % 10 == 0
}

fn ssn_valid(s: &str) -> bool {
    let p: Vec<&str> = s.split('-').collect();
    p.len() == 3 && p[0] != "000" && p[0] != "666" && !p[0].starts_with('9') && p[1] != "00" && p[2] != "0000"
}

static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    vec![
        rule("private_key", r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|\z)", 0, false, None),
        rule("aws_access_key", r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA|A3T[A-Z0-9])[0-9A-Z]{16}\b", 0, false, None),
        rule("aws_secret_key", r#"(?i)(?:aws_secret_access_key|aws_secret_key|secretaccesskey)["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})"#, 1, false, None),
        rule("github_token", r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b", 0, false, None),
        rule("gitlab_token", r"\b(?:glpat|gldt|glrt|glptt|glcbt|glsoat)-[A-Za-z0-9_-]{20,}\b", 0, false, None),
        rule("slack_token", r"\bxox[abposre]-[A-Za-z0-9-]{10,}\b", 0, false, None),
        rule("slack_webhook", r"https://hooks\.slack\.com/(?:services|workflows)/[A-Za-z0-9/_-]{20,}", 0, false, None),
        rule("anthropic_key", r"\bsk-ant-(?:api|admin)?\d*-?[A-Za-z0-9_-]{20,}", 0, false, None),
        rule("openai_key", r"\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}", 0, false, None),
        rule("google_api_key", r"\bAIza[0-9A-Za-z_-]{35}\b", 0, false, None),
        rule("stripe_key", r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b", 0, false, None),
        rule("npm_token", r"\bnpm_[A-Za-z0-9]{36}\b", 0, false, None),
        rule("pypi_token", r"\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}", 0, false, None),
        rule("jwt", r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", 0, false, None),
        rule("bearer_token", r"\b[Bb]earer\s+([A-Za-z0-9._~+/-]{16,}=*)", 1, false, None),
        rule("basic_auth", r"\b[Bb]asic\s+([A-Za-z0-9+/]{16,}={0,2})", 1, false, None),
        rule("connection_string", r"(?i)\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver)://[^:\s/@]+:([^@\s]+)@", 1, false, None),
        rule("url_credentials", r"(?i)\bhttps?://[^:\s/@]+:([^@\s/]{3,})@", 1, false, None),
        rule(
            "credential_assignment",
            r#"(?i)\b(?:password|passwd|pwd|secret|client_secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key)\b["']?\s*[:=]\s*["']?([^\s"',;]{6,})"#,
            1,
            false,
            None,
        ),
        rule(
            "high_entropy_secret",
            r#"(?i)\b[A-Za-z0-9_.-]*(?:key|token|secret|pass|cred|auth|sig|signature|salt)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?([A-Za-z0-9+/=_.~-]{16,})"#,
            1,
            false,
            Some(high_entropy),
        ),
        rule("email", r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b", 0, true, None),
        rule("credit_card", r"\b(?:\d[ -]?){12,18}\d\b", 0, true, Some(luhn)),
        rule("ssn", r"\b\d{3}-\d{2}-\d{4}\b", 0, true, Some(ssn_valid)),
        rule("phone", r"(?:\+\d{1,3}[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b", 0, true, None),
        rule("iban", r"\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b", 0, true, None),
    ]
});

fn preview(kind: &str, secret: &str) -> String {
    let n = secret.chars().count();
    let head: String = if n >= 12 { secret.chars().take(4).collect() } else { String::new() };
    let head = if kind == "private_key" { "-----".to_string() } else { head };
    format!("{head}…[{kind}, {n} chars]")
}

/// Scan text for secrets (always) and PII (`include_pii`); optionally produce redacted text.
pub fn scan(text: &str, redact: bool, include_pii: bool) -> ScanResult {
    // (byte_start, byte_end, kind, pii)
    let mut spans: Vec<(usize, usize, &'static str, bool)> = Vec::new();
    for r in RULES.iter() {
        if r.pii && !include_pii {
            continue;
        }
        for caps in r.re.captures_iter(text) {
            let Some(m) = caps.get(r.group).or_else(|| caps.get(0)) else { continue };
            let whole = caps.get(0).map(|w| w.as_str()).unwrap_or("");
            if let Some(v) = r.validate {
                let subject = if r.group == 0 { whole } else { m.as_str() };
                if !v(subject) {
                    continue;
                }
            }
            if m.as_str().contains("[REDACTED") || m.as_str().starts_with("msn_cred_") {
                continue;
            }
            let (s, e) = (m.start(), m.end());
            if s == e || spans.iter().any(|(a, b, _, _)| s < *b && *a < e) {
                continue;
            }
            spans.push((s, e, r.kind, r.pii));
        }
    }
    spans.sort_by_key(|x| x.0);
    let mut findings = Vec::new();
    let mut out = String::new();
    let mut last = 0;
    // byte → char offset conversion in one pass
    let mut char_at = std::collections::HashMap::new();
    {
        let wanted: std::collections::BTreeSet<usize> = spans.iter().flat_map(|(s, e, _, _)| [*s, *e]).collect();
        let mut ci = 0;
        for (bi, _) in text.char_indices() {
            if wanted.contains(&bi) {
                char_at.insert(bi, ci);
            }
            ci += 1;
        }
        char_at.insert(text.len(), ci);
    }
    for (s, e, kind, pii) in &spans {
        let secret = &text[*s..*e];
        findings.push(Finding { kind, start: char_at[s], end: char_at[e], preview: preview(kind, secret), pii: *pii });
        if redact {
            out.push_str(&text[last..*s]);
            out.push_str(&format!("[REDACTED:{kind}]"));
            last = *e;
        }
    }
    if redact {
        out.push_str(&text[last..]);
    }
    ScanResult { findings, redacted: out }
}

pub const REDACTED: &str = "[REDACTED]";

/// Replace every occurrence of known secrets (longest first; ≥ 4 chars) and common token shapes.
/// Used to scrub upstream responses / tool output flowing back to the sandbox.
pub fn redact_known_secrets<S: AsRef<str>>(text: &str, known: &[S]) -> String {
    let mut secrets: Vec<&str> = known.iter().map(|s| s.as_ref()).filter(|s| s.chars().count() >= 4).collect();
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    secrets.dedup();
    let mut out = text.to_string();
    for s in secrets {
        out = out.replace(s, REDACTED);
        // also common encodings of the secret
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, s.as_bytes());
        if b64.len() >= 8 {
            out = out.replace(&b64, REDACTED);
        }
    }
    let r = scan(&out, true, false);
    if r.findings.is_empty() { out } else { r.redacted }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(t: &str, pii: bool) -> Vec<&'static str> {
        scan(t, false, pii).findings.iter().map(|f| f.kind).collect()
    }

    #[test]
    fn detects_token_shapes() {
        let cases = [
            ("github ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "github_token"),
            ("pat github_pat_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", "github_token"),
            ("aws AKIAABCDEFGHIJKLMNOP", "aws_access_key"),
            ("slack xoxb-1234567890-abcdef", "slack_token"),
            ("gl glpat-abcdefghij0123456789xyz", "gitlab_token"),
            ("key sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345", "anthropic_key"),
            ("key sk-proj-abcdefghijklmnopqrstuvwxyz012345", "openai_key"),
            ("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "jwt"),
            ("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----", "private_key"),
            ("aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "aws_secret_key"),
            ("DATABASE_URL=postgres://app:s3cr3tpw@db:5432/x", "connection_string"),
            ("password: hunter2secret", "credential_assignment"),
            ("Authorization: Bearer abcdefghijklmnop1234", "bearer_token"),
            ("STRIPE=sk_live_abcdefghijklmnop1234", "stripe_key"),
        ];
        for (t, k) in cases {
            assert!(kinds(t, false).contains(&k), "{t}: {:?}", kinds(t, false));
        }
    }

    #[test]
    fn entropy_detector() {
        assert!(kinds("MY_SERVICE_TOKEN=Zx8qP3rT9vLm2Kd7Wn4Bc6Hy", false).contains(&"high_entropy_secret"));
        assert!(kinds("MY_SERVICE_TOKEN=aaaaaaaaaaaaaaaaaaaaaaaa", false).is_empty());
        assert!(kinds("CACHE_KEY_PREFIX=users_by_email_v1", false).is_empty());
        assert!(shannon_entropy("aaaa") < 0.01);
        assert!(shannon_entropy("abcdefgh") > 2.9);
    }

    #[test]
    fn pii_only_when_requested() {
        let t = "mail bob@example.com card 4111 1111 1111 1111 bad 4111 1111 1111 1112 ssn 123-45-6789 tel (555) 123-4567";
        assert!(kinds(t, false).is_empty());
        let k = kinds(t, true);
        assert_eq!(k, vec!["email", "credit_card", "ssn", "phone"]);
        assert!(!kinds("ssn 000-12-3456", true).contains(&"ssn"));
    }

    #[test]
    fn redacts_and_keeps_offsets_in_chars() {
        let t = "héllo ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!";
        let r = scan(t, true, false);
        assert_eq!(r.redacted, "héllo [REDACTED:github_token]!");
        let f = &r.findings[0];
        assert_eq!(f.start, 6);
        assert_eq!(f.end, 6 + 40);
        assert!(!f.preview.contains("aaaaaaaa"));
        // prefixes are kept for group rules
        let r = scan("password=hunter2secret ok", true, false);
        assert_eq!(r.redacted, "password=[REDACTED:credential_assignment] ok");
        // idempotent
        assert!(scan(&r.redacted, true, false).findings.is_empty());
    }

    #[test]
    fn known_secret_redaction_ported() {
        let text = [
            format!("github ghp_{}", "a".repeat(36)), format!("pat github_pat_{}", "B".repeat(30)), "aws AKIAABCDEFGHIJKLMNOP".into(),
            "slack xoxb-1234567890-abc".into(), "custom hunter2secret".into(), "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----".into(),
        ]
        .join("\n");
        let out = redact_known_secrets(&text, &["hunter2secret"]);
        for bad in ["ghp_a", "github_pat_B", "AKIAABCD", "xoxb-", "hunter2secret", "abc\n"] {
            assert!(!out.contains(bad), "{bad} in {out}");
        }
        let out = redact_known_secrets("ab longsecretvalue msn_cred_00000000000000000000000000000000", &["ab", "longsecretvalue"]);
        assert_eq!(out, "ab [REDACTED] msn_cred_00000000000000000000000000000000");
    }
}
