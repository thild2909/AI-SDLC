/**
 * GET /api/plugins — the plugin catalog for the signed-in user (Plugins page, composer + menu):
 *   skills     ← AI service skill registry (`/v1/skills`, caller's token; member+ can read)
 *   connectors ← platform `admin.integrations.directory` (name / kind / on-off / health only)
 * Each source fails on its own; the answer then carries `errors.<source>` and an empty list for it.
 * Built-in tool groups are static (lib/chat PLUGINS) and are added by the client.
 */
import { NextResponse } from 'next/server';
import { hasRole } from '@/lib/auth';
import { describeError } from '@/lib/errors';
import type { PluginCatalog, SkillLite } from '@/lib/plugins';
import { AiHttpError, AiNotConnectedError, marketplaceApi, skillsApi } from '@/lib/server/ai';
import { getVerifiedSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const session = await getVerifiedSession();
  if (!session) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const [skills, connectors, usage] = await Promise.allSettled([skillsApi.catalog(), api().then((c) => c.admin.integrations.directory.query()), marketplaceApi.usage(30)]);
  const used = new Map((usage.status === 'fulfilled' ? usage.value.items : []).map((u) => [u.skillId, u]));
  const body: PluginCatalog = {
    skills: skills.status === 'fulfilled' ? skills.value.items.map((s): SkillLite => ({
      skillId: s.skillId, title: s.effective?.title ?? s.versions.at(-1)?.title ?? s.skillId, summary: s.effective?.summary ?? s.versions.at(-1)?.summary ?? '',
      status: s.effective?.status ?? null, source: s.effective?.source ?? s.versions.at(-1)?.source ?? null, version: s.effective?.version ?? null,
      roles: s.roles, hasDraft: s.versions.some((v) => v.status === 'draft'), keywords: s.effective?.keywords ?? [],
      uses: used.get(s.skillId)?.uses ?? 0, agentUses: used.get(s.skillId)?.agentUses ?? 0, assistantUses: used.get(s.skillId)?.assistantUses ?? 0,
      lastUsedAt: used.get(s.skillId)?.lastUsedAt ?? null,
    })) : [],
    connectors: connectors.status === 'fulfilled' ? connectors.value.items : [],
    canManageConnectors: connectors.status === 'fulfilled' ? connectors.value.canManage : false,
    canAuthorSkills: hasRole(session, 'lead', 'admin'),
    canActivateSkills: hasRole(session, 'admin', 'approver'),
    errors: {
      ...(skills.status === 'rejected' ? { skills: sourceError(skills.reason) } : {}),
      ...(connectors.status === 'rejected' ? { connectors: describeError(connectors.reason).message } : {}),
    },
  };
  return NextResponse.json(body);
}

function sourceError(e: unknown): string {
  if (e instanceof AiNotConnectedError) return `AI service ${e.connection.state.replace('_', ' ')}: ${e.connection.reason}`;
  if (e instanceof AiHttpError) return e.detail || `AI service answered HTTP ${e.status}`;
  return 'AI service request failed';
}
