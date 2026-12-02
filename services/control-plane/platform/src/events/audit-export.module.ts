/**
 * Nest wiring of the audit exporter (src/events/audit-export.ts):
 *   GET  /v1/audit/exports            ledger + pending entries + last verification (admin, auditor)
 *   POST /v1/audit/exports:run        export the caller tenant's sealed segments now (admin)
 *   POST /v1/audit/exports:verify     re-download and verify every exported segment (admin, auditor); body {deep?: boolean}
 * The scheduled loop (MSN_AUDIT_EXPORT_INTERVAL_MS, off in test) exports every tenant's sealed segments.
 */
import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post, Query, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { resolve } from 'node:path';
import type pino from 'pino';
import { z } from 'zod';
import { rolesFor } from '../admin/permissions.js';
import type { Caller } from '../api/facade.js';
import { hasRole } from '../auth/authenticator.js';
import { PlatformError } from '../common/errors.js';
import { CallerCtx, noRoute, parse, Roles, splitAction } from '../api/http.js';
import type { Clock } from '../common/util.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { CLOCK, LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import { AuditExporter, AuditExportLoop, FilesystemAuditObjectStore, S3AuditObjectStore, type AuditObjectStore } from './audit-export.js';

const ListQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }).strict();
const VerifyInput = z.object({ deep: z.boolean().optional() }).strict();

export function auditObjectStore(c: PlatformConfig): AuditObjectStore {
  return c.MSN_BLOB_DRIVER === 'fs'
    ? new FilesystemAuditObjectStore(resolve(c.MSN_AUDIT_EXPORT_FS_ROOT))
    : new S3AuditObjectStore({ endpoint: c.MSN_S3_ENDPOINT, bucket: c.MSN_AUDIT_EXPORT_BUCKET || c.MSN_S3_BUCKET, region: c.MSN_S3_REGION, accessKey: c.MSN_S3_ACCESS_KEY, secretKey: c.MSN_S3_SECRET_KEY, objectLock: c.MSN_AUDIT_OBJECT_LOCK });
}

@Controller('v1/audit')
export class AuditExportController {
  constructor(@Inject(AuditExporter) private readonly x: AuditExporter) {}
  @Get('exports') @Roles(...rolesFor('audit.exports.verify')) list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.x.summary(c.tenantId, parse(ListQuery, q).limit); }
  @Post(':action') @HttpCode(200) @Roles(...rolesFor('audit.exports.verify')) action(@CallerCtx() c: Caller, @Param('action') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (id !== 'exports') return noRoute('POST', `/v1/audit/${raw}`);
    if (action === 'verify') return this.x.verify(c.tenantId, parse(VerifyInput, b ?? {}));
    if (action === 'run') {
      // export now is admin-only (auditors verify, they do not write)
      if (!hasRole(c, rolesFor('audit.exports.run'))) throw new PlatformError('PERMISSION_DENIED', 'exporting audit segments requires the admin role');
      return this.x.exportTenant(c.tenantId).then((exports) => ({ exported: exports.length, exports }));
    }
    return noRoute('POST', `/v1/audit/${raw}`);
  }
}

@Injectable()
export class AuditExportHost implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly loop: AuditExportLoop;
  constructor(@Inject(AuditExporter) x: AuditExporter, @Inject(PLATFORM_CONFIG) cfg: PlatformConfig, @Inject(LOGGER) log: pino.Logger) {
    this.loop = new AuditExportLoop(x, cfg.MSN_ENV === 'test' ? 0 : cfg.MSN_AUDIT_EXPORT_INTERVAL_MS, log);
  }
  onApplicationBootstrap() { this.loop.start(); }
  async onApplicationShutdown() { await this.loop.stop(); }
}

@Module({
  controllers: [AuditExportController],
  providers: [
    {
      provide: AuditExporter, inject: [Db, PLATFORM_CONFIG, CLOCK, LOGGER],
      useFactory: (db: Db, c: PlatformConfig, clock: Clock, log: pino.Logger) => new AuditExporter(db, auditObjectStore(c), {
        sealAfterSec: c.MSN_AUDIT_EXPORT_SEAL_SEC, maxEntries: Math.max(1, c.MSN_AUDIT_EXPORT_MAX_ENTRIES), retentionDays: c.MSN_AUDIT_RETENTION_DAYS,
      }, clock, log),
    },
    AuditExportHost,
  ],
  exports: [AuditExporter],
})
export class AuditExportModule {}
