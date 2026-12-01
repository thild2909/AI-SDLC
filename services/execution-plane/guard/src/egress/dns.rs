//! Connect-time DNS pinning (docs/03 §8.2 "DNS re-resolve & pin lúc connect"):
//! every resolved address must be public (no private/loopback/link-local/metadata), and within the
//! pin TTL the re-resolved set must stay a subset of the pinned set (anti DNS-rebinding).
use super::ip::{canonical_ip, is_metadata_ip, is_public_ip};
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinResult {
    pub ok: bool,
    pub ips: Vec<String>,
    pub reason: Option<String>,
}

fn fail(reason: String, ips: Vec<String>) -> PinResult {
    PinResult { ok: false, ips, reason: Some(reason) }
}

/// Validate a resolver answer; `pinned` (if any) must contain every answered address.
pub fn check_resolved_ips(host: &str, raw: &[String], pinned: Option<&[String]>, allow_private: bool) -> PinResult {
    if raw.is_empty() {
        return fail("host resolved to no addresses".into(), vec![]);
    }
    let mut ips = Vec::new();
    for ip in raw {
        let Some(canon) = canonical_ip(ip.trim()) else {
            return fail(format!("resolver returned invalid address {ip:?}"), vec![]);
        };
        if is_metadata_ip(&canon) {
            return fail(format!("{host} resolves to cloud metadata address {ip}"), vec![]);
        }
        if !allow_private && !is_public_ip(&canon) {
            return fail(format!("{host} resolves to non-public address {ip}"), vec![]);
        }
        ips.push(canon);
    }
    ips.sort();
    ips.dedup();
    if let Some(p) = pinned {
        let set: Vec<String> = p.iter().map(|x| canonical_ip(x).unwrap_or_else(|| x.clone())).collect();
        let drift: Vec<&String> = ips.iter().filter(|ip| !set.contains(ip)).collect();
        if !drift.is_empty() {
            let d: Vec<&str> = drift.iter().map(|s| s.as_str()).collect();
            return fail(format!("DNS answer changed since pin (rebinding?): {}", d.join(",")), ips);
        }
    }
    PinResult { ok: true, ips, reason: None }
}

#[derive(Debug, Clone)]
struct Pin {
    ips: Vec<String>,
    until: u64,
}

/// First successful answer for a host is pinned for `ttl_sec`; later answers must stay within the pin.
#[derive(Debug)]
pub struct DnsPinCache {
    ttl_sec: u64,
    max_entries: usize,
    allow_private: bool,
    pins: Mutex<HashMap<String, Pin>>,
}

impl DnsPinCache {
    pub fn new(ttl_sec: u64) -> Self {
        DnsPinCache { ttl_sec, max_entries: 100_000, allow_private: false, pins: Mutex::new(HashMap::new()) }
    }

    pub fn with_allow_private(mut self, allow: bool) -> Self {
        self.allow_private = allow;
        self
    }

    fn key(host: &str) -> String {
        host.trim_end_matches('.').to_ascii_lowercase()
    }

    /// `now` is unix seconds.
    pub fn check(&self, host: &str, answer: &[String], now: u64) -> PinResult {
        let key = Self::key(host);
        let mut pins = self.pins.lock().unwrap_or_else(|p| p.into_inner());
        let live = pins.get(&key).filter(|p| p.until > now).cloned();
        let r = check_resolved_ips(&key, answer, live.as_ref().map(|p| p.ips.as_slice()), self.allow_private);
        if r.ok && live.is_none() && self.ttl_sec > 0 {
            if pins.len() >= self.max_entries {
                pins.retain(|_, p| p.until > now);
                if pins.len() >= self.max_entries {
                    pins.clear();
                }
            }
            pins.insert(key, Pin { ips: r.ips.clone(), until: now + self.ttl_sec });
        }
        r
    }

    pub fn pinned(&self, host: &str) -> Option<Vec<String>> {
        self.pins.lock().unwrap_or_else(|p| p.into_inner()).get(&Self::key(host)).map(|p| p.ips.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn accepts_public_stable() {
        let r = check_resolved_ips("api.github.com", &s(&["140.82.112.6", "140.82.112.5"]), None, false);
        assert_eq!(r, PinResult { ok: true, ips: s(&["140.82.112.5", "140.82.112.6"]), reason: None });
    }

    #[test]
    fn rejects_private_metadata_empty_invalid() {
        assert!(!check_resolved_ips("x", &s(&["8.8.8.8", "10.0.0.1"]), None, false).ok);
        assert!(check_resolved_ips("x", &s(&["169.254.169.254"]), None, true).reason.unwrap().contains("metadata"));
        assert!(check_resolved_ips("x", &[], None, false).reason.unwrap().contains("no addresses"));
        assert!(!check_resolved_ips("x", &s(&["bogus"]), None, false).ok);
        assert!(check_resolved_ips("x", &s(&["10.0.0.1"]), None, true).ok);
    }

    #[test]
    fn rejects_rebinding() {
        let r = check_resolved_ips("x", &s(&["1.1.1.1", "9.9.9.9"]), Some(&s(&["1.1.1.1"])), false);
        assert!(!r.ok);
        assert!(r.reason.unwrap().contains("rebinding"));
    }

    #[test]
    fn cache_pins_until_ttl() {
        let c = DnsPinCache::new(60);
        assert!(c.check("Host.example.", &s(&["1.1.1.1"]), 0).ok);
        assert_eq!(c.pinned("host.example"), Some(s(&["1.1.1.1"])));
        assert!(!c.check("host.example", &s(&["8.8.8.8"]), 10).ok);
        assert!(!c.check("host.example", &s(&["127.0.0.1"]), 10).ok);
        assert!(c.check("host.example", &s(&["1.1.1.1"]), 59).ok);
        assert!(c.check("host.example", &s(&["8.8.8.8"]), 61).ok);
        assert_eq!(c.pinned("host.example"), Some(s(&["8.8.8.8"])));
    }
}
