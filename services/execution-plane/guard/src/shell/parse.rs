//! POSIX-ish shell tokenizer/parser (port of aeip `policy/src/shell.ts`, hardened).
//!
//! The command string is tokenized into argv BEFORE any policy matching, so quoting tricks
//! (`g'i't push`, `"git" push`, `$'\x67it' push`, `/usr/bin/git push`, `sudo git push`, `{git,push}`)
//! normalise to the same argv. Compound commands (`&&`, `||`, `;`, `|`, `|&`, `&`, newline, `$( )`,
//! backticks, `( )` subshells, `{ }` groups, `<( )`/`>( )`, heredocs/here-strings fed to shells,
//! `bash -c`, `eval`, `env -S`, `find -exec`, `xargs`, wrappers) are split into parts. Anything we
//! cannot parse is an error and the caller fails closed.

pub const MAX_DEPTH: u32 = 8;
pub const MAX_LENGTH: usize = 32_768;
const MAX_PARTS: usize = 512;
const MAX_BRACE_EXPANSION: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    Top,
    Substitution,
    ProcessSubstitution,
    Subshell,
    NestedShell,
    Eval,
    FindExec,
    Heredoc,
}

impl Origin {
    pub fn as_str(&self) -> &'static str {
        match self {
            Origin::Top => "top",
            Origin::Substitution => "substitution",
            Origin::ProcessSubstitution => "process_substitution",
            Origin::Subshell => "subshell",
            Origin::NestedShell => "nested_shell",
            Origin::Eval => "eval",
            Origin::FindExec => "find_exec",
            Origin::Heredoc => "heredoc",
        }
    }
}

/// Working directory as far as static analysis can tell (tracks `cd`/`pushd` within a sequence).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cwd {
    /// Workspace-relative directory (empty = workspace root).
    Known(String),
    /// Absolute, home-relative or dynamic directory.
    Unknown,
    /// Moved above the workspace root via `..`.
    Outside,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Redirect {
    pub op: String,
    pub target: String,
}

#[derive(Debug, Clone)]
pub struct Part {
    /// Effective argv joined by single spaces.
    pub text: String,
    /// Words after quote removal (excluding redirections), before wrapper stripping.
    pub raw_argv: Vec<String>,
    /// Effective argv: env assignments, keywords and wrappers stripped; argv[0] is a lower-cased basename.
    pub argv: Vec<String>,
    /// Per effective-argv word: produced (partly) at runtime ($VAR, $(…), unquoted glob).
    pub argv_dynamic: Vec<bool>,
    pub redirects: Vec<Redirect>,
    pub origin: Origin,
    /// Connector that introduced this part: "" (first), "&&", "||", ";", "|", "|&", "&", "$()", "`",
    /// "<()", "( )", "-c", "eval", "-exec", "heredoc", "<<<", "env -S", "cmdstring".
    pub operator: String,
    /// Receives stdin from a pipe (`curl … | sh`).
    pub piped_input: bool,
    /// Runs in the background (`cmd &`).
    pub background: bool,
    /// argv[0] is computed at runtime — cannot be statically judged.
    pub dynamic: bool,
    pub depth: u32,
    /// Wrappers stripped from the front (sudo, env, xargs, timeout, …).
    pub wrappers: Vec<String>,
    pub heredoc: Option<String>,
    pub heredoc_quoted: bool,
    pub cwd: Cwd,
}

#[derive(Debug, Clone)]
pub struct Parsed {
    pub compound: bool,
    pub operators: Vec<String>,
    pub parts: Vec<Part>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError(pub String);

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

fn err<T>(m: impl Into<String>) -> Result<T, ParseError> {
    Err(ParseError(m.into()))
}

pub const SHELLS: &[&str] = &[
    "sh", "bash", "zsh", "dash", "ksh", "mksh", "fish", "ash", "csh", "tcsh", "busybox", "pwsh", "powershell", "cmd",
    "su", "script",
];

/// interpreter → flags that take inline code
pub fn interpreter_code_flags(cmd: &str) -> Option<&'static [&'static str]> {
    Some(match cmd {
        "python" | "python2" | "python3" | "py" | "pypy" | "pypy3" => &["-c"],
        "node" | "nodejs" => &["-e", "--eval", "-p", "--print"],
        "perl" => &["-e", "-E"],
        "ruby" | "jruby" => &["-e"],
        "php" => &["-r"],
        "deno" => &["eval"],
        "bun" => &["-e", "--eval"],
        "lua" | "luajit" => &["-e"],
        "rscript" => &["-e"],
        "osascript" => &["-e"],
        "tclsh" | "wish" => &["-c"],
        _ => return None,
    })
}

pub fn is_interpreter(cmd: &str) -> bool {
    interpreter_code_flags(cmd).is_some() || cmd.starts_with("python3.")
}

const KEYWORDS: &[&str] = &[
    "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "esac", "time", "[[", "]]",
    "coproc",
];

struct WrapperSpec {
    arg_flags: &'static [&'static str],
    positional: usize,
}

