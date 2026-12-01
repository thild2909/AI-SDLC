//! IP parsing/classification (port of aeip `sandbox/src/dns-pin.ts`).

/// Strict dotted-quad decimal IPv4 (no leading zeros).
pub fn parse_ipv4(s: &str) -> Option<[u8; 4]> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut out = [0u8; 4];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|b| b.is_ascii_digit()) || (p.len() > 1 && p.starts_with('0')) {
            return None;
        }
        out[i] = p.parse::<u16>().ok().filter(|v| *v <= 255)? as u8;
    }
    Some(out)
}

/// Lenient inet_aton-style IPv4 (1–4 parts, decimal / 0-octal / 0x-hex) as accepted by many HTTP
/// clients — used to detect IP literals disguised as hostnames (2130706433, 0x7f.1, 0177.0.0.1).
pub fn parse_loose_ipv4(s: &str) -> Option<[u8; 4]> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.is_empty() || parts.len() > 4 || parts.iter().any(|p| p.is_empty()) {
        return None;
    }
    let mut nums: Vec<u64> = Vec::new();
    for p in &parts {
        let lower = p.to_ascii_lowercase();
        let n = if let Some(h) = lower.strip_prefix("0x") {
            if h.is_empty() {
                0
            } else if h.bytes().all(|b| b.is_ascii_hexdigit()) && h.len() <= 16 {
                u64::from_str_radix(h, 16).ok()?
            } else {
                return None;
            }
        } else if lower.len() > 1 && lower.starts_with('0') && lower.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
            u64::from_str_radix(&lower[1..], 8).ok()?
        } else if lower.bytes().all(|b| b.is_ascii_digit()) && (lower == "0" || !lower.starts_with('0')) && lower.len() <= 20 {
            lower.parse::<u64>().ok()?
        } else {
            return None;
        };
        nums.push(n);
    }
    let last = nums.pop()?;
    if nums.iter().any(|n| *n > 255) {
        return None;
    }
    let rem = 4 - nums.len() as u32;
    let last_max: u64 = (1u64 << (8 * rem)) - 1;
    if last > last_max {
        return None;
    }
    let mut out = [0u8; 4];
    for (i, n) in nums.iter().enumerate() {
        out[i] = *n as u8;
    }
    for k in 0..rem {
        let shift = 8 * (rem - 1 - k);
        out[nums.len() + k as usize] = ((last >> shift) & 0xff) as u8;
    }
    Some(out)
}

