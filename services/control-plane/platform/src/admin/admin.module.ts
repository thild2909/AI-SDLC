/**
 * AdminModule: wires the admin domain (directory, identity, SSO, integrations) and plugs the identity extension
 * into the platform Authenticator (sessions, API tokens, directory roles). Admin settings come from env (zod) through
 * ADMIN_CONFIG; INTEGRATION_GATEWAY / OIDC_FETCH can be overridden in tests.
 */
import { Global, Inject, Injectable, Module, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { z } from 'zod';
import { Authenticator } from '../auth/authenticator.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { PgEventSink } from '../events/sink.js';
import { bindAdminFacade } from '../trpc/admin.router.js';
import { LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import { AdminFacade } from './admin.facade.js';
import { ADMIN_CONTROLLERS } from './admin.controller.js';
import { loadKeyring } from './crypto.js';
import { DirectoryService } from './directory.service.js';
import { IdentityService, RoleCache } from './identity.js';
import { IntegrationsService } from './integrations.service.js';
import { OidcClient } from './oidc.js';
import { DEFAULT_SCRYPT } from './password.js';
import { PasswordService } from './password.service.js';
import { SecretVault } from './secrets.js';
import { SsoService } from './sso.service.js';
import { GrpcIntegrationGatewayClient, type IntegrationGatewayClient } from './toolgateway.client.js';

export const ADMIN_CONFIG = Symbol('ADMIN_CONFIG');
export const INTEGRATION_GATEWAY = Symbol('INTEGRATION_GATEWAY');
export const OIDC_FETCH = Symbol('OIDC_FETCH');

export const AdminEnvSchema = z.object({
  /** base64 32-byte key-encryption key for admin secrets (required in staging/prod). */
  MSN_ADMIN_KEK: z.string().optional(),
  MSN_ADMIN_KEK_ID: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).optional(),
  /** decrypt-only previous KEKs for rotation: `kid:base64,…` */
  MSN_ADMIN_KEK_PREVIOUS: z.string().optional(),
  MSN_ADMIN_ROLE_CACHE_MS: z.coerce.number().int().min(0).max(300_000).default(15_000),
  MSN_ADMIN_INVITE_TTL_SEC: z.coerce.number().int().min(300).max(30 * 86_400).default(7 * 86_400),
  MSN_ADMIN_PASSWORD_RESET_TTL_SEC: z.coerce.number().int().min(300).max(7 * 86_400).default(86_400),
  /** scrypt cost (log2 N) for password hashes; 17 = OWASP default. Lower only for tests (min 10). */
  MSN_ADMIN_SCRYPT_LOGN: z.coerce.number().int().min(10).max(20).default(17),
  /** password sign-in attempts per minute and replica: per (tenant, e-mail) and per tenant */
  MSN_ADMIN_LOGIN_RATE_ACCOUNT: z.coerce.number().int().min(1).max(1000).default(10),
  MSN_ADMIN_LOGIN_RATE_TENANT: z.coerce.number().int().min(1).max(100_000).default(300),
  MSN_TOOL_GATEWAY_ADDR: z.string().default('localhost:50081'),
  MSN_TOOL_GATEWAY_DEADLINE_MS: z.coerce.number().int().positive().default(20_000),
});
export type AdminConfig = z.infer<typeof AdminEnvSchema>;
export const loadAdminConfig = (env: Record<string, string | undefined> = process.env): AdminConfig =>
  AdminEnvSchema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== '')));

@Injectable()
export class AdminBootstrap implements OnModuleInit, OnApplicationShutdown {
  constructor(@Inject(Authenticator) private readonly auth: Authenticator, @Inject(IdentityService) private readonly identity: IdentityService,
    @Inject(AdminFacade) private readonly facade: AdminFacade, @Inject(INTEGRATION_GATEWAY) private readonly gw: IntegrationGatewayClient) {}
  onModuleInit() { this.auth.use(this.identity); bindAdminFacade(this.facade); }
  onApplicationShutdown() { this.gw.close?.(); }
}

