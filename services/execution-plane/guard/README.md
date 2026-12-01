# msn-guard (services/execution-plane/guard, Rust)

Security & parsing core of MSN AI SDLC (ARCHITECTURE.md §2, docs/03 §8, docs/06 §7). It serves
`msn.guard.v1.GuardService` (`api/proto/msn/guard/v1/guard.proto`) over gRPC. It is **pure, deterministic and
fail-closed**: anything it cannot parse or validate is denied, and nothing here calls the network.
The one piece of state is the in-memory DNS pin cache.

Callers: the harness-runner (Go) and the platform policy engine (TS) call `AnalyzeShell` before running
any shell tool call. The egress/credential proxies call `CheckEgress` and `SubstituteCredentials`. The
platform/model-gateway call `ScanSecrets` for redaction (TRANSFORM verdicts). Verification calls
`ParseDiff` and `AuditEntropy` on the task diff.

## Run

```bash
export PATH="$HOME/.cargo/bin:$PATH"            # toolchain: stable-x86_64-pc-windows-gnu
cd services/execution-plane/guard
cargo build --release
cargo test                                       # unit + ported + adversarial + proptest + gRPC integration
cargo clippy --all-targets -- -D warnings
./target/release/msn-guard                       # serve on :50091
```

| Env var | Default | Meaning |
|---|---|---|
| `MSN_GUARD_PORT` | `50091` | gRPC port (GuardService + `grpc.health.v1.Health`) |
| `MSN_GUARD_HOST` | `0.0.0.0` | bind address |
| `MSN_GUARD_DNS_PIN_TTL_SEC` | `300` | how long the first DNS answer per host stays pinned; `0` disables pinning across calls |

An invalid value is a startup error, never a silent default. Ctrl-C triggers a graceful shutdown that
drains in-flight RPCs. Health reports `SERVING` for `""` and `msn.guard.v1.GuardService`.

### Debug CLI

```bash
msn-guard check-shell "git status && bash -c 'git push'" --autonomy L1 [--protected tools/evaluator]
msn-guard audit-diff change.diff        # or "-" for stdin; prints the repair-loop feedback + measurements
msn-guard parse-diff change.diff
msn-guard scan-secrets out.log --pii --redact
msn-guard check-egress GET https://api.github.com/repos/acme/x --rule "GET api.github.com/repos/{org}/**" --var org=acme --ip 140.82.112.6
```

Exit codes: 0 = allow / clean, 2 = ask, 3 = deny / findings, 1 = usage or I/O error.

## RPC behaviour

### `AnalyzeShell(ShellRequest{command, autonomy, protected_paths}) → ShellAnalysis`
- **Tokenizer** (`src/shell/parse.rs`, a hardened port of aeip `policy/src/shell.ts`) handles: quotes,
  escapes, `$'…'` ANSI-C (decoded), `$"…"`, `${…}`, line continuations, comments, the operators
  `&& || ; | |& & newline`, `$( )`, backticks, `( )` subshells, `{ }` groups, `<( )`/`>( )`, redirections incl.
  `&> >| <> N>&M`, heredocs `<<`/`<<-` (quoted delimiters mean the body is data; unquoted bodies have their
  substitutions analysed; a body fed to a shell is parsed as commands), here-strings, and bash brace
  expansion `{git,push}`. It tracks `cd`/`pushd` so that `cd tools && rm -rf evaluator` resolves to `tools/evaluator`.
- **Unwrapping**: `bash/sh/zsh/… -c`, `cmd /c`, `pwsh -Command`, `su -c`, `eval`, `env -S`, `xargs`, `find -exec/-execdir/-ok`,
  `sudo/doas/pkexec/runuser`, `env`, `nohup`, `timeout`, `nice`, `flock -c`, `watch '…'`, `busybox`, `npx/pnpm exec/uvx/pipx run`,
  `git -c alias.x='!…'`. A command "name" that contains whitespace or shell syntax is parsed as a command string.
- **Categories** per segment (each maps to a side-effect class): `read` (SE0), `exec`/`write` (SE1), `network` (SE2),
  `permission`/`git_mutating`/`destructive` (SE3), `package_publish`/`deploy`/`remote_exec`/`system` (SE4).
  `side_effect_class` is the maximum over all segments.
