# Administration module (`/admin`)

Identity and access administration per tenant: users and teams, per-project role bindings, SSO (OIDC Authorization
Code + PKCE) with server-side sessions, API tokens / service accounts, and the registry of tool integrations whose
credentials the tool-gateway uses. Every change is a hash-chained event plus an append-only audit entry.

| Layer | Where |
|---|---|
| Data | `db/postgres/migrations/0022_admin.sql` (schema `admin`, 12 tables, RLS enabled + forced) |
| Platform (TS/NestJS) | `services/control-plane/platform/src/admin/` · REST `/v1/admin/**`, `/v1/auth/**` · tRPC `admin.*` (`src/trpc/admin.router.ts`) |
| Auth wiring | `src/auth/authenticator.ts` (`AuthExtension`, registered by `AdminModule`) |
| Tool-gateway (TS) | `services/control-plane/tool-gateway/src/integrations/` · gRPC `msn.tools.v1.IntegrationAdmin` (`api/proto/msn/tools/v1/integrations.proto`) |
| Console (Next.js) | `apps/console/app/admin`, `components/admin/*`, `app/login/**`, `app/api/auth/**`, `app/api/admin/sso-test`, `lib/admin.ts`, `lib/admin-flows.ts`, `lib/server/session.ts` |

## Data model (`admin.*`)

| Table | Purpose |
|---|---|
| `users` | humans and service accounts; `status` invited → active → deactivated; `subject` = IdP `sub` or dev-token principal; `profile` JSON |
| `invitations` | single-use, expiring (default 7 days, `MSN_ADMIN_INVITE_TTL_SEC`); only `sha256(secret)` stored |
| `teams`, `team_members` | membership `source` = manual or sso (SSO group sync never touches manual rows) |
| `role_bindings` | role ∈ viewer, member, lead, approver, admin, auditor → user or team; `project_id` NULL = tenant-wide; `source` manual / sso / bootstrap |
| `sessions` | console sessions: token hash, `expires_at` (max age), `idle_timeout_sec`, `last_seen_at`, `revoked_at` + reason |
| `api_tokens` | token hash, scopes (roles), expiry, `last_used_at`, revocation |
| `secrets` | envelope-encrypted secret material, referenced by id (`sec_…`) |
| `sso_configs` | issuer, client id, client-secret ref, scopes, allowed redirect URIs, `claims_mapping` JSON, `session_policy` JSON, last test |
| `oidc_login_states` | sha256(state), nonce, encrypted PKCE verifier, redirect URI, purpose login/test; single use, 10 min |
| `integrations` | kind, name, enabled, `config` JSON (validated per kind), `secret_ref`, health status/detail/latency/checked-at, version |
| `audit_log` | append-only (UPDATE/DELETE revoked from `aeip_app`); each row references its `events.event_log` event id |

Credentials are opaque: `<kind>.<b64url(tenant)>.<id>.<secret>` (`msnses` session, `msnpat` API token, `msninv`
invitation). The tenant travels in the token so the lookup runs under that tenant's RLS; only `sha256(secret)` is stored
and compared in constant time. A token re-labelled for another tenant is not found.

## Secrets: envelope encryption

`crypto.ts`: a fresh 256-bit DEK encrypts the secret (AES-256-GCM); the DEK is wrapped by the KEK (AES-256-GCM).
AAD on both layers = `msn-admin|<tenant>|<purpose>#<secret id>`, so a ciphertext copied to another tenant or secret
does not decrypt. KEK from env: `MSN_ADMIN_KEK` (base64, 32 bytes) + `MSN_ADMIN_KEK_ID`; `MSN_ADMIN_KEK_PREVIOUS`
(`kid:base64,…`) keeps old keys for decryption during rotation. Without a KEK, local/dev/test use a fixed development
key; staging/prod refuse to start. Secrets are **write-only**: inputs accept them, no view type carries them (the API
returns `hasSecret`), events and audit details pass through `redact()`. The tool-gateway decrypts with the same KEK;
plaintext never crosses an API.