@Global()
@Module({
  controllers: ADMIN_CONTROLLERS,
  providers: [
    { provide: ADMIN_CONFIG, useFactory: () => loadAdminConfig() },
    { provide: OIDC_FETCH, useValue: fetch },
    { provide: INTEGRATION_GATEWAY, inject: [PLATFORM_CONFIG, ADMIN_CONFIG], useFactory: (c: PlatformConfig, a: AdminConfig) => new GrpcIntegrationGatewayClient(c.MSN_PROTO_DIR, a.MSN_TOOL_GATEWAY_ADDR, a.MSN_TOOL_GATEWAY_DEADLINE_MS, undefined, c.MSN_TOOL_GATEWAY_GRPC_TOKEN) },
    { provide: RoleCache, inject: [ADMIN_CONFIG], useFactory: (a: AdminConfig) => new RoleCache(a.MSN_ADMIN_ROLE_CACHE_MS) },
    { provide: SecretVault, inject: [PLATFORM_CONFIG, ADMIN_CONFIG], useFactory: (c: PlatformConfig, a: AdminConfig) => new SecretVault(loadKeyring({ MSN_ENV: c.MSN_ENV, MSN_ADMIN_KEK: a.MSN_ADMIN_KEK, MSN_ADMIN_KEK_ID: a.MSN_ADMIN_KEK_ID, MSN_ADMIN_KEK_PREVIOUS: a.MSN_ADMIN_KEK_PREVIOUS })) },
    { provide: OidcClient, inject: [OIDC_FETCH], useFactory: (f: typeof fetch) => new OidcClient(f) },
    { provide: IdentityService, inject: [Db, PgEventSink, RoleCache, LOGGER], useFactory: (db: Db, events: PgEventSink, cache: RoleCache, log: pino.Logger) => new IdentityService({ db, events, cache, warn: (m) => log.warn(m) }) },
    { provide: DirectoryService, inject: [Db, PgEventSink, RoleCache, ADMIN_CONFIG], useFactory: (db: Db, events: PgEventSink, cache: RoleCache, a: AdminConfig) => new DirectoryService({ db, events, inviteTtlSec: a.MSN_ADMIN_INVITE_TTL_SEC, onChange: (t) => cache.invalidateTenant(t) }) },
    {
      provide: SsoService, inject: [Db, PgEventSink, SecretVault, OidcClient, DirectoryService, IdentityService, PLATFORM_CONFIG],
      useFactory: (db: Db, events: PgEventSink, vault: SecretVault, oidc: OidcClient, directory: DirectoryService, identity: IdentityService, c: PlatformConfig) => new SsoService({ db, events, vault, oidc, directory, identity, env: c.MSN_ENV }),
    },
    {
      provide: IntegrationsService, inject: [Db, PgEventSink, SecretVault, INTEGRATION_GATEWAY, LOGGER],
      useFactory: (db: Db, events: PgEventSink, vault: SecretVault, gateway: IntegrationGatewayClient, log: pino.Logger) => new IntegrationsService({ db, events, vault, gateway, warn: (m, d) => log.warn(d ?? {}, m) }),
    },
    {
      provide: PasswordService, inject: [Db, PgEventSink, IdentityService, SsoService, ADMIN_CONFIG],
      useFactory: (db: Db, events: PgEventSink, identity: IdentityService, sso: SsoService, a: AdminConfig) =>
        new PasswordService({ db, events, identity, sso, resetTtlSec: a.MSN_ADMIN_PASSWORD_RESET_TTL_SEC, scrypt: { ...DEFAULT_SCRYPT, logN: a.MSN_ADMIN_SCRYPT_LOGN },
          limits: { perAccount: a.MSN_ADMIN_LOGIN_RATE_ACCOUNT, perTenant: a.MSN_ADMIN_LOGIN_RATE_TENANT } }),
    },
    {
      provide: AdminFacade, inject: [Db, DirectoryService, IdentityService, SsoService, IntegrationsService, PasswordService],
      useFactory: (db: Db, directory: DirectoryService, identity: IdentityService, sso: SsoService, integrations: IntegrationsService, passwords: PasswordService) => new AdminFacade({ db, directory, identity, sso, integrations, passwords }),
    },
    AdminBootstrap,
  ],
  exports: [AdminFacade, DirectoryService, IdentityService, SsoService, IntegrationsService, PasswordService, SecretVault, RoleCache],
})
export class AdminModule {}
