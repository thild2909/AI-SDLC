import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import type { McpServerConfig } from '../src/connectors/mcp.js';
import { InMemoryIntegrationRegistry, type RegistryEntry } from '../src/integrations/registry.js';
import type { Runtime } from '../src/runtime.js';
import { runtime } from './helpers.js';

const executed: string[] = [];
const seenAuth: (string | undefined)[] = [];
function factory(cfg: McpServerConfig) {
  return (async () => {
    seenAuth.push(cfg.transport.kind === 'http' ? cfg.transport.headers?.authorization : undefined);
    const s = new McpServer({ name: 'kb', version: '1.0.0' });
    s.registerTool('lookup', { description: 'Look up an article', inputSchema: { q: z.string().min(2) }, annotations: { readOnlyHint: true } },
      async ({ q }) => { executed.push(`lookup:${q}`); return { content: [{ type: 'text', text: `article about ${q}` }] }; });
    const [c, srv] = InMemoryTransport.createLinkedPair();
    await s.connect(srv);
    return c;
  })();
}

const mcpEntry = (tenantId: string, over: Partial<RegistryEntry> = {}): RegistryEntry => ({
  integrationId: `int_${tenantId}0000000000000000000000`.slice(0, 30), tenantId, kind: 'mcp_server', name: 'Knowledge base', enabled: true, version: 1,
  config: { serverName: 'kb', url: 'https://kb.example.test/mcp', trust: 'low' }, secret: 'kb-token', ...over,
});

let rt: Runtime | undefined;
afterEach(async () => { await rt?.close(); rt = undefined; executed.length = 0; seenAuth.length = 0; });

describe('tenant MCP servers become per-tenant agent tools', () => {
  it('discovers, lists (progressive toolset), invokes with the decrypted token, isolates tenants, follows enable/disable', async () => {
    const registry = new InMemoryIntegrationRegistry([mcpEntry('acme'), mcpEntry('globex', { enabled: false })]);
    rt = await runtime({}, { integrationRegistry: registry, mcpTransportFactory: factory });
    const gw = rt.gateway;
    const hidden = await gw.catalogFor('acme', 'task-1');
    expect(hidden.hiddenToolsets).toContain('mcpt.kb');
    expect(hidden.tools.some((t) => t.capability === 'mcpt.kb.lookup')).toBe(false);
    expect((await gw.catalogFor('acme', 'task-1', ['mcpt.kb'])).tools.find((t) => t.capability === 'mcpt.kb.lookup')).toMatchObject({ sideEffectClass: 'SE0', toolset: 'mcpt.kb' });

    const env = await gw.invoke('mcpt.kb.lookup', { q: 'deploys' }, { tenantId: 'acme', taskId: 'task-2' });
    expect(env).toMatchObject({ ok: true, backend: `mcp_${mcpEntry('acme').integrationId}`, trust: 'untrusted', autoEnabledToolsets: ['mcpt.kb'] });
    expect(executed).toEqual(['lookup:deploys']);
    expect(seenAuth).toContain('Bearer kb-token');

    // another tenant (its server disabled) cannot see or call it
    expect((await gw.catalogFor('globex', 'task-1', ['mcpt.kb'])).tools.some((t) => t.toolset === 'mcpt.kb')).toBe(false);
    expect((await gw.invoke('mcpt.kb.lookup', { q: 'deploys' }, { tenantId: 'globex', taskId: 't' })).error?.code).toBe('NOT_FOUND');
    // input validated against the server schema before any call
    expect((await gw.invoke('mcpt.kb.lookup', { q: 'x' }, { tenantId: 'acme', taskId: 't' })).error?.code).toBe('BAD_INPUT');
    expect(executed).toHaveLength(1);

    // disabling the integration (new version) removes the tools and the backend
    registry.rows[0] = { ...registry.rows[0]!, enabled: false, version: 2 };
    expect((await gw.invoke('mcpt.kb.lookup', { q: 'deploys' }, { tenantId: 'acme', taskId: 't' })).error?.code).toBe('NOT_FOUND');
    expect(gw.backend(`mcp_${mcpEntry('acme').integrationId}`)).toBeUndefined();
  });

  it('a broken server only hides its own tools', async () => {
    const registry = new InMemoryIntegrationRegistry([mcpEntry('acme', { config: { serverName: 'kb' } })]); // no url
    rt = await runtime({}, { integrationRegistry: registry, mcpTransportFactory: factory });
    const c = await rt.gateway.catalogFor('acme', 'task-1', ['mcpt.kb']);
    expect(c.tools.some((t) => t.toolset === 'mcpt.kb')).toBe(false);
    expect(c.tools.length).toBeGreaterThan(0); // built-in tools still listed
  });
});