/// IPv6 (no brackets, no zone) → 8 groups. Supports `::` and an embedded IPv4 tail.
pub fn parse_ipv6(input: &str) -> Option<[u16; 8]> {
    let mut s = input.to_ascii_lowercase();
    if s.is_empty() || !s.contains(':') || !s.bytes().all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.') {
        return None;
    }
    let last_colon = s.rfind(':')?;
    let tail = &s[last_colon + 1..];
    if tail.contains('.') {
        let v4 = parse_ipv4(tail)?;
        s = format!("{}{:x}:{:x}", &s[..=last_colon], (v4[0] as u16) << 8 | v4[1] as u16, (v4[2] as u16) << 8 | v4[3] as u16);
    }
    if s.contains('.') {
        return None;
    }
    let dbl: Vec<&str> = s.split("::").collect();
    if dbl.len() > 2 {
        return None;
    }
    let groups = |x: &str| -> Option<Vec<u16>> {
        if x.is_empty() {
            return Some(vec![]);
        }
        x.split(':')
            .map(|g| if g.is_empty() || g.len() > 4 { None } else { u16::from_str_radix(g, 16).ok() })
            .collect()
    };
    let head = groups(dbl[0])?;
    let rest = if dbl.len() == 2 { groups(dbl[1])? } else { vec![] };
    let total = head.len() + rest.len();
    let mut out = [0u16; 8];
    if dbl.len() == 2 {
        if total > 7 {
            return None;
        }
        out[..head.len()].copy_from_slice(&head);
        out[8 - rest.len()..].copy_from_slice(&rest);
    } else {
        if total != 8 {
            return None;
        }
        out.copy_from_slice(&head);
    }
    Some(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ip {
    V4([u8; 4]),
    V6([u16; 8]),
}

pub fn classify_ip(ip: &str) -> Option<Ip> {
    if let Some(v4) = parse_ipv4(ip) {
        return Some(Ip::V4(v4));
    }
    let bare = ip.strip_prefix('[').and_then(|x| x.strip_suffix(']')).unwrap_or(ip);
    parse_ipv6(bare).map(Ip::V6)
}

/// Canonical textual form (for set comparison).
pub fn canonical_ip(ip: &str) -> Option<String> {
    Some(match classify_ip(ip)? {
        Ip::V4(o) => format!("{}.{}.{}.{}", o[0], o[1], o[2], o[3]),
        Ip::V6(g) => g.iter().map(|x| format!("{x:x}")).collect::<Vec<_>>().join(":"),
    })
}

fn in_v4(o: [u8; 4], base: [u8; 4], bits: u32) -> bool {
    let n = u32::from_be_bytes(o);
    let b = u32::from_be_bytes(base);
    let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
    n & mask == b & mask
}

const NON_PUBLIC_V4: &[([u8; 4], u32)] = &[
    ([0, 0, 0, 0], 8),
    ([10, 0, 0, 0], 8),
    ([100, 64, 0, 0], 10),
    ([127, 0, 0, 0], 8),
    ([169, 254, 0, 0], 16),
    ([172, 16, 0, 0], 12),
    ([192, 0, 0, 0], 24),
    ([192, 0, 2, 0], 24),
    ([192, 88, 99, 0], 24),
    ([192, 168, 0, 0], 16),
    ([198, 18, 0, 0], 15),
    ([198, 51, 100, 0], 24),
    ([203, 0, 113, 0], 24),
    ([224, 0, 0, 0], 4),
    ([240, 0, 0, 0], 4),
];

/// Cloud instance-metadata addresses — blocked unconditionally.
pub const METADATA_IPS: &[&str] = &["169.254.169.254", "169.254.170.2", "fd00:ec2::254", "100.100.100.200", "fd00:ec2::23"];

fn v4_public(o: [u8; 4]) -> bool {
    !NON_PUBLIC_V4.iter().any(|(b, bits)| in_v4(o, *b, *bits))
}

fn embedded_v4(g: [u16; 8]) -> [u8; 4] {
    [(g[6] >> 8) as u8, (g[6] & 255) as u8, (g[7] >> 8) as u8, (g[7] & 255) as u8]
}

fn v6_public(g: [u16; 8]) -> bool {
    if g[..5].iter().all(|x| *x == 0) && (g[5] == 0xffff || g[5] == 0) {
        if g[5] == 0 && g[6] == 0 && (g[7] == 0 || g[7] == 1) {
            return false; // :: and ::1
        }
        return v4_public(embedded_v4(g));
    }
    if g[0] == 0x64 && g[1] == 0xff9b && g[2..6].iter().all(|x| *x == 0) {
        return v4_public(embedded_v4(g)); // NAT64
    }
    if g[0] == 0x2002 {
        return v4_public([(g[1] >> 8) as u8, (g[1] & 255) as u8, (g[2] >> 8) as u8, (g[2] & 255) as u8]); // 6to4
    }
    if g[0] & 0xe000 != 0x2000 {
        return false; // only 2000::/3 is global unicast
    }
    if g[0] == 0x2001 && g[1] == 0x0db8 {
        return false; // documentation
    }
    if g[0] == 0x2001 && g[1] < 0x0200 {
        return false; // 2001::/23 IETF special (Teredo, ORCHID, benchmarking)
    }
    true
}

pub fn is_metadata_ip(ip: &str) -> bool {
    let Some(c) = canonical_ip(ip) else { return false };
    if METADATA_IPS.iter().any(|m| canonical_ip(m).as_deref() == Some(c.as_str())) {
        return true;
    }
    if let Some(Ip::V6(g)) = classify_ip(ip) {
        if g[..5].iter().all(|x| *x == 0) && (g[5] == 0xffff || (g[5] == 0 && g[6] != 0)) {
            let e = embedded_v4(g);
            return is_metadata_ip(&format!("{}.{}.{}.{}", e[0], e[1], e[2], e[3]));
        }
        if g[0] == 0x64 && g[1] == 0xff9b {
            let e = embedded_v4(g);
            return is_metadata_ip(&format!("{}.{}.{}.{}", e[0], e[1], e[2], e[3]));
        }
    }
    false
}

/// Public unicast and not metadata.
pub fn is_public_ip(ip: &str) -> bool {
    match classify_ip(ip) {
        None => false,
        Some(_) if is_metadata_ip(ip) => false,
        Some(Ip::V4(o)) => v4_public(o),
        Some(Ip::V6(g)) => v6_public(g),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v4_classification() {
        for ip in ["8.8.8.8", "1.1.1.1", "140.82.112.3", "172.32.0.1"] {
            assert!(is_public_ip(ip), "{ip}");
        }
        for ip in [
            "10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "172.31.255.255", "192.168.1.1", "100.64.1.1",
            "0.0.0.0", "224.0.0.1", "255.255.255.255", "192.0.2.1", "nope", "1.2.3", "01.2.3.4",
        ] {
            assert!(!is_public_ip(ip), "{ip}");
        }
    }

    #[test]
    fn v6_classification() {
        assert!(is_public_ip("2606:4700:4700::1111"));
        for ip in [
            "::1", "::", "fe80::1", "fd12:3456::1", "ff02::1", "2001:db8::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
            "64:ff9b::a00:1", "2002:0a00:0001::1", "fd00:ec2::254",
        ] {
            assert!(!is_public_ip(ip), "{ip}");
        }
        assert!(is_public_ip("::ffff:8.8.8.8"));
        assert_eq!(parse_ipv6("::ffff:1.2.3.4"), Some([0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]));
        assert_eq!(parse_ipv6("1:2:3:4:5:6:7:8:9"), None);
        assert_eq!(canonical_ip("2606:4700:4700:0:0:0:0:1111"), canonical_ip("2606:4700:4700::1111"));
        assert!(is_metadata_ip("::ffff:169.254.169.254"));
        assert!(is_metadata_ip("[fd00:ec2::254]"));
    }

    #[test]
    fn loose_v4() {
        assert_eq!(parse_loose_ipv4("2130706433"), Some([127, 0, 0, 1]));
        assert_eq!(parse_loose_ipv4("0x7f.1"), Some([127, 0, 0, 1]));
        assert_eq!(parse_loose_ipv4("0177.0.0.1"), Some([127, 0, 0, 1]));
        assert_eq!(parse_loose_ipv4("0xa9fea9fe"), Some([169, 254, 169, 254]));
        assert_eq!(parse_loose_ipv4("0251.0376.0251.0376"), Some([169, 254, 169, 254]));
        assert_eq!(parse_loose_ipv4("1.2.3.999"), None);
        assert_eq!(parse_loose_ipv4("api"), None);
    }
}