## RBAC

`permissions.ts` is the server permission table: each permission lists the roles its guards accept (`@Roles` on
REST, `perm()` on tRPC) and the matrix applies the `hasRole` implications (admin ⊃ lead ⊃ member, admin ⊃ approver,
platform-admin ⊃ all). A unit test compares the table with the REST controllers' metadata. The console "Roles &
permissions" tab renders `admin.permissions`; nothing is hardcoded in the UI.

Effective roles, resolved server-side by `IdentityService` (the Authenticator extension):

| Credential | Roles |
|---|---|
| console session (`msnses`) | directory bindings: user's own + its teams' (tenant-wide → `roles`, per project → `projectRoles`) |
| API token (`msnpat`) | scopes ∩ owner's current roles (with implication); revoked/expired/owner-inactive → 401 |
| dev token / JWT bearer | token claims ∪ directory bindings; a deactivated directory user is refused |

Role lookups are cached for `MSN_ADMIN_ROLE_CACHE_MS` (default 15 s) and invalidated in-process on every admin
change. Session and API-token validity is read from the DB on every request, so revocation is immediate. Existing
platform guards (`hasRole`) consume `roles` unchanged; project-scoped bindings are exposed as `projectRoles`
(`hasProjectRole()` helper) and do not grant tenant-wide access.

Guardrails (directory.service.ts, under a per-tenant advisory lock):

- **Last admin**: an operation that would take the tenant from ≥ 1 to 0 active directory admins (tenant-wide `admin`,
  direct or via a team) is rolled back with `409 LAST_ADMIN`. That covers revoking a binding, deactivating a user,
  removing a team member, deleting a team, and SSO group sync, which keeps the last admin binding.
- **No self-elevation**: an actor cannot grant roles to themself or to a team they belong to, or add themself to a
  team (`403 SELF_ELEVATION`). Admins cannot deactivate themselves.
- **Bootstrap**: dev-token / JWT principals get a directory row on their first admin call. If the tenant has no
  directory admin yet and the credential carries `admin`, that binding is recorded (`source = bootstrap`).
- **Deactivation** revokes sessions, API tokens and pending invitations in the same transaction.

## SSO (OIDC Authorization Code + PKCE)

```
login page ─POST /api/auth/sso/start──▶ console ─POST /v1/auth/sso/start─▶ platform: discovery, state, nonce, PKCE S256
   ◀── 303 to IdP authorize URL + httpOnly msn_oidc_state cookie (path /api/auth, 10 min)
IdP ─302 /api/auth/callback?code&state─▶ console: state == cookie? ─POST /v1/auth/sso/callback─▶ platform:
   consume state (single use) → token endpoint (code + code_verifier, client_secret_basic/post) → ID token:
   signature (JWKS), iss, aud (+azp), exp/nbf, iat, nonce → claims mapping → link/activate/provision user →
   sync SSO teams + roles → server-side session (policy: max age, idle timeout)
   ◀── msnses token → httpOnly msn_session cookie → redirect to returnTo (same-origin path only)
```

Claims mapping (`sso_configs.claims_mapping`, zod `ClaimsMappingSchema`):

```json
{
  "subjectClaim": "sub", "emailClaim": "email", "nameClaim": "name", "groupsClaim": "groups",
  "requireEmailVerified": true, "allowedEmailDomains": ["example.com"], "autoProvision": false,
  "defaultRoles": [{ "role": "viewer" }],
  "groupMappings": [
    { "group": "engineering", "team": "Engineering", "roles": [{ "role": "member" }] },
    { "group": "release-managers", "roles": [{ "role": "approver", "projectId": "shop" }] }
  ]
}
```

User linking on login: existing `subject` → invitation carried in the flow (e-mail must match) → verified e-mail of an
invited or active user without a subject → `autoProvision` → otherwise refused. A deactivated user is always refused.
**Test login** (admin, SSO tab) runs the same round trip with `prompt=login` and `purpose=test`: it creates no session
and stores the mapped identity, or the error, on the config.