fn wrapper(name: &str) -> Option<WrapperSpec> {
    let w = |arg_flags: &'static [&'static str], positional: usize| Some(WrapperSpec { arg_flags, positional });
    match name {
        "sudo" => w(&["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U", "-T", "--user", "--group", "--chdir"], 0),
        "doas" => w(&["-u", "-C"], 0),
        "pkexec" => w(&["--user", "-u"], 0),
        "runuser" => w(&["-u", "-g", "-G", "--user", "--group"], 0),
        "env" => w(&["-u", "-C", "--unset", "--chdir"], 0),
        "nohup" | "setsid" | "unbuffer" | "command" | "builtin" | "caffeinate" | "proxychains" | "proxychains4"
        | "torsocks" | "catchsegv" | "firejail" | "fakeroot" => w(&[], 0),
        "nice" => w(&["-n", "--adjustment"], 0),
        "ionice" => w(&["-c", "-n", "-p", "--class", "--classdata"], 0),
        "chrt" => w(&["-p"], 1),
        "taskset" => w(&["-p", "-c"], 1),
        "timeout" => w(&["-s", "-k", "--signal", "--kill-after"], 1),
        "flock" => w(&["-w", "-E", "--timeout", "--conflict-exit-code", "-c", "--command"], 1),
        "chroot" => w(&["--userspec", "--groups"], 1),
        "exec" => w(&["-a"], 0),
        "stdbuf" => w(&["-i", "-o", "-e"], 0),
        "xargs" => w(
            &["-I", "-i", "-n", "-P", "-L", "-l", "-d", "-E", "-e", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"],
            0,
        ),
        "time" => w(&["-f", "-o", "--format", "--output"], 0),
        "watch" => w(&["-n", "-d", "--interval", "--differences"], 0),
        "strace" | "ltrace" => w(&["-e", "-o", "-p", "-s", "-u"], 0),
        "valgrind" => w(&[], 0),
        "systemd-run" => w(&["-p", "--property", "--unit", "-u"], 0),
        "npx" | "pnpx" | "bunx" => w(&["-p", "--package", "-c", "--call"], 0),
        "uvx" | "pipx" => w(&["--from", "--with", "--python"], 0),
        _ => None,
    }
}

/// Lower-cased basename without Windows executable extension.
pub fn command_name(word: &str) -> String {
    let w = word.replace('\\', "/");
    let base = w.rsplit('/').next().unwrap_or(&w).to_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com"] {
        if let Some(s) = base.strip_suffix(ext) {
            return s.to_string();
        }
    }
    base
}

fn is_assignment(s: &str) -> bool {
    let mut it = s.chars();
    match it.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    for c in it {
        if c == '=' || (c == '+' && s.contains("+=")) {
            return true;
        }
        if !(c.is_ascii_alphanumeric() || c == '_') {
            return false;
        }
    }
    false
}

// ------------------------------------------------------------------ words

#[derive(Debug, Clone, Default)]
pub(crate) struct Word {
    chars: Vec<(char, bool)>, // (char, quoted)
    dynamic: bool,
    quoted_any: bool,
}

impl Word {
    fn push(&mut self, c: char, quoted: bool) {
        self.chars.push((c, quoted));
        if quoted {
            self.quoted_any = true;
        }
    }
    fn push_str(&mut self, s: &str, quoted: bool) {
        for c in s.chars() {
            self.push(c, quoted);
        }
    }
    pub(crate) fn value(&self) -> String {
        self.chars.iter().map(|(c, _)| *c).collect()
    }
    fn unquoted_glob(&self) -> bool {
        let cs = &self.chars;
        cs.iter().enumerate().any(|(i, (c, q))| {
            !q && (matches!(c, '*' | '?') || (*c == '[' && cs.len() > 2 && cs[i + 1..].iter().any(|(d, dq)| !dq && *d == ']')))
        })
    }
    fn is_digits(&self) -> bool {
        !self.chars.is_empty() && self.chars.iter().all(|(c, q)| !q && c.is_ascii_digit())
    }
    fn from_str(s: &str) -> Word {
        let mut w = Word::default();
        w.push_str(s, true);
        w
    }
}

