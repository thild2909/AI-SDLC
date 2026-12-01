//! Unified / git diff parser (port of aeip `entropy-auditor/src/diff.ts`).
//!
//! Handles `diff --git` headers, new/deleted files, renames & copies (with similarity), mode changes,
//! binary files (`Binary files … differ` and `GIT binary patch` payloads), multiple hunks,
//! `\ No newline at end of file`, a/ b/ (and mnemonic i/ w/ c/ o/) prefixes, `/dev/null`, C-quoted
//! paths (octal UTF-8 escapes), CRLF input, and plain `---`/`+++` diffs with timestamps. Hunk bodies
//! are consumed by line counts, so removed lines that look like `--- foo` are not file headers.

pub const MAX_DIFF_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Added,
    Deleted,
    Modified,
    Renamed,
    Copied,
}

impl Status {
    pub fn as_str(&self) -> &'static str {
        match self {
            Status::Added => "added",
            Status::Deleted => "deleted",
            Status::Modified => "modified",
            Status::Renamed => "renamed",
            Status::Copied => "copied",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineKind {
    Add,
    Del,
    Context,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffLine {
    pub kind: LineKind,
    pub text: String,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub no_newline_at_eof: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hunk {
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub section: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileDiff {
    pub old_path: Option<String>,
    pub new_path: Option<String>,
    /// Effective path: new_path ?? old_path.
    pub path: String,
    pub status: Status,
    pub binary: bool,
    pub old_mode: Option<String>,
    pub new_mode: Option<String>,
    pub similarity: Option<u32>,
    pub hunks: Vec<Hunk>,
}

impl FileDiff {
    pub fn mode_changed(&self) -> bool {
        matches!((&self.old_mode, &self.new_mode), (Some(a), Some(b)) if a != b)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffParseError {
    pub line: usize,
    pub message: String,
}

impl std::fmt::Display for DiffParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "diff parse error at line {}: {}", self.line, self.message)
    }
}

/// Git C-style quoted path → string (octal escapes are UTF-8 bytes).
pub fn unquote(p: &str) -> String {
    if !(p.len() >= 2 && p.starts_with('"') && p.ends_with('"')) {
        return p.to_string();
    }
    let inner = &p.as_bytes()[1..p.len() - 1];
    let mut out: Vec<u8> = Vec::with_capacity(inner.len());
    let mut i = 0;
    while i < inner.len() {
        if inner[i] == b'\\' && i + 1 < inner.len() {
            let c = inner[i + 1];
            match c {
                b'0'..=b'7' if inner.len() >= i + 4 && (b'0'..=b'7').contains(&inner[i + 2]) && (b'0'..=b'7').contains(&inner[i + 3]) => {
                    let s = std::str::from_utf8(&inner[i + 1..i + 4]).unwrap_or("0");
                    out.push(u8::from_str_radix(s, 8).unwrap_or(b'?'));
                    i += 4;
                    continue;
                }
                b't' => out.push(b'\t'),
                b'n' => out.push(b'\n'),
                b'r' => out.push(b'\r'),
                b'a' => out.push(7),
                b'b' => out.push(8),
                b'f' => out.push(12),
                b'v' => out.push(11),
                other => out.push(other),
            }
            i += 2;
            continue;
        }
        out.push(inner[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Strip a/ b/ (or i/ w/ c/ o/) prefix and trailing tab+timestamp; `/dev/null` → None.
fn clean_path(raw: &str) -> Option<String> {
    let p = if raw.starts_with('"') { raw.trim() } else { raw.split('\t').next().unwrap_or(raw).trim() };
    let p = if let Some(body) = p.strip_prefix('"') {
        // quoted path may be followed by a tab + timestamp
        match body.find('"').map(|i| i + 1) {
            Some(end) => unquote(&p[..=end]),
            None => p.to_string(),
        }
    } else {
        p.to_string()
    };
    if p == "/dev/null" {
        return None;
    }
    let b = p.as_bytes();
    if b.len() > 2 && b"abciwo".contains(&b[0]) && b[1] == b'/' {
        return Some(p[2..].to_string());
    }
    Some(p)
}

/// Parse `diff --git a/x b/y` header paths (quoted and space-containing paths when symmetrical).
fn parse_git_header(rest: &str) -> (Option<String>, Option<String>) {
    if rest.starts_with('"') {
        let b = rest.as_bytes();
        let mut i = 1;
        while i < b.len() {
            if b[i] == b'\\' {
                i += 2;
                continue;
            }
            if b[i] == b'"' {
                break;
            }
            i += 1;
        }
        if i < b.len() {
            return (clean_path(&rest[..=i]), clean_path(rest[i + 1..].trim_start()));
        }
    }
    let chars: Vec<char> = rest.chars().collect();
    if chars.len() % 2 == 1 {
        let half = (chars.len() - 1) / 2;
        let left: String = chars[..half].iter().collect();
        let right: String = chars[half + 1..].iter().collect();
        if chars[half] == ' ' && left.chars().skip(2).eq(right.chars().skip(2)) {
            return (clean_path(&left), clean_path(&right));
        }
    }
    if let Some(idx) = rest.find(" b/")
        && idx > 0 {
            return (clean_path(&rest[..idx]), clean_path(&rest[idx + 1..]));
        }
    if let Some(idx) = rest.find(" \"") {
        return (clean_path(&rest[..idx]), clean_path(&rest[idx + 1..]));
    }
    let mut parts = rest.splitn(2, ' ');
    (clean_path(parts.next().unwrap_or("")), clean_path(parts.next().unwrap_or("")))
}

#[derive(Default)]
struct Draft {
    old_path: Option<String>,
    new_path: Option<String>,
    status: Option<Status>,
    binary: bool,
    old_mode: Option<String>,
    new_mode: Option<String>,
    similarity: Option<u32>,
    hunks: Vec<Hunk>,
    has_paths: bool,
}

fn finalize(d: Draft) -> FileDiff {
    let status = d.status.unwrap_or(match (&d.old_path, &d.new_path) {
        (None, Some(_)) => Status::Added,
        (Some(_), None) => Status::Deleted,
        (Some(a), Some(b)) if a != b => Status::Renamed,
        _ => Status::Modified,
    });
    let old_path = if status == Status::Added { None } else { d.old_path };
    let new_path = if status == Status::Deleted { None } else { d.new_path };
    let path = new_path.clone().or_else(|| old_path.clone()).unwrap_or_default();
    FileDiff { old_path, new_path, path, status, binary: d.binary, old_mode: d.old_mode, new_mode: d.new_mode, similarity: d.similarity, hunks: d.hunks }
}

/// `@@ -a,b +c,d @@ section` → (a, b, c, d, section)
fn parse_hunk_header(line: &str) -> Option<(u32, u32, u32, u32, String)> {
    let rest = line.strip_prefix("@@ -")?;
    let end = rest.find(" @@")?;
    let ranges = &rest[..end];
    let section = rest[end + 3..].strip_prefix(' ').unwrap_or(&rest[end + 3..]).trim().to_string();
    let (old, new) = ranges.split_once(" +")?;
    let parse_range = |r: &str| -> Option<(u32, u32)> {
        match r.split_once(',') {
            Some((a, b)) => Some((a.parse().ok()?, b.parse().ok()?)),
            None => Some((r.parse().ok()?, 1)),
        }
    };
    let (a, b) = parse_range(old)?;
    let (c, d) = parse_range(new)?;
    Some((a, b, c, d, section))
}

pub fn parse(text: &str) -> Result<Vec<FileDiff>, DiffParseError> {
    if text.len() > MAX_DIFF_BYTES {
        return Err(DiffParseError { line: 0, message: format!("diff larger than {MAX_DIFF_BYTES} bytes") });
    }
    let normalized = text.replace("\r\n", "\n");
    let mut lines: Vec<&str> = normalized.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let mut files = Vec::new();
    let mut cur: Option<Draft> = None;
    let flush = |cur: &mut Option<Draft>, files: &mut Vec<FileDiff>| {
        if let Some(d) = cur.take()
            && d.has_paths && (d.old_path.is_some() || d.new_path.is_some()) {
                files.push(finalize(d));
            }
    };
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if let Some(rest) = line.strip_prefix("diff --git ") {
            flush(&mut cur, &mut files);
            let (a, b) = parse_git_header(rest);
            cur = Some(Draft { old_path: a, new_path: b, has_paths: true, ..Default::default() });
            i += 1;
            continue;
        }
        if line.starts_with("--- ") && i + 1 < lines.len() && lines[i + 1].starts_with("+++ ") {
            let old_p = clean_path(&line[4..]);
            let new_p = clean_path(&lines[i + 1][4..]);
            let start_new = cur.as_ref().map(|c| !c.hunks.is_empty()).unwrap_or(true);
            if start_new {
                flush(&mut cur, &mut files);
                cur = Some(Draft { old_path: old_p.clone(), new_path: new_p.clone(), has_paths: true, ..Default::default() });
            } else if let Some(c) = cur.as_mut() {
                c.old_path = old_p.clone();
                c.new_path = new_p.clone();
                c.has_paths = true;
            }
            if let Some(c) = cur.as_mut() {
                if old_p.is_none() && c.status.is_none() {
                    c.status = Some(Status::Added);
                }
                if new_p.is_none() && c.status.is_none() {
                    c.status = Some(Status::Deleted);
                }
            }
            i += 2;
            continue;
        }
        if line.starts_with("@@ ")
            && let Some((os, ol, ns, nl, section)) = parse_hunk_header(line) {
                let Some(c) = cur.as_mut() else {
                    return Err(DiffParseError { line: i + 1, message: "hunk without file header".into() });
                };
                let mut hunk = Hunk { old_start: os, old_lines: ol, new_start: ns, new_lines: nl, section, lines: Vec::new() };
                let (mut old_rem, mut new_rem) = (ol as i64, nl as i64);
                let (mut old_no, mut new_no) = (os, ns);
                i += 1;
                while i < lines.len() && (old_rem > 0 || new_rem > 0 || lines[i].starts_with('\\')) {
                    let l = lines[i];
                    if l.starts_with('\\') {
                        if let Some(last) = hunk.lines.last_mut() {
                            last.no_newline_at_eof = true;
                        }
                        i += 1;
                        continue;
                    }
                    match l.as_bytes().first() {
                        Some(b'+') if new_rem > 0 => {
                            hunk.lines.push(DiffLine { kind: LineKind::Add, text: l[1..].to_string(), old_line: None, new_line: Some(new_no), no_newline_at_eof: false });
                            new_no += 1;
                            new_rem -= 1;
                        }
                        Some(b'-') if old_rem > 0 => {
                            hunk.lines.push(DiffLine { kind: LineKind::Del, text: l[1..].to_string(), old_line: Some(old_no), new_line: None, no_newline_at_eof: false });
                            old_no += 1;
                            old_rem -= 1;
                        }
                        Some(b' ') | None if old_rem > 0 || new_rem > 0 => {
                            let text = if l.is_empty() { String::new() } else { l[1..].to_string() };
                            hunk.lines.push(DiffLine { kind: LineKind::Context, text, old_line: Some(old_no), new_line: Some(new_no), no_newline_at_eof: false });
                            old_no += 1;
                            new_no += 1;
                            old_rem -= 1;
                            new_rem -= 1;
                        }
                        _ => break, // truncated / inconsistent hunk: tolerate
                    }
                    i += 1;
                }
                c.hunks.push(hunk);
                continue;
            }
        if let Some(c) = cur.as_mut() {
            if let Some(m) = line.strip_prefix("new file mode ") {
                c.status = Some(Status::Added);
                c.new_mode = Some(m.trim().to_string());
            } else if let Some(m) = line.strip_prefix("deleted file mode ") {
                c.status = Some(Status::Deleted);
                c.old_mode = Some(m.trim().to_string());
            } else if let Some(m) = line.strip_prefix("old mode ") {
                c.old_mode = Some(m.trim().to_string());
            } else if let Some(m) = line.strip_prefix("new mode ") {
                c.new_mode = Some(m.trim().to_string());
            } else if let Some(m) = line.strip_prefix("similarity index ").or_else(|| line.strip_prefix("dissimilarity index ")) {
                c.similarity = m.trim_end_matches('%').trim().parse().ok();
            } else if let Some(m) = line.strip_prefix("rename from ") {
                c.status = Some(Status::Renamed);
                c.old_path = Some(unquote(m));
            } else if let Some(m) = line.strip_prefix("rename to ") {
                c.status = Some(Status::Renamed);
                c.new_path = Some(unquote(m));
            } else if let Some(m) = line.strip_prefix("copy from ") {
                c.status = Some(Status::Copied);
                c.old_path = Some(unquote(m));
            } else if let Some(m) = line.strip_prefix("copy to ") {
                c.status = Some(Status::Copied);
                c.new_path = Some(unquote(m));
            } else if line == "GIT binary patch" {
                c.binary = true;
                // skip the base85 payload (literal/delta blocks separated by blank lines)
                i += 1;
                let mut blank_seen = 0;
                while i < lines.len() && !lines[i].starts_with("diff --git ") {
                    if lines[i].is_empty() {
                        blank_seen += 1;
                        if blank_seen >= 2 {
                            break;
                        }
                    } else if !(lines[i].starts_with("literal ") || lines[i].starts_with("delta ") || lines[i].as_bytes()[0].is_ascii_alphabetic()) {
                        break;
                    }
                    i += 1;
                }
                continue;
            } else if let Some(rest) = line.strip_prefix("Binary files ")
                && let Some(body) = rest.strip_suffix(" differ") {
                    c.binary = true;
                    if let Some((a, b)) = body.split_once(" and ") {
                        if clean_path(a).is_none() {
                            c.status = Some(Status::Added);
                        }
                        if clean_path(b).is_none() {
                            c.status = Some(Status::Deleted);
                        }
                    }
                }
        }
        i += 1;
    }
    flush(&mut cur, &mut files);
    Ok(files)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NumberedLine {
    pub line: u32,
    pub text: String,
}

pub fn added_lines(f: &FileDiff) -> Vec<NumberedLine> {
    f.hunks.iter().flat_map(|h| h.lines.iter()).filter(|l| l.kind == LineKind::Add).map(|l| NumberedLine { line: l.new_line.unwrap_or(0), text: l.text.clone() }).collect()
}

pub fn removed_lines(f: &FileDiff) -> Vec<NumberedLine> {
    f.hunks.iter().flat_map(|h| h.lines.iter()).filter(|l| l.kind == LineKind::Del).map(|l| NumberedLine { line: l.old_line.unwrap_or(0), text: l.text.clone() }).collect()
}

fn blocks(f: &FileDiff, want: LineKind, skip: LineKind) -> Vec<Vec<NumberedLine>> {
    let mut out = Vec::new();
    for h in &f.hunks {
        let mut cur = Vec::new();
        for l in &h.lines {
            if l.kind == want {
                let n = if want == LineKind::Add { l.new_line } else { l.old_line };
                cur.push(NumberedLine { line: n.unwrap_or(0), text: l.text.clone() });
            } else if l.kind == skip {
                continue;
            } else if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        }
        if !cur.is_empty() {
            out.push(cur);
        }
    }
    out
}

/// Consecutive runs of added lines (blocks of new code).
pub fn added_blocks(f: &FileDiff) -> Vec<Vec<NumberedLine>> {
    blocks(f, LineKind::Add, LineKind::Del)
}

pub fn removed_blocks(f: &FileDiff) -> Vec<Vec<NumberedLine>> {
    blocks(f, LineKind::Del, LineKind::Add)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiffStats {
    pub files: usize,
    pub added: usize,
    pub removed: usize,
    pub binary: usize,
}

pub fn stats(files: &[FileDiff]) -> DiffStats {
    DiffStats {
        files: files.len(),
        added: files.iter().map(|f| added_lines(f).len()).sum(),
        removed: files.iter().map(|f| removed_lines(f).len()).sum(),
        binary: files.iter().filter(|f| f.binary).count(),
    }
}

/// Lines added that are not simply moved: multiset difference of added vs removed trimmed text
/// within the same file, so moving a suppression/TODO does not count as "new".
pub fn net_added_lines(f: &FileDiff, pred: impl Fn(&str) -> bool) -> Vec<NumberedLine> {
    let mut removed: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for r in removed_lines(f) {
        if pred(&r.text) {
            *removed.entry(r.text.trim().to_string()).or_default() += 1;
        }
    }
    let mut out = Vec::new();
    for a in added_lines(f) {
        if !pred(&a.text) {
            continue;
        }
        let k = a.text.trim().to_string();
        if let Some(n) = removed.get_mut(&k)
            && *n > 0 {
                *n -= 1;
                continue;
            }
        out.push(a);
    }
    out
}

/// Render files back to unified diff text (used by property tests and the CLI).
pub fn render(files: &[FileDiff]) -> String {
    let mut s = String::new();
    let q = |p: &str| if p.contains([' ', '"', '\\', '\t']) { format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\"").replace('\t', "\\t")) } else { p.to_string() };
    for f in files {
        let a = f.old_path.clone().unwrap_or_else(|| f.path.clone());
        let b = f.new_path.clone().unwrap_or_else(|| f.path.clone());
        let (qa, qb) = (q(&format!("a/{a}")), q(&format!("b/{b}")));
        s.push_str(&format!("diff --git {qa} {qb}\n"));
        match f.status {
            Status::Added => s.push_str(&format!("new file mode {}\n", f.new_mode.clone().unwrap_or_else(|| "100644".into()))),
            Status::Deleted => s.push_str(&format!("deleted file mode {}\n", f.old_mode.clone().unwrap_or_else(|| "100644".into()))),
            Status::Renamed => s.push_str(&format!("rename from {a}\nrename to {b}\n")),
            Status::Copied => s.push_str(&format!("copy from {a}\ncopy to {b}\n")),
            Status::Modified => {}
        }
        if f.binary {
            s.push_str(&format!("Binary files {} and {} differ\n", if f.status == Status::Added { "/dev/null".into() } else { qa.clone() }, if f.status == Status::Deleted { "/dev/null".into() } else { qb.clone() }));
            continue;
        }
        if f.hunks.is_empty() {
            continue;
        }
        let old = if f.status == Status::Added { "/dev/null".to_string() } else { qa };
        let new = if f.status == Status::Deleted { "/dev/null".to_string() } else { qb };
        s.push_str(&format!("--- {old}\n+++ {new}\n"));
        for h in &f.hunks {
            s.push_str(&format!("@@ -{},{} +{},{} @@{}\n", h.old_start, h.old_lines, h.new_start, h.new_lines, if h.section.is_empty() { String::new() } else { format!(" {}", h.section) }));
            for l in &h.lines {
                let c = match l.kind {
                    LineKind::Add => '+',
                    LineKind::Del => '-',
                    LineKind::Context => ' ',
                };
                s.push(c);
                s.push_str(&l.text);
                s.push('\n');
                if l.no_newline_at_eof {
                    s.push_str("\\ No newline at end of file\n");
                }
            }
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hunk_header() {
        assert_eq!(parse_hunk_header("@@ -1,4 +1,5 @@"), Some((1, 4, 1, 5, String::new())));
        assert_eq!(parse_hunk_header("@@ -10 +11 @@ fn g() {"), Some((10, 1, 11, 1, "fn g() {".into())));
        assert_eq!(parse_hunk_header("@@ -x +1 @@"), None);
    }

    #[test]
    fn unquotes_octal_utf8() {
        assert_eq!(unquote("\"a/caf\\303\\251.txt\""), "a/café.txt");
        assert_eq!(unquote("\"a/x\\ty\""), "a/x\ty");
        assert_eq!(unquote("plain"), "plain");
    }

    #[test]
    fn net_added() {
        let d = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,3 @@\n-// eslint-disable-next-line\n a();\n+// eslint-disable-next-line\n+// eslint-disable-next-line\n";
        let f = parse(d).unwrap();
        assert_eq!(net_added_lines(&f[0], |t| t.contains("eslint-disable")).len(), 1);
        assert_eq!(added_blocks(&f[0]).len(), 1);
    }

    #[test]
    fn hunk_without_header_errors() {
        assert!(parse("@@ -1 +1 @@\n-a\n+b\n").is_err());
        assert_eq!(parse("").unwrap(), vec![]);
        assert_eq!(parse("random text\nnot a diff\n").unwrap(), vec![]);
    }
}