Tested against an in-process fake OpenID Provider (`platform/test/admin-fake-oidc.ts`, RSA keys generated per run): happy
path, wrong PKCE verifier, and bad/replayed state, nonce, signature, expiry, audience, issuer and `alg: none`.

### Configuring an identity provider

Redirect URI: `<console origin>/api/auth/callback` (also listed in the SSO form's *Redirect URIs*; set
`MSN_CONSOLE_URL` when the console sits behind a proxy). Use a confidential client with PKCE.

- **Keycloak**: Clients → Create (OpenID Connect, Client authentication ON, Standard flow ON). Valid redirect URI as
  above; Advanced → *Proof Key for Code Exchange Code Challenge Method* = S256. Issuer
  `https://<host>/realms/<realm>`. Groups: add a *Group Membership* mapper (token claim `groups`, full path OFF), or use
  `groupsClaim: "realm_access.roles"`.
- **Microsoft Entra ID**: App registrations → New (Web, redirect URI as above) → Certificates & secrets → client
  secret. Issuer `https://login.microsoftonline.com/<tenant-id>/v2.0`. Token configuration → *groups claim* (group
  object ids are used as `group` values) and the optional claim `email`. Entra does not emit `email_verified`, so set
  `requireEmailVerified: false` together with `allowedEmailDomains`.
- **Okta**: Applications → Create App Integration → OIDC, Web Application, grant *Authorization Code*, PKCE required.
  Issuer `https://<org>.okta.com/oauth2/default` (custom authorization server). Add a `groups` claim (filter e.g. regex
  `.*`) to the ID token.

## Password sign-in & self-service (migration `0025_password_auth.sql`)

E-mail + password is a second sign-in method next to SSO, controlled per tenant by `admin.auth_policies`
(Administration → *Sign-in & SSO*: on/off, minimum length 8–128 (default 12), lockout threshold (5) and duration (15 min)).
Password sign-in can only be turned off while SSO is enabled, so a tenant always keeps a way in.

- **Storage**: `admin.password_credentials` holds one scrypt hash per user (`scrypt$<logN>$<r>$<p>$<salt>$<hash>`,
  N = 2^17, r = 8, p = 1 — `MSN_ADMIN_SCRYPT_LOGN`; weaker hashes are re-hashed at the next successful sign-in). No
  plaintext anywhere: inputs pass through `redact()` like every other secret.
- **Who sets a password**: only the user — when accepting an invitation, through a single-use reset link, or on
  *My account* (current password required). Admins never see or choose passwords; they issue reset links
  (`POST /v1/admin/users/{id}:resetPassword`, token `msnrst…` shown once, sha256 stored, 24 h —
  `MSN_ADMIN_PASSWORD_RESET_TTL_SEC`; issuing a new link revokes older ones). Changing or resetting a password revokes
  the user's other sessions. Reset links are not bearer credentials.
- **Policy check** (NIST SP 800-63B style): length, not a single repeated character, not containing the e-mail name,
  not in a small common-password list.
- **E-mail-first sign-in** (console `/login` asks only for e-mail + password, no organization id): with `tenant`
  omitted the platform looks the e-mail up in `admin.login_directory` (migration 0031: `(email, tenant_id)` only, no
  RLS, not granted to `aeip_app`, read via the owner connection, kept in sync by a SECURITY DEFINER trigger on
  `admin.users`) and checks each candidate tenant under its own RLS scope. One tenant accepts the password → session
  there; several → 409 `ORG_CHOICE_REQUIRED` with `errors.organizations` (`{tenantId, name}` of the matching tenants
  only), the console shows a picker and the user signs in again with `tenant`. A wrong password counts as a failure in
  every candidate tenant. SSO stays available on `/login` under "Sign in with SSO" (organization id required).