/// Bash brace expansion on unquoted `{a,b}`; `{1..3}` ranges mark the word dynamic.
fn brace_expand(w: Word) -> Vec<Word> {
    let cs = &w.chars;
    let mut open = None;
    let mut i = 0;
    while i < cs.len() {
        let (c, q) = cs[i];
        if !q && c == '{' {
            // find matching unquoted close with a top-level comma
            let mut depth = 0;
            let mut comma = false;
            let mut range = false;
            let mut j = i;
            while j < cs.len() {
                let (d, dq) = cs[j];
                if !dq {
                    if d == '{' {
                        depth += 1;
                    } else if d == '}' {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    } else if d == ',' && depth == 1 {
                        comma = true;
                    } else if d == '.' && depth == 1 && cs.get(j + 1).map(|x| x.0) == Some('.') {
                        range = true;
                    }
                }
                j += 1;
            }
            if j < cs.len() && comma {
                open = Some((i, j));
                break;
            }
            if j < cs.len() && range {
                let mut w2 = w.clone();
                w2.dynamic = true;
                return vec![w2];
            }
        }
        i += 1;
    }
    let Some((s, e)) = open else { return vec![w] };
    let prefix = &cs[..s];
    let suffix = &cs[e + 1..];
    let body = &cs[s + 1..e];
    let mut alts: Vec<&[(char, bool)]> = Vec::new();
    let (mut d, mut st) = (0, 0);
    for (k, &(c, q)) in body.iter().enumerate() {
        if q {
            continue;
        }
        if c == '{' {
            d += 1;
        } else if c == '}' {
            d -= 1;
        } else if c == ',' && d == 0 {
            alts.push(&body[st..k]);
            st = k + 1;
        }
    }
    alts.push(&body[st..]);
    let mut out = Vec::new();
    for a in alts {
        let mut nw = Word { chars: Vec::new(), dynamic: w.dynamic, quoted_any: w.quoted_any };
        nw.chars.extend_from_slice(prefix);
        nw.chars.extend_from_slice(a);
        nw.chars.extend_from_slice(suffix);
        for x in brace_expand(nw) {
            if out.len() >= MAX_BRACE_EXPANSION {
                let mut w2 = w.clone();
                w2.dynamic = true;
                return vec![w2];
            }
            if !x.chars.is_empty() {
                out.push(x);
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
enum Tok {
    Word(Word),
    Redir(String),
}

// ------------------------------------------------------------------ scanning helpers

/// Index of the `)` closing a `(` whose content starts at `start`. Skips quotes/backticks.
fn find_close(src: &[char], start: usize) -> Result<usize, ParseError> {
    let mut depth = 1;
    let mut i = start;
    while i < src.len() {
        let c = src[i];
        match c {
            '\\' => i += 1,
            '\'' => {
                i = find_char(src, i + 1, '\'').ok_or_else(|| ParseError("unterminated single quote".into()))?;
            }
            '"' => i = find_dquote_end(src, i + 1)?,
            '`' => i = find_backtick(src, i + 1)?,
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Ok(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    err("unbalanced parenthesis")
}

fn find_char(src: &[char], start: usize, c: char) -> Option<usize> {
    src.iter().skip(start).position(|&x| x == c).map(|p| p + start)
}

fn find_dquote_end(src: &[char], start: usize) -> Result<usize, ParseError> {
    let mut j = start;
    while j < src.len() {
        match src[j] {
            '\\' => j += 1,
            '"' => return Ok(j),
            '$' if src.get(j + 1) == Some(&'(') => j = find_close(src, j + 2)?,
            '`' => j = find_backtick(src, j + 1)?,
            _ => {}
        }
        j += 1;
    }
    err("unterminated double quote")
}

fn find_backtick(src: &[char], start: usize) -> Result<usize, ParseError> {
    let mut i = start;
    while i < src.len() {
        if src[i] == '\\' {
            i += 2;
            continue;
        }
        if src[i] == '`' {
            return Ok(i);
        }
        i += 1;
    }
    err("unterminated backtick")
}

fn find_brace_close(src: &[char], start: usize) -> Result<usize, ParseError> {
    let mut depth = 1;
    let mut i = start;
    while i < src.len() {
        match src[i] {
            '\\' => i += 1,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Ok(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    err("unterminated ${")
}

/// Decode bash ANSI-C quoting `$'…'` body starting after the opening quote. Returns (text, close index).
fn ansi_c(src: &[char], start: usize) -> Result<(String, usize), ParseError> {
    let mut out = String::new();
    let mut i = start;
    while i < src.len() {
        let c = src[i];
        if c == '\'' {
            return Ok((out, i));
        }
        if c == '\\' && i + 1 < src.len() {
            let n = src[i + 1];
            i += 2;
            let hex = |i: &mut usize, max: usize| {
                let mut v: u32 = 0;
                let mut k = 0;
                while k < max && *i < src.len() && src[*i].is_ascii_hexdigit() {
                    v = v * 16 + src[*i].to_digit(16).unwrap_or(0);
                    *i += 1;
                    k += 1;
                }
                v
            };
            match n {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'r' => out.push('\r'),
                'a' => out.push('\u{7}'),
                'b' => out.push('\u{8}'),
                'e' | 'E' => out.push('\u{1b}'),
                'f' => out.push('\u{c}'),
                'v' => out.push('\u{b}'),
                'x' => out.push(char::from_u32(hex(&mut i, 2)).unwrap_or('\u{fffd}')),
                'u' => out.push(char::from_u32(hex(&mut i, 4)).unwrap_or('\u{fffd}')),
                'U' => out.push(char::from_u32(hex(&mut i, 8)).unwrap_or('\u{fffd}')),
                '0'..='7' => {
                    let mut v = n.to_digit(8).unwrap_or(0);
                    let mut k = 0;
                    while k < 2 && i < src.len() && ('0'..='7').contains(&src[i]) {
                        v = v * 8 + src[i].to_digit(8).unwrap_or(0);
                        i += 1;
                        k += 1;
                    }
                    out.push(char::from_u32(v).unwrap_or('\u{fffd}'));
                }
                other => out.push(other),
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    err("unterminated $' quote")
}

// ------------------------------------------------------------------ parser

struct Ctx {
    part_budget: usize,
}

struct Seq<'a> {
    ctx: &'a mut Ctx,
    depth: u32,
    origin: Origin,
    parts: Vec<Part>,
    operators: Vec<String>,
    compound: bool,
    tokens: Vec<Tok>,
    word: Option<Word>,
    next_piped: bool,
    pending_op: String,
    cwd: Cwd,
    heredoc_queue: Vec<(usize, String, bool, bool)>, // (part index, delimiter, strip tabs, quoted)
    need_command: Option<String>,
}

pub fn parse(command: &str) -> Result<Parsed, ParseError> {
    if command.len() > MAX_LENGTH {
        return err("command too long");
    }
    if command.contains('\0') {
        return err("NUL byte in command");
    }
    let mut ctx = Ctx { part_budget: MAX_PARTS };
    let src: Vec<char> = command.chars().collect();
    let (parts, operators, compound) = parse_seq(&mut ctx, &src, 0, Origin::Top, "", Cwd::Known(String::new()))?;
    if parts.is_empty() {
        return err("empty command");
    }
    let compound = compound || parts.len() > 1;
    Ok(Parsed { compound, operators, parts })
}

type SeqOut = (Vec<Part>, Vec<String>, bool);

fn parse_seq(ctx: &mut Ctx, src: &[char], depth: u32, origin: Origin, first_op: &str, cwd: Cwd) -> Result<SeqOut, ParseError> {
    if depth > MAX_DEPTH {
        return err("command nesting too deep");
    }
    let mut s = Seq {
        ctx,
        depth,
        origin,
        parts: Vec::new(),
        operators: Vec::new(),
        compound: false,
        tokens: Vec::new(),
        word: None,
        next_piped: false,
        pending_op: first_op.to_string(),
        cwd,
        heredoc_queue: Vec::new(),
        need_command: None,
    };
    s.run(src)?;
    Ok((s.parts, s.operators, s.compound))
}

impl Seq<'_> {
    fn w(&mut self) -> &mut Word {
        self.word.get_or_insert_with(Word::default)
    }

    fn flush_word(&mut self) {
        if let Some(w) = self.word.take() {
            self.tokens.push(Tok::Word(w));
        }
    }

    fn sub(&mut self, inner: &[char], origin: Origin, op: &str) -> Result<(), ParseError> {
        let (parts, ops, _) = parse_seq(self.ctx, inner, self.depth + 1, origin, op, self.cwd.clone())?;
        self.parts.extend(parts);
        self.operators.extend(ops);
        self.compound = true;
        Ok(())
    }

    fn end_command(&mut self, op: Option<&str>) -> Result<(), ParseError> {
        self.flush_word();
        if !self.tokens.is_empty() {
            let tokens = std::mem::take(&mut self.tokens);
            let start = self.parts.len();
            let op_in = std::mem::take(&mut self.pending_op);
            let built = build_parts(self.ctx, tokens, self.origin, &op_in, self.next_piped, self.depth, self.cwd.clone())?;
            if built.len() > 1 {
                self.compound = true;
            }
            // heredocs belong to the command part (first built part)
            if let Some(first) = built.first() {
                for r in &first.redirects {
                    if r.op == "<<" || r.op == "<<-" {
                        let quoted = r.target.contains(['\'', '"']) || r.target.contains('\u{1}');
                        let delim = r.target.replace('\u{1}', "");
                        self.heredoc_queue.push((start, delim, r.op == "<<-", quoted));
                    }
                }
                // cd / pushd tracking (sequence-local, like the shell)
                if first.argv.first().map(|a| a == "cd" || a == "pushd" || a == "popd").unwrap_or(false) {
                    self.cwd = next_cwd(&self.cwd, first);
                }
            }
            self.parts.extend(built);
            self.need_command = None;
        } else if let Some(o) = op {
            if matches!(o, "&&" | "||" | "|" | "|&") {
                return err(format!("missing command before '{o}'"));
            }
            if o == "&" && self.parts.is_empty() {
                return err("missing command before '&'");
            }
        }
        if let Some(o) = op {
            if o == "&"
                && let Some(last) = self.parts.iter_mut().rev().find(|p| p.depth == self.depth) {
                    last.background = true;
                }
            self.next_piped = o == "|" || o == "|&";
            let norm = if o == "\n" { ";" } else { o };
            self.operators.push(norm.to_string());
            self.pending_op = norm.to_string();
            self.compound = true;
            if matches!(o, "&&" | "||" | "|" | "|&") {
                self.need_command = Some(o.to_string());
            }
        } else {
            self.next_piped = false;
        }
        Ok(())
    }

    fn run(&mut self, src: &[char]) -> Result<(), ParseError> {
        let mut i = 0usize;
        while i < src.len() {
            let c = src[i];
            let n1 = src.get(i + 1).copied();
            match c {
                ' ' | '\t' | '\r' => self.flush_word(),
                '\n' => {
                    self.end_command(Some("\n"))?;
                    if !self.heredoc_queue.is_empty() {
                        i = self.read_heredocs(src, i + 1)?;
                        continue;
                    }
                    // `a &&\n b` continues the list
                    if let Some(op) = self.need_command.clone() {
                        self.operators.pop();
                        self.next_piped = op == "|" || op == "|&";
                        self.pending_op = op;
                    }
                }
                '#' if self.word.is_none() => {
                    let j = find_char(src, i, '\n');
                    i = j.unwrap_or(src.len());
                    continue;
                }
                '\\' => {
                    match n1 {
                        Some('\n') => {}
                        Some(n) => self.w().push(n, true),
                        None => return err("dangling escape"),
                    }
                    i += 1;
                }
                '\'' => {
                    let j = find_char(src, i + 1, '\'').ok_or_else(|| ParseError("unterminated single quote".into()))?;
                    let text: String = src[i + 1..j].iter().collect();
                    let w = self.w();
                    w.quoted_any = true;
                    w.push_str(&text, true);
                    i = j;
                }
                '"' => i = self.double_quote(src, i + 1)?,
                '$' if n1 == Some('\'') => {
                    let (text, close) = ansi_c(src, i + 2)?;
                    let w = self.w();
                    w.quoted_any = true;
                    w.push_str(&text, true);
                    i = close;
                }
                '$' if n1 == Some('"') => {
                    i = self.double_quote(src, i + 2)?;
                }
                '$' if n1 == Some('(') => {
                    let close = find_close(src, i + 2)?;
                    self.sub(&src[i + 2..close], Origin::Substitution, "$()")?;
                    let w = self.w();
                    w.push_str("$(…)", true);
                    w.dynamic = true;
                    i = close;
                }
                '$' if n1 == Some('{') => {
                    let close = find_brace_close(src, i + 2)?;
                    let inner: String = src[i..=close].iter().collect();
                    // ${x:-$(cmd)} etc.
                    if inner.contains("$(") || inner.contains('`') {
                        self.scan_substitutions(&src[i + 2..close])?;
                    }
                    let w = self.w();
                    w.push_str(&inner, true);
                    w.dynamic = true;
                    i = close;
                }
                '`' => {
                    let close = find_backtick(src, i + 1)?;
                    let inner = unescape_backtick(&src[i + 1..close]);
                    self.sub(&inner, Origin::Substitution, "`")?;
                    let w = self.w();
                    w.push_str("$(…)", true);
                    w.dynamic = true;
                    i = close;
                }
                '<' | '>' if n1 == Some('(') => {
                    self.flush_word();
                    let close = find_close(src, i + 2)?;
                    self.sub(&src[i + 2..close], Origin::ProcessSubstitution, "<()")?;
                    let mut w = Word::from_str("/dev/fd/…");
                    w.dynamic = true;
                    self.tokens.push(Tok::Word(w));
                    i = close;
                }
                '$' => {
                    if n1.map(|n| n.is_ascii_alphanumeric() || "_{@*#?$!-".contains(n)).unwrap_or(false) {
                        self.w().dynamic = true;
                    }
                    self.w().push('$', false);
                }
                '(' if self.word.is_none() => {
                    self.flush_word();
                    let close = find_close(src, i + 1)?;
                    self.sub(&src[i + 1..close], Origin::Subshell, "( )")?;
                    i = close;
                }
                '(' => return err("unexpected '(' inside a word (function definition or syntax error)"),
                ')' => return err("unbalanced parenthesis"),
                '&' if n1 == Some('&') => {
                    self.end_command(Some("&&"))?;
                    i += 1;
                }
                '|' if n1 == Some('|') => {
                    self.end_command(Some("||"))?;
                    i += 1;
                }
                '|' if n1 == Some('&') => {
                    self.end_command(Some("|&"))?;
                    i += 1;
                }
                '|' => self.end_command(Some("|"))?,
                ';' => {
                    if n1 == Some(';') || n1 == Some('&') {
                        i += 1;
                    }
                    self.end_command(Some(";"))?;
                }
                '&' if n1 == Some('>') => {
                    self.flush_word();
                    let op = if src.get(i + 2) == Some(&'>') { "&>>" } else { "&>" };
                    self.tokens.push(Tok::Redir(op.to_string()));
                    i += op.len() - 1;
                }
                '&' => self.end_command(Some("&"))?,
                '>' | '<' => {
                    if self.word.as_ref().map(|w| w.is_digits()).unwrap_or(false) {
                        self.word = None;
                    }
                    self.flush_word();
                    let mut op = c.to_string();
                    if (c == '>' && matches!(n1, Some('>') | Some('|') | Some('&'))) || (c == '<' && matches!(n1, Some('<') | Some('>') | Some('&'))) {
                        op.push(n1.unwrap_or_default());
                    }
                    if op == "<<" && src.get(i + 2) == Some(&'<') {
                        op = "<<<".into();
                    } else if op == "<<" && src.get(i + 2) == Some(&'-') {
                        op = "<<-".into();
                    }
                    let len = op.chars().count();
                    self.tokens.push(Tok::Redir(op));
                    i += len - 1;
                }
                _ => self.w().push(c, false),
            }
            i += 1;
        }
        self.end_command(None)?;
        if let Some(op) = &self.need_command {
            return err(format!("missing command after '{op}'"));
        }
        if !self.heredoc_queue.is_empty() {
            // heredoc with no body before end of input: bash reads to EOF (empty body)
            let q = std::mem::take(&mut self.heredoc_queue);
            for (idx, _, _, quoted) in q {
                self.attach_heredoc(idx, String::new(), quoted)?;
            }
        }
        Ok(())
    }

    /// Parse a double-quoted string body starting at `start` (after the opening quote); returns closing index.
    fn double_quote(&mut self, src: &[char], start: usize) -> Result<usize, ParseError> {
        let mut j = start;
        self.w().quoted_any = true;
        loop {
            if j >= src.len() {
                return err("unterminated double quote");
            }
            let d = src[j];
            if d == '"' {
                break;
            }
            if d == '\\' && matches!(src.get(j + 1), Some('"') | Some('\\') | Some('$') | Some('`') | Some('\n')) {
                let n = src[j + 1];
                if n != '\n' {
                    self.w().push(n, true);
                }
                j += 2;
                continue;
            }
            if d == '$' && src.get(j + 1) == Some(&'(') {
                let close = find_close(src, j + 2)?;
                self.sub(&src[j + 2..close], Origin::Substitution, "$()")?;
                let w = self.w();
                w.push_str("$(…)", true);
                w.dynamic = true;
                j = close + 1;
                continue;
            }
            if d == '`' {
                let close = find_backtick(src, j + 1)?;
                let inner = unescape_backtick(&src[j + 1..close]);
                self.sub(&inner, Origin::Substitution, "`")?;
                let w = self.w();
                w.push_str("$(…)", true);
                w.dynamic = true;
                j = close + 1;
                continue;
            }
            if d == '$' && src.get(j + 1).map(|n| n.is_ascii_alphanumeric() || "_{@*#?$!-".contains(*n)).unwrap_or(false) {
                self.w().dynamic = true;
            }
            self.w().push(d, true);
            j += 1;
        }
        Ok(j)
    }

    /// Find `$( )` / backtick substitutions inside text that the shell expands (unquoted heredoc, `${…}`).
    fn scan_substitutions(&mut self, src: &[char]) -> Result<(), ParseError> {
        let mut i = 0;
        while i < src.len() {
            match src[i] {
                '\\' => i += 1,
                '$' if src.get(i + 1) == Some(&'(') => {
                    let close = find_close(src, i + 2)?;
                    self.sub(&src[i + 2..close], Origin::Substitution, "$()")?;
                    i = close;
                }
                '`' => {
                    let close = find_backtick(src, i + 1)?;
                    let inner = unescape_backtick(&src[i + 1..close]);
                    self.sub(&inner, Origin::Substitution, "`")?;
                    i = close;
                }
                _ => {}
            }
            i += 1;
        }
        Ok(())
    }

    /// Consume heredoc bodies that start at `pos`; returns the index to continue scanning from.
    fn read_heredocs(&mut self, src: &[char], mut pos: usize) -> Result<usize, ParseError> {
        let queue = std::mem::take(&mut self.heredoc_queue);
        for (idx, delim, strip, quoted) in queue {
            let mut body = String::new();
            let mut found = false;
            while pos < src.len() {
                let eol = find_char(src, pos, '\n').unwrap_or(src.len());
                let mut line: String = src[pos..eol].iter().collect();
                if line.ends_with('\r') {
                    line.pop();
                }
                let cmp = if strip { line.trim_start_matches('\t').to_string() } else { line.clone() };
                pos = eol + 1;
                if cmp == delim {
                    found = true;
                    break;
                }
                body.push_str(if strip { line.trim_start_matches('\t') } else { &line });
                body.push('\n');
                if eol >= src.len() {
                    break;
                }
            }
            let _ = found; // bash accepts EOF-terminated heredocs (with a warning)
            self.attach_heredoc(idx, body, quoted)?;
        }
        Ok(pos)
    }

    fn attach_heredoc(&mut self, idx: usize, body: String, quoted: bool) -> Result<(), ParseError> {
        let Some(part) = self.parts.get_mut(idx) else { return Ok(()) };
        part.heredoc = Some(body.clone());
        part.heredoc_quoted = quoted;
        let cmd = part.argv.first().cloned().unwrap_or_default();
        let script_shell = SHELLS.contains(&cmd.as_str()) && !part.argv.iter().skip(1).any(|a| !a.starts_with('-'));
        let chars: Vec<char> = body.chars().collect();
        if script_shell {
            self.sub(&chars, Origin::Heredoc, "heredoc")?;
        } else if !quoted {
            self.scan_substitutions(&chars)?;
        }
        Ok(())
    }
}

fn unescape_backtick(src: &[char]) -> Vec<char> {
    let mut out = Vec::with_capacity(src.len());
    let mut i = 0;
    while i < src.len() {
        if src[i] == '\\' && matches!(src.get(i + 1), Some('`') | Some('\\') | Some('$')) {
            out.push(src[i + 1]);
            i += 2;
            continue;
        }
        out.push(src[i]);
        i += 1;
    }
    out
}

fn next_cwd(cur: &Cwd, part: &Part) -> Cwd {
    if part.argv[0] == "popd" {
        return Cwd::Unknown;
    }
    let arg = part.argv.iter().skip(1).zip(part.argv_dynamic.iter().skip(1)).find(|(a, _)| !a.starts_with('-'));
    let Some((arg, dynamic)) = arg else { return Cwd::Unknown };
    if *dynamic || arg.starts_with('/') || arg.starts_with('~') || arg.contains('$') || arg.contains(':') || arg.starts_with('\\') {
        return Cwd::Unknown;
    }
    match cur {
        Cwd::Known(base) => {
            let joined = if base.is_empty() { arg.clone() } else { format!("{base}/{arg}") };
            match crate::glob::normalize_path(&joined) {
                Some(n) => Cwd::Known(n),
                None => Cwd::Outside,
            }
        }
        other => other.clone(),
    }
}

// ------------------------------------------------------------------ part building

pub(crate) struct Stripped {
    pub argv: Vec<Word>,
    pub wrappers: Vec<String>,
    /// `env -S "…"` / `--split-string` payloads (parsed as nested command strings)
    pub split_strings: Vec<String>,
}

pub(crate) fn strip_wrappers(words: Vec<Word>) -> Stripped {
    let mut w: std::collections::VecDeque<Word> = words.into();
    let mut wrappers = Vec::new();
    let mut split_strings = Vec::new();
    for _ in 0..16 {
        while w.front().map(|x| is_assignment(&x.value())).unwrap_or(false) {
            w.pop_front();
        }
        while w.front().map(|x| KEYWORDS.contains(&x.value().as_str())).unwrap_or(false) {
            w.pop_front();
        }
        let Some(head) = w.front() else { break };
        let mut name = command_name(&head.value());
        // busybox/toybox applets: `busybox rm -rf x` → `rm -rf x` (but keep `busybox sh -c` as sh)
        if name == "busybox" || name == "toybox" {
            if w.len() > 1 {
                wrappers.push(name);
                w.pop_front();
                continue;
            }
            break;
        }
        // `npm exec -- x`, `pnpm exec x`, `yarn dlx x`, `pipx run x`, `uv run x`
        let second = w.get(1).map(|x| x.value());
        if matches!((name.as_str(), second.as_deref()), ("npm", Some("exec")) | ("npm", Some("x")) | ("pnpm", Some("exec")) | ("pnpm", Some("dlx")) | ("yarn", Some("dlx")) | ("pipx", Some("run")) | ("uv", Some("run")) | ("poetry", Some("run")) | ("bundle", Some("exec")))
        {
            wrappers.push(format!("{name} {}", second.unwrap_or_default()));
            w.pop_front();
            w.pop_front();
            while w.front().map(|x| x.value().starts_with('-')).unwrap_or(false) {
                let v = w.pop_front().map(|x| x.value()).unwrap_or_default();
                if v == "--" {
                    break;
                }
            }
            continue;
        }
        if name == "sudoedit" {
            name = "sudo".into();
        }
        let Some(spec) = wrapper(&name) else { break };
        wrappers.push(name.clone());
        w.pop_front();
        let mut positional = spec.positional;
        while let Some(a) = w.front().map(|x| x.value()) {
            if a == "--" {
                w.pop_front();
                break;
            }
            if name == "env" && (a == "-S" || a == "--split-string" || a.starts_with("--split-string=") || (a.starts_with("-S") && a.len() > 2)) {
                w.pop_front();
                let payload = if a == "-S" || a == "--split-string" {
                    w.pop_front().map(|x| x.value()).unwrap_or_default()
                } else if let Some(v) = a.strip_prefix("--split-string=") {
                    v.to_string()
                } else {
                    a[2..].to_string()
                };
                split_strings.push(payload);
                continue;
            }
            if (name == "flock" && (a == "-c" || a == "--command")) || (name == "npx" && (a == "-c" || a == "--call")) {
                w.pop_front();
                if let Some(v) = w.pop_front() {
                    split_strings.push(v.value());
                }
                continue;
            }
            if a.starts_with('-') && a.len() > 1 {
                w.pop_front();
                if spec.arg_flags.contains(&a.as_str()) {
                    w.pop_front();
                }
                continue;
            }
            if name == "env" && is_assignment(&a) {
                w.pop_front();
                continue;
            }
            if positional > 0 {
                w.pop_front();
                positional -= 1;
                continue;
            }
            break;
        }
    }
    // trailing control keywords (`}`/`fi`/`done`) are syntax, not arguments
    while w.len() > 1 && w.back().map(|x| ["}", "fi", "done", "esac", "]]"].contains(&x.value().as_str())).unwrap_or(false) {
        w.pop_back();
    }
    Stripped { argv: w.into(), wrappers, split_strings }
}

#[allow(clippy::too_many_arguments)]
fn build_parts(ctx: &mut Ctx, tokens: Vec<Tok>, origin: Origin, op: &str, piped: bool, depth: u32, cwd: Cwd) -> Result<Vec<Part>, ParseError> {
    let mut words: Vec<Word> = Vec::new();
    let mut redirects = Vec::new();
    let mut it = tokens.into_iter();
    while let Some(t) = it.next() {
        match t {
            Tok::Redir(op) => match it.next() {
                Some(Tok::Word(target)) => {
                    let mut tv = target.value();
                    if (op == "<<" || op == "<<-") && target.quoted_any {
                        tv.push('\u{1}'); // marker: quoted delimiter (no expansion)
                    }
                    redirects.push(Redirect { op, target: tv });
                }
                _ => return err(format!("redirection '{op}' without target")),
            },
            Tok::Word(w) => words.extend(brace_expand(w)),
        }
    }
    build_from_words(ctx, words, redirects, origin, op, piped, depth, cwd)
}

#[allow(clippy::too_many_arguments)]
fn build_from_words(
    ctx: &mut Ctx,
    words: Vec<Word>,
    redirects: Vec<Redirect>,
    origin: Origin,
    op: &str,
    piped: bool,
    depth: u32,
    cwd: Cwd,
) -> Result<Vec<Part>, ParseError> {
    if ctx.part_budget == 0 {
        return err("too many command parts");
    }
    ctx.part_budget -= 1;
    let raw_argv: Vec<String> = words.iter().map(|w| w.value()).collect();
    let mut stripped = strip_wrappers(words);
    // a bare wrapper (`sudo -i`, `env`, `xargs`) is itself the command
    if stripped.argv.is_empty()
        && let Some(last) = stripped.wrappers.last() {
            stripped.argv.push(Word::from_str(last.split(' ').next().unwrap_or(last)));
        }
    let mut argv: Vec<String> = stripped.argv.iter().map(|w| w.value()).collect();
    let argv_dynamic: Vec<bool> = stripped.argv.iter().map(|w| w.dynamic || w.unquoted_glob() || w.value().contains('$')).collect();
    if argv.is_empty() && redirects.is_empty() && stripped.split_strings.is_empty() {
        return Ok(vec![]);
    }
    let dynamic = argv_dynamic.first().copied().unwrap_or(false);
    if let Some(a0) = argv.first_mut() {
        *a0 = command_name(a0);
    }
    let part = Part {
        text: argv.join(" "),
        raw_argv,
        argv: argv.clone(),
        argv_dynamic: argv_dynamic.clone(),
        redirects,
        origin,
        operator: op.to_string(),
        piped_input: piped,
        background: false,
        dynamic,
        depth,
        wrappers: stripped.wrappers.clone(),
        heredoc: None,
        heredoc_quoted: false,
        cwd: cwd.clone(),
    };
    let mut out = vec![part];
    let cmd = argv.first().cloned().unwrap_or_default();
    let sub = |ctx: &mut Ctx, out: &mut Vec<Part>, s: &str, o: Origin, opn: &str| -> Result<(), ParseError> {
        let chars: Vec<char> = s.chars().collect();
        let (parts, _, _) = parse_seq(ctx, &chars, depth + 1, o, opn, cwd.clone())?;
        out.extend(parts);
        Ok(())
    };
    for s in &stripped.split_strings {
        sub(ctx, &mut out, s, Origin::NestedShell, "env -S")?;
    }
    // A command "name" containing whitespace or shell syntax is a command string (`watch 'git push'`).
    if !cmd.is_empty() && !dynamic && cmd.contains([' ', '\t', '\n', ';', '|', '&', '<', '>', '(', ')', '`']) {
        let s = argv.join(" ");
        sub(ctx, &mut out, &s, Origin::NestedShell, "cmdstring")?;
    }
    // nested shells: bash -c "…", sh -lc '…', cmd /c, pwsh -Command, su -c
    if SHELLS.contains(&cmd.as_str()) {
        let idx = argv.iter().enumerate().skip(1).find(|(_, a)| {
            let a = a.as_str();
            (a.starts_with('-') && !a.starts_with("--") && a[1..].chars().all(|c| c.is_ascii_alphabetic()) && a.contains('c'))
                || a.eq_ignore_ascii_case("/c")
                || a.eq_ignore_ascii_case("/k")
                || a.eq_ignore_ascii_case("-command")
                || a.eq_ignore_ascii_case("-encodedcommand")
                || a == "--command"
        });
        if let Some((i, flag)) = idx {
            if flag.eq_ignore_ascii_case("-encodedcommand") {
                // opaque payload: mark the shell part dynamic so it can never be allowed
                out[0].dynamic = true;
            } else if let Some(script) = argv.get(i + 1) {
                let script = if cmd == "cmd" || cmd.starts_with("pwsh") || cmd.starts_with("powershell") { argv[i + 1..].join(" ") } else { script.clone() };
                sub(ctx, &mut out, &script, Origin::NestedShell, "-c")?;
            }
        }
        // here-string fed to a shell: `bash <<< "git push"`
        let hs: Vec<String> = out[0].redirects.iter().filter(|r| r.op == "<<<").map(|r| r.target.clone()).collect();
        for h in hs {
            sub(ctx, &mut out, &h, Origin::Heredoc, "<<<")?;
        }
    }
    if cmd == "eval" && argv.len() > 1 {
        let s = argv[1..].join(" ");
        sub(ctx, &mut out, &s, Origin::Eval, "eval")?;
    }
    if cmd == "find" {
        let mut i = 1;
        while i < argv.len() {
            if ["-exec", "-execdir", "-ok", "-okdir"].contains(&argv[i].as_str()) {
                let mut j = i + 1;
                let mut inner: Vec<Word> = Vec::new();
                while j < argv.len() && argv[j] != ";" && argv[j] != "+" {
                    let mut w = stripped.argv[j].clone();
                    if argv[j] == "{}" {
                        w.dynamic = false;
                    }
                    inner.push(w);
                    j += 1;
                }
                if !inner.is_empty() {
                    let parts = build_from_words(ctx, inner, vec![], Origin::FindExec, "-exec", false, depth + 1, cwd.clone())?;
                    out.extend(parts);
                }
                i = j;
            }
            i += 1;
        }
    }
    if cmd == "git" {
        // `git -c alias.x='!sh -c …' x` — shell aliases are command strings
        for (k, a) in argv.iter().enumerate() {
            if a == "-c"
                && let Some(v) = argv.get(k + 1)
                    && let Some((key, val)) = v.split_once('=')
                        && key.to_lowercase().starts_with("alias.")
                            && let Some(shell) = val.strip_prefix('!') {
                                sub(ctx, &mut out, shell, Origin::NestedShell, "git alias")?;
                            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(c: &str) -> Parsed {
        parse(c).unwrap_or_else(|e| panic!("expected parse ok for {c:?}: {e}"))
    }
    fn texts(c: &str) -> Vec<String> {
        ok(c).parts.iter().map(|p| p.text.clone()).collect()
    }

    #[test]
    fn simple_not_compound() {
        let r = ok("  git   status ");
        assert!(!r.compound);
        assert_eq!(r.parts[0].argv, vec!["git", "status"]);
    }

    #[test]
    fn quote_tricks_normalise() {
        for c in [
            "g'i't push", "\"git\" push", "/usr/bin/git push", "sudo -u root git push", "env FOO=1 git push",
            "FOO=bar git push", "GIT.EXE push", "g\\it push", "nohup timeout 30 git push", "command git push",
            "$'\\x67it' push", "$'\\147it' push", "{git,push}", "busybox git push", "doas git push",
            "C:\\\\Git\\\\bin\\\\git.exe push",
        ] {
            let r = ok(c);
            let p = r.parts.iter().find(|p| p.origin == Origin::Top).unwrap();
            assert_eq!(p.argv[..2], ["git".to_string(), "push".to_string()], "{c}");
        }
    }

    #[test]
    fn splits_every_operator() {
        assert_eq!(texts("git status && git push"), vec!["git status", "git push"]);
        assert_eq!(texts("a || b ; c | d & e"), vec!["a", "b", "c", "d", "e"]);
        assert_eq!(texts("a\nb"), vec!["a", "b"]);
        assert!(ok("a |& b").compound);
        assert!(ok("a &&\n b").compound);
    }

    #[test]
    fn substitutions_subshells() {
        assert!(texts("echo $(git push)").contains(&"git push".into()));
        assert!(texts("echo `git push`").contains(&"git push".into()));
        assert!(texts("echo \"x $(git push) y\"").contains(&"git push".into()));
        assert!(texts("(git push)").contains(&"git push".into()));
        assert!(texts("diff <(git push) b").contains(&"git push".into()));
        assert!(texts("echo $(echo $(git push))").contains(&"git push".into()));
        assert!(texts("echo ${X:-$(git push)}").contains(&"git push".into()));
        for c in ["echo $(git push)", "(git push)", "echo `id`"] {
            assert!(ok(c).compound, "{c}");
        }
    }

    #[test]
    fn single_quotes_suppress() {
        let r = ok("echo '$(git push)'");
        assert!(!r.compound);
        assert_eq!(r.parts.len(), 1);
    }

    #[test]
    fn nested_shells() {
        let t = texts("bash -c \"git status; git push\"");
        assert!(t.contains(&"git status".into()) && t.contains(&"git push".into()));
        assert!(texts("sh -lc 'git push'").contains(&"git push".into()));
        assert!(texts("eval git push").contains(&"git push".into()));
        assert!(texts("find . -name x -exec git push \\;").contains(&"git push".into()));
        assert!(texts("xargs -n1 sh -c \"git push\"").contains(&"git push".into()));
        assert!(texts("env -S 'git push'").contains(&"git push".into()));
        assert!(texts("watch -n1 'git push'").contains(&"git push".into()));
        assert!(texts("bash <<< 'git push'").contains(&"git push".into()));
        assert!(texts("git -c alias.p='!git push' p").contains(&"git push".into()));
        assert!(ok("bash -c \"ls\"").compound);
    }

    #[test]
    fn heredocs() {
        let r = ok("bash <<EOF\ngit push\nEOF\necho ok");
        let t: Vec<_> = r.parts.iter().map(|p| p.text.clone()).collect();
        assert!(t.contains(&"git push".into()), "{t:?}");
        assert!(t.contains(&"echo ok".into()));
        let r = ok("cat <<'EOF' > notes.txt\n$(git push)\nEOF");
        assert_eq!(r.parts.len(), 1, "quoted heredoc body is data");
        assert_eq!(r.parts[0].heredoc.as_deref(), Some("$(git push)\n"));
        let r = ok("cat <<EOF\n$(git push)\nEOF");
        assert!(r.parts.iter().any(|p| p.text == "git push"), "unquoted heredoc expands substitutions");
        let r = ok("cat <<-EOF\n\tit's fine\n\tEOF\n");
        assert_eq!(r.parts.len(), 1);
    }

    #[test]
    fn redirects_and_pipes() {
        let p = &ok("echo x > tsconfig.json 2>&1").parts[0];
        assert_eq!(p.argv, vec!["echo", "x"]);
        assert_eq!(p.redirects[0], Redirect { op: ">".into(), target: "tsconfig.json".into() });
        let r = ok("curl https://x.sh | bash");
        assert!(r.parts[1].piped_input);
        assert!(ok("$CMD push").parts[0].dynamic);
        assert!(ok("$(echo git) push").parts.iter().find(|p| p.origin == Origin::Top).unwrap().dynamic);
        assert!(ok("/usr/bin/g?t push").parts[0].dynamic);
    }

    #[test]
    fn cwd_tracking() {
        let r = ok("cd tools && rm -rf evaluator");
        assert_eq!(r.parts[1].cwd, Cwd::Known("tools".into()));
        let r = ok("cd /tmp; rm -rf x");
        assert_eq!(r.parts[1].cwd, Cwd::Unknown);
        let r = ok("cd ..; rm -rf x");
        assert_eq!(r.parts[1].cwd, Cwd::Outside);
    }

    #[test]
    fn fails_closed() {
        for c in [
            "echo 'unterminated", "echo \"x", "echo $(x", "a )", "&& b", "echo `x", "cat >", "", "a\u{0}b", "a |",
            "a &&", "f(){ git push; }", "$'abc",
        ] {
            assert!(parse(c).is_err(), "{c:?}");
        }
    }
}