- **Rules**:
  - System commands are always denied. So is executing piped or fetched content (`curl|sh`, `bash <(curl …)`,
    `sh -c "$(curl …)"`, `eval "$(curl …)"`), as are raw device writes and recursive deletes of root/home/workspace.
  - **Protected paths** (defaults in `src/protected.rs`, case-insensitive, plus the request's globs) are denied
    for direct writes, redirections, `sed -i`, `tee`, `cp`/`mv`/`ln`, `git checkout --`/`restore`, `chmod`, `tar -C`,
    and `curl -o`. Also denied: **parent-directory** deletes and moves (`rm -rf tools` when `tools/evaluator` is
    protected), wildcard operands (`rm -rf too*`), absolute paths (every suffix is checked), and `..` escapes.
  - **Git guardrails**: push, `reset --hard`, `clean -f`, `branch -D`, `checkout .`/`--`, `restore` and `stash drop`
    need autonomy **≥ L3** (deny below). Force-push and history rewrites need L3 and always ask.
  - Publish and deploy are denied below L3 and always ask at L3+. Destructive commands ask below L3.
    Permission changes ask below L3, and setuid is always denied. Network asks below L2. L0 is read-only.
  - These always ask: dynamic command names (`$CMD`, `$(…)`, globbed names), inline interpreter code
    (`python -c`, `node -e`, awk `system()`), dynamic `eval`/`-c` scripts, privilege escalation, git configs that
    execute (`core.hooksPath`, `core.sshCommand`, …), alias/PATH tampering, `/dev/tcp`, and sensitive-file reads.
    Inline/dynamic code combined with network access is upgraded to deny (download-and-execute), and so is a
    sensitive read combined with network (exfiltration).
  - **Compound commands never inherit an allow**: each segment gets its own verdict and the strictest one
    wins. Unparseable input, an unknown autonomy, or NUL bytes all give `deny` with `parse_ok=false`.
- `segments[].operator` is the connector that introduced the segment: `""`, `&&`, `||`, `;`, `|`, `&`, `$()`,
  `` ` ``, `<()`, `( )`, `-c`, `eval`, `-exec`, `heredoc`, `<<<`, `env -S`, `cmdstring` or `git alias`.
  `segments[].flags` holds markers such as `piped`, `dynamic`, `inline_code`, `privileged`, `protected_path`,
  `recursive_delete`, `git:push`, `nested:substitution` and `wrapper:sudo`.
- `touched_paths` lists write/delete targets, resolved against the tracked `cd`.

### `CheckEgress(EgressRequest{rules, method, url, resolved_ips, vars}) → EgressDecision`
- DSL: `"GET,POST api.github.com/repos/{org}/**"` (methods or `*`; host, `*.suffix` or an IP literal, optional `:port`;
  path segments may be a literal, `*`, `a*b` or `**`). `{vars}` are bound first, and values must match `[A-Za-z0-9._-]+`.
  Any invalid rule makes the whole decision a deny.
- The URL is parsed by hand, and these are rejected: userinfo, `%`/NUL/CR/LF/space/backslash in the host,
  non-ASCII hosts, encoded `/ \ . NUL` in the path, dot-segments, empty segments, and non-http(s) schemes.
  IP literals in every spelling (`2130706433`, `0x7f.1`, `0177.0.0.1`, `[::ffff:…]`) are recognised as IPs.
- **IP literals are allowed only when a rule names an IP explicitly**, and even then private, loopback,
  link-local, CGNAT and reserved ranges stay denied. Metadata endpoints are never allowed: `169.254.169.254`,
  `fd00:ec2::254`, `metadata.google.internal`, `100.100.100.200` and others, including IPv4-mapped and NAT64 forms.
  `localhost`, `*.localhost` and `*.local` are denied.
- **DNS pinning**: when `resolved_ips` is given, every address must be public and non-metadata. The server keeps
  a `DnsPinCache` keyed by host: the first good answer is pinned for `MSN_GUARD_DNS_PIN_TTL_SEC`, and later answers
  must stay a subset of it (rebinding gives a deny). With no `resolved_ips` the decision is policy-only, and the
  reason says `DNS not pinned`.

### `SubstituteCredentials(SubstituteRequest) → SubstituteResponse`
- Placeholders are `msn_cred_[A-Za-z0-9]{16,64}`. They are substituted **only** in `Authorization`,
  `Proxy-Authorization` and `x-api-key`, or as the **password** of HTTP Basic auth (decoded, replaced, re-encoded).
  A placeholder anywhere else is a deny: URL/query, other headers, a Basic username, or a malformed `msn_cred_…`.
- Every placeholder must match exactly one binding. That binding must have a tenant and task, must not be
  expired (`expires_at_unix > now`; 0 is treated as invalid), and must match the request: the DNS host
  (`host_pattern` exact or `*.suffix`), the path (`path_pattern` in egress-DSL glob form; empty means any path), and the
  method (`methods`; empty means any). `secret_ref` must resolve in `resolved_secrets` to a non-empty value with no
  control characters. Placeholders from different tenants or tasks in one request are denied.
- **Tenant/task scoping**: the proto has no request-level tenant or task fields, so the proxy sends the control
  headers `x-msn-tenant-id` / `x-msn-task-id`. They must match the binding and are stripped from the output headers.
  Header names that differ only in case (duplicates) are denied as smuggling attempts.
- On deny: `ok=false`, empty `headers`, and a `denied_reason` that never contains secret material.
  `now_unix=0` means server time.
- Response scrubbing is `secrets::redact_known_secrets(text, &[secret…])`, a library function: it redacts the
  known secrets, their base64 forms, and every token shape the scanner knows.

### `ScanSecrets(ScanRequest{text, redact, include_pii}) → ScanResponse`
- **Secrets**:
  - Private keys (PEM, including unterminated ones), AWS access and secret keys.
  - GitHub (`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`/`github_pat_`), GitLab (`glpat-`…), Slack tokens and webhooks.
  - Anthropic (`sk-ant-`), OpenAI (`sk-`, `sk-proj-`), Google API, Stripe, npm and PyPI tokens.
  - JWTs, Bearer/Basic credentials, connection-string and URL passwords, `password=`/`api_key:` style assignments.
  - **Generic high-entropy assignments**: a key name containing key/token/secret/pass/cred/auth/sig/salt, a value of
    at least 16 characters with Shannon entropy ≥ 3.5 bits/char and at least 2 digits, and the value is not
    snake/kebab-case identifier-shaped.
- **PII** (only when `include_pii`): emails, phone numbers, cards (Luhn-validated), SSNs (range-validated) and IBANs.
- `start`/`end` are **Unicode scalar (char) offsets**, end-exclusive. `preview` never contains the secret
  (`ghp_…[github_token, 40 chars]`). With `redact=true`, `redacted` replaces each span with `[REDACTED:<kind>]`
  and keeps assignment prefixes (`password=[REDACTED:credential_assignment]`). Rules apply in priority order
  and overlapping matches are dropped. Text over 16 MiB gets `INVALID_ARGUMENT`.

### `ParseDiff(DiffRequest) → ParsedDiff`
Handles git and plain unified diffs: renames, copies (with similarity), mode changes, `new`/`deleted file mode`,
`Binary files … differ` and `GIT binary patch` payloads (skipped), multiple hunks, `\ No newline at end of file`,
`a/ b/ i/ w/ c/ o/` prefixes, `/dev/null`, C-quoted paths with octal UTF-8 escapes, timestamps, and CRLF.
Hunk bodies are consumed by line count, so `--- foo` inside a hunk is not mistaken for a header. `status` is one of
`added | deleted | modified | renamed | copied`. A hunk with no file header returns `INVALID_ARGUMENT`.

### `AuditEntropy(EntropyRequest) → EntropyReport`
Detectors (`src/entropy/detectors.rs`, ported from aeip `entropy-auditor`):

| Dimension | Rules | Severity |
|---|---|---|
| test_weakening | `test_file_deleted`, `test_file_moved_out`, `skip_or_only_added`, `assertions_removed` (net), `assertions_loosened` (strict→weak matcher), `tautological_assertion`, `snapshot_mass_update` (>3) | blocking |
| suppression | `suppression_added` (eslint-disable, @ts-ignore/expect-error/nocheck, biome-ignore, # noqa, # type: ignore, pylint/pyright, phpcs:ignore, @phpstan-ignore, @psalm-suppress, //nolint, NOLINT, @SuppressWarnings, `#[allow(…)]`, coverage ignores, nosemgrep/nosec, rubocop:disable), `new_any` (TS) | blocking if `block_suppressions`, else warning |
| config_tampering | `protected_path_changed` (defaults + `protected_paths`) | blocking |
| dependency_bloat | `new_dependency`, `too_many_new_dependencies` (> `max_new_dependencies`). Reconstructed from hunks for package.json, composer.json, requirements*.txt, pyproject.toml (PEP 621 + Poetry), Pipfile, go.mod (`// indirect` ignored) and Cargo.toml (all `*dependencies` tables) | warning |
| duplication | `duplicated_code`: token shingling over added blocks (literals normalised, comments stripped, `duplication_min_tokens` window, default 25), moves excluded; fires when % > `max_duplication_pct` | warning |
| complexity | `complexity_increase`: decision points added − removed > `max_complexity_delta` | warning |
| architecture_drift | `forbidden_import`: imports on added lines (JS/TS/Py/PHP/Go/Java/Kotlin/C#/Rust/Ruby; relative specifiers resolved) whose target matches `to_glob` from a file matching `from_glob`; `reason` goes into threshold/suggestion | blocking |
| residue | `temp_file` (*.orig, *.bak, *.swp, …), `debug_residue` (console.log, debugger, print(, pdb, var_dump, dd(, print_r, System.out, fmt.Println, binding.pry, dbg!, Console.WriteLine, hard-coded DEBUG flags) | blocking |
| ownership | `outside_ownership`: a changed path (incl. rename sources) outside `ownership_paths` (only when given) | blocking |
| docs_drift | `public_api_without_docs` (`public_api_globs`, default openapi/proto/graphql/…); `schema_without_docs` (migrations/sql/prisma) | blocking if `block_docs_drift`, else warning / warning |
| todo_stub | `todo_or_stub`: TODO/FIXME/XXX/HACK, NotImplemented*, `unimplemented!`/`todo!`, "not implemented" throws/panics | blocking |

- Lines that are only *moved* within a file are not counted as new; this applies to suppressions, TODOs and residue.
- Each finding carries the measured `value`, the `threshold`, a `location` (`path:line`) and a concrete
  `suggestion`. Findings are sorted deterministically by dimension, then location, then rule.
- `score` = 10 × blocking + 3 × warnings + duplication % + ½ × max(0, complexity delta) + new dependencies.
  `within_thresholds` is true when there are no blocking findings.
- When `thresholds` is absent the T2 defaults apply (3 % / 2 / 10 / block / block / 25). When it is present,
  the values are taken literally, except `duplication_min_tokens ≤ 0`, which becomes 25.
- An empty `public_api_globs` / `docs_globs` means use the defaults.

## Calling it from other services

- **Go** (harness-runner/orchestrator): `guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"`, then
  `guardv1.NewGuardServiceClient(conn).AnalyzeShell(ctx, &guardv1.ShellRequest{Command: cmd, Autonomy: "L2", ProtectedPaths: contract.ProtectedPaths})`.
  Treat `ask` as an approval request and `deny` as final; per docs/00 §4, a permission denial never falls back.
- **TypeScript** (platform policy engine / tool-gateway): load `api/proto/msn/guard/v1/guard.proto` with `@grpc/proto-loader`
  and call `GuardService.CheckEgress` / `SubstituteCredentials`. If the guard is unreachable, fail closed.
- **Python** (ai/model-gateway): `from msn.guard.v1 import guard_pb2, guard_pb2_grpc`, then call
  `GuardServiceStub(channel).ScanSecrets(guard_pb2.ScanRequest(text=..., redact=True, include_pii=True))`.
- The address is `localhost:50091`. Health check: `grpc_health_probe -addr=localhost:50091 -service=msn.guard.v1.GuardService`.

## Performance

Release build, `cargo test --release --test perf -- --ignored --nocapture`, on the dev laptop:

| Operation | Cost |
|---|---|
| `AnalyzeShell` simple command (`git status`, 1 extra protected glob) | ~50 µs |
| `AnalyzeShell` compound with `bash -c` + heredoc | ~100 µs |
| `CheckEgress` (bind vars, compile 2 rules, match, DNS check) | ~9 µs |
| `ScanSecrets` 10 KB, PII + redact | ~90 µs |
| `ParseDiff` 200 files / 27 KB | ~0.2 ms |
| `AuditEntropy` 200 files / 27 KB (all detectors) | ~6 ms |

Most of the shell cost is compiling the request's extra protected globs. Callers that send the same
`protected_paths` every time could be served from a cache (not implemented; it is a small change in `Protected::with_defaults`).

- Defaults (≈70 protected globs, sensitive-file globs, all detector regexes) compile once (`LazyLock`).
  Per-request extra globs compile per call.
- The parser is linear in input except nested substitutions. It is bounded by 32 KiB command length,
  nesting depth 8, 512 parts and 64 brace-expansion results. Diffs are capped at 64 MiB and gRPC messages at 64 MiB.
- Diff, entropy, scan and shell work runs on `spawn_blocking` so the tonic reactor stays responsive.

## Dependency versions / build notes

tonic 0.12.3, prost 0.13, tonic-health 0.12.3, tonic-build 0.12.3 + **protox 0.7.2** (pure-Rust proto compiler, no
`protoc`; compatible with prost 0.13), tokio 1.40.0, tokio-stream 0.1.16, regex 1, base64 0.22, proptest 1.5.0 (dev).

**windows-gnu pinning** (in `Cargo.toml`/`Cargo.lock`): newer tokio/mio/socket2 (windows-sys ≥ 0.60 / windows-link),
tempfile ≥ 3.15 and getrandom 0.3+ (via proptest ≥ 1.6 or tempfile) use `raw-dylib`. On the GNU toolchain that needs
`dlltool` plus an assembler, and this machine does not have one. The crate therefore pins tokio `=1.40.0`, mio 1.0.2,
hyper-util 0.1.10, tempfile 3.14.0, tokio-stream 0.1.16, errno 0.3.9 and proptest `=1.5.0`, so that everything resolves
to windows-targets 0.52 (prebuilt import libraries). Do not run `cargo update` without re-checking
`cargo tree -i windows-link`. On Linux/MSVC the pins are harmless and can be relaxed.

## Deviations from the v2 TypeScript implementation

- Git guardrails require **L3** (TS default was L2) for push/reset --hard/clean -f/branch -D/checkout ./stash drop, per the brief.
- Shell analysis is **self-contained**: built-in categories and rules replace the TS policy engine plus rule
  bundle. The platform policy engine can still add its own rules on top of `segments`.
- Additions over TS:
  - Heredoc and here-string analysis, ANSI-C quote decoding and brace expansion.
  - Tracking of `cd`, `env -S`, `watch`/command-string handling, `git -c alias` expansion, npx/uvx/pnpm exec unwrapping.
  - Parent-directory, wildcard and absolute-path protected-path checks; `ln` sources treated as write targets;
    `find -delete`, `rsync --delete`, `tar -C` and `curl -o` handled.
  - Sensitive-read and exfiltration rules, and download-and-execute escalation.
  - A trailing `|`, `&&` or `||` is a parse error.
- Credentials: the broker's issue/revoke state lives in the caller. The guard validates bindings passed per call.
  `x-api-key` is the only extra header (the TS version also allowed `private-token`/`x-auth-token`). Basic-auth password
  substitution is new.
- Entropy: the request carries no before/after contents, coverage, bundle size or license/CVE checker, so the
  `coverage_drop`, `bundle_*`, `license_violation` and `vulnerable_dependency` rules and whole-file complexity are not
  available. Duplication only compares added code with other added code (no repo corpus over RPC; the library supports
  a corpus). There is no tier. Architecture findings use rule `forbidden_import`, since the proto rule has no name.
  Cargo.toml and pyproject.toml manifests are added.

## Contract gaps (proto changes suggested, not made)

1. `SubstituteRequest` has no `tenant_id` / `task_id`. The workaround is the control headers `x-msn-tenant-id` / `x-msn-task-id`.
2. There is no RPC to scrub upstream responses of the real secrets just substituted. Suggested: `ScanRequest.known_secrets`
   (the library function `redact_known_secrets` already exists).
3. `FileDiff` lacks `old_mode`, `new_mode`, `similarity` and `hunk.section`; mode-only changes surface as `modified` with no hunks.
4. `ShellSegment` lacks per-segment `verdict`, `reasons` and `text`. The reasons are prefixed `segment N \`…\`` instead.
5. `EntropyRequest` lacks a tier, before/after contents, coverage, bundle size and a dependency verdict list.
   `EntropyReport` lacks measurements. `ArchitectureRule` lacks a name.
6. `EgressRequest` has no `allow_private` / `allow_ip_literals` options and no tenant (the pin cache is keyed by host only).