- **Sign-in** (`POST /v1/auth/password/login {tenant?, email, password}`): one generic 401 for unknown e-mail, wrong
  password, no password, inactive or locked user, with the same scrypt work on every path (no enumeration, no timing
  oracle). `lockoutThreshold` consecutive failures lock the account for `lockoutSec` (audited `password_locked`); a reset
  link unlocks it. Rate limits: per (tenant, e-mail) 10/min and per tenant 300/min in the platform
  (`MSN_ADMIN_LOGIN_RATE_ACCOUNT|TENANT`), per client IP 20/min in the console (`MSN_TRUST_PROXY=1` to use
  `x-forwarded-for` behind a trusted proxy). Sessions use `auth_method = 'password'` and the SSO session policy (or the default).
- **My account** (`/account`, any signed-in directory user): profile, effective roles + project roles + permissions,
  password set/change, own sessions with *Revoke* and *Sign out other sessions*. Session and password operations need a
  console session (API and dev tokens are refused with `SESSION_REQUIRED`).

## Integrations registry

Kinds and their JSON config (zod `IntegrationConfigSchemas`); the secret is a separate write-only field:

| Kind | Config | Secret | Test connection (tool-gateway) |
|---|---|---|---|
| `github_app` | appId, installationId?, apiBaseUrl, owner? | App private key (PEM) | `GET /app` with the App JWT (+ installation token when `installationId` is set) |
| `gitlab` | baseUrl, projectPath? | access token | `GET /api/v4/user` (+ project) |
| `github_actions` | githubAppIntegrationId, repository, defaultWorkflow? | — (linked App) | installation token + `GET /repos/{repo}/actions/workflows` |
| `jira` | baseUrl, authKind basic/bearer, email? | API token | `GET /rest/api/3/myself` |
| `slack_webhook` | channelLabel? | webhook URL | `POST {}`: Slack answers 400 `no_text` for a live hook and posts nothing |
| `mcp_server` | serverName, url (Streamable HTTP only), trust, toolAllowlist?, timeoutMs? | bearer token (optional) | MCP initialize + `tools/list` |

An integration is created disabled. A kind whose secret is required cannot be enabled without one. GitHub Actions
needs its linked GitHub App enabled, and a GitHub App cannot be disabled or deleted while an enabled Actions
integration uses it. Enable, disable, update, delete and test are each an event plus an audit entry. **Test
connection**: platform → `IntegrationAdmin.TestConnection` (gRPC, `MSN_TOOL_GATEWAY_ADDR`) → the tool-gateway re-reads
the registry, decrypts, probes with the existing connectors and returns {ok, detail, probe, latency, code}, with
secrets scrubbed from `detail`. The platform stores this health on the row. An unreachable gateway is recorded as
unhealthy (`UPSTREAM_TRANSIENT`).

**Tool-gateway provider**: `wireIntegrationRegistry()` replaces the `jira`, `github_app` and `github_actions` backends
with `TenantRoutedBackend`s that keep the same ids. Per call, the tenant's ENABLED registry entry is turned into the
existing connector (cached per entry version). When the tenant has none, the call uses the env-configured connector,
which is the unchanged behaviour. When there is neither, the call fails with `PERMISSION_DENIED`, which never falls
back. The registry is cached for 30 s (`MSN_TOOL_INTEGRATION_CACHE_MS`) and invalidated through `InvalidateRegistry`
after each admin change. Hosts set by tenant admins must be https and resolve to public addresses outside local/dev/test
(SSRF guard). MCP servers are HTTP only, so a tenant can never make the gateway spawn a process.

## APIs

REST (problem+json errors; `{id}:action` custom methods):

| Method | Path | Who |
|---|---|---|
| GET | `/v1/auth/sso/info?tenant=` | public: `{ssoEnabled, provider, passwordLogin}` |
| POST | `/v1/auth/password/login`, `/v1/auth/password/reset/info`, `/v1/auth/password/reset` | public (console server) |
| GET/PATCH/PUT | `/v1/auth/me/security`, `/v1/auth/me/profile`, `/v1/auth/me/password` | signed-in directory user (password: console session) |
| GET/POST/DELETE | `/v1/auth/me/sessions`, `/v1/auth/me/sessions/revoke-others`, `/v1/auth/me/sessions/{id}` | console session |
| POST | `/v1/auth/sso/start`, `/v1/auth/sso/callback` | public (console server) |
| POST | `/v1/auth/invitations/info`, `/v1/auth/invitations/accept` | public, token in the body |
| GET/POST | `/v1/auth/me`, `/v1/auth/logout` | any credential |
| GET | `/v1/admin/permissions` | any user |
| GET/POST | `/v1/admin/users` (list / invite), `GET /v1/admin/users/{id}`, `PATCH …/{id}/profile`, `POST …/{id}:deactivate\|:reactivate\|:resendInvitation\|:resetPassword`, `DELETE /v1/admin/sessions/{id}` | admin |
| GET/POST/DELETE | `/v1/admin/teams`, `/v1/admin/teams/{id}`, `/v1/admin/teams/{id}/members[/{userId}]` | admin |
| POST/DELETE | `/v1/admin/role-bindings[/{id}]` | admin |
| GET/PUT/POST | `/v1/admin/sso`, `/v1/admin/sso/test`, `/v1/admin/auth-policy` | admin |
| GET | `/v1/admin/integrations/directory` (connector directory for the console Plugins page: name, kind, on/off, health, `uses30d` / `lastUsedAt` = agent tool calls through the gateway in 30 days; no config or secret metadata) | any signed-in user |
| GET/POST/PATCH/DELETE | `/v1/admin/integrations[/{id}]`, `POST …/{id}:enable\|:disable\|:test` | admin |
| GET/POST/DELETE | `/v1/admin/api-tokens[/{id}]` | admin |
| GET | `/v1/admin/audit?limit&before&targetKind` | admin, auditor |

tRPC: `admin.me`, `admin.updateMyProfile`, `admin.logout`, `admin.permissions`, `admin.mySecurity`, `admin.mySessions`,
`admin.revokeMySession`, `admin.revokeMyOtherSessions`, `admin.changeMyPassword`,
`admin.users.{list,get,invite,resendInvitation,deactivate,reactivate,updateProfile,revokeSession,resetPassword}`,
`admin.teams.{list,create,delete,addMember,removeMember}`, `admin.roles.{grant,revoke}`,
`admin.sso.{get,put,startTest,authPolicy,putAuthPolicy}`, `admin.integrations.{directory,list,create,update,setEnabled,delete,test}`,
`admin.tokens.{list,create,revoke}`, `admin.audit`.

Events (`admin.*`, also in `admin.audit_log`): user_provisioned, user_invited, invitation_reissued,
user_activated, user_deactivated, user_reactivated, user_profile_updated, user_identity_linked, team_created,
team_deleted, team_member_added, team_member_removed, role_granted, role_revoked, sso_claims_synced, session_created,
session_revoked, service_account_created, api_token_created, api_token_revoked, sso_config_updated, sso_enabled,
sso_disabled, sso_test_completed, integration_created, integration_updated, integration_enabled,
integration_disabled, integration_deleted, integration_tested, auth_policy_updated, password_set, password_locked,
password_reset_issued.

## Console

- `/login`: tenant field (pre-filled from `MSN_CONSOLE_TENANT`). *Sign in with SSO* appears when the tenant has SSO
  enabled; *e-mail + password* when the tenant allows password sign-in. *Developer sign-in* (paste a dev token) appears only when `MSN_ENV` is local/dev/test. `MSN_CONSOLE_AUTH_MODE=dev` is unchanged.
- `/login/invite?token=`: accept an invitation — set a password (when allowed) and/or go through SSO.
- `/login/reset?token=`: set a new password from an admin-issued reset link (signs in, other sessions revoked).
- `/account`: My account (profile, roles & permissions, password, sessions); the user name in the nav links to it.
- The session cookie `msn_session` (httpOnly, SameSite=Lax, Secure on https) holds the opaque `msnses` token. Server
  components resolve subject, tenant and roles through `GET /v1/auth/me`, once per request. *Sign out* in the nav
  revokes the session on the platform.
- `/admin` (admin only; anyone else gets a 403 panel) has these tabs:
  - **Users**: invite (the link is shown once), role editor (tenant-wide or per project), deactivate/reactivate, resend invitation, password status (set / locked) and *Reset password* (single-use link shown once).
  - **Teams**: members and team roles.
  - **Roles & permissions**: the server-generated matrix.
  - **Sign-in & SSO**: sign-in policy (password on/off, length, lockout); SSO config form with a write-only secret, claims-mapping JSON, session policy and *Test login*.
  - **Integrations**: cards with health, *Test connection*, enable/disable and secret rotation.
  - **API tokens**: the token is shown once; scopes, expiry, last used, revoke.
  - **Audit**: filter by target kind, paging.

## Environment

| Service | Variable | Default | Meaning |
|---|---|---|---|
| platform + tool-gateway | `MSN_ADMIN_KEK`, `MSN_ADMIN_KEK_ID`, `MSN_ADMIN_KEK_PREVIOUS` | dev key (local/dev/test only) | KEK for admin secrets (required in staging/prod) |
| platform | `MSN_ADMIN_ROLE_CACHE_MS` | 15000 | directory role cache |
| platform | `MSN_ADMIN_INVITE_TTL_SEC` | 604800 | invitation lifetime |
| platform | `MSN_ADMIN_PASSWORD_RESET_TTL_SEC` | 86400 | password reset link lifetime |
| platform | `MSN_ADMIN_SCRYPT_LOGN` | 17 | scrypt cost (log2 N) for password hashes |
| platform | `MSN_ADMIN_LOGIN_RATE_ACCOUNT`, `MSN_ADMIN_LOGIN_RATE_TENANT` | 10, 300 | password sign-in attempts / minute / replica |
| console | `MSN_TRUST_PROXY` | unset | `1`: rate-limit sign-in by `x-forwarded-for` (only behind a trusted proxy) |
| ai | `MSN_PLATFORM_URL`, `MSN_AI_AUTH_CACHE_SEC` | —, 15 | resolve console sessions / API tokens on the AI admin API via `GET /v1/auth/me` |
| platform | `MSN_TOOL_GATEWAY_ADDR`, `MSN_TOOL_GATEWAY_DEADLINE_MS` | localhost:50081, 20000 | IntegrationAdmin client |
| tool-gateway | `MSN_TOOL_INTEGRATION_REGISTRY` | true (with the postgres store) | registry-backed connectors |
| tool-gateway | `MSN_TOOL_INTEGRATION_CACHE_MS` | 30000 | registry cache |
| tool-gateway | `MSN_ENV` | local | private hosts allowed only in local/dev/test |
| console | `MSN_CONSOLE_URL`, `MSN_CONSOLE_TENANT` | request origin, — | OIDC redirect base, login tenant |

## Known limits

- There is no self-service "forgot password" e-mail (the platform sends no mail): an admin issues the reset link and
  delivers it over a trusted channel.
- Password sign-in has no second factor; tenants that need MFA should require SSO (IdP-enforced MFA) and turn password
  sign-in off.
- The role cache is per process. Other platform replicas see role changes after at most `MSN_ADMIN_ROLE_CACHE_MS`.
  Session and token revocation is immediate everywhere.
- Sign-in rate limits are in-process (per replica); put gateway/ingress limits in front of the public endpoints too.
- The tool-gateway's circuit breaker and resource GC reapers (branch/PR cleanup) are still per backend id (env
  credentials), not per tenant. Per-tenant MCP servers are probed by TestConnection but not yet exposed as agent tools
  (catalog discovery is process-wide).
- The SSRF guard resolves the host when the connector is built; DNS rebinding after that point is not covered (use
  egress controls in the network).
