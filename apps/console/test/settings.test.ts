import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assistantBackend } from '../lib/server/assistant-backend';
import { AssistantSettingsSchema, defaultAssistantSettings, effectiveMode, effortFor } from '../lib/settings-assistant';
import { PROVIDERS, ProviderListSchema, checkApiBase, maskKey, providerSpec } from '../lib/settings-providers';
import { decodeTrpc } from '../lib/settings-trpc';

describe('provider catalog', () => {
  it('covers the agreed 11 kinds with unique ids', () => {
    expect(PROVIDERS.map((p) => p.kind).sort()).toEqual(['anthropic', 'azure', 'bedrock', 'deepseek', 'gemini', 'groq', 'mistral', 'ollama', 'openai', 'openrouter', 'xai']);
  });
  it('bedrock needs a region and AWS keys; ollama needs no secret; azure needs a base', () => {
    expect(providerSpec('bedrock')).toMatchObject({ regionRequired: true, secret: 'aws' });
    expect(providerSpec('ollama')?.secret).toBe('none');
    expect(providerSpec('azure')?.baseRequired).toBe(true);
  });
});

describe('checkApiBase (SSRF guard for "Test key")', () => {
  it('uses the provider default when empty', () => {
    expect(checkApiBase('openai', '')).toEqual({ ok: true, url: 'https://api.openai.com/v1' });
  });
  it('requires a base for azure', () => {
    expect(checkApiBase('azure', '').ok).toBe(false);
    expect(checkApiBase('azure', 'https://myres.openai.azure.com/')).toEqual({ ok: true, url: 'https://myres.openai.azure.com' });
  });
  it('refuses http, local and private targets for cloud providers', () => {
    for (const u of ['http://api.openai.com', 'https://localhost:8080', 'https://127.0.0.1', 'https://10.0.0.5', 'https://192.168.1.2', 'https://169.254.169.254', 'https://db.internal']) {
      expect(checkApiBase('openai', u).ok, u).toBe(false);
    }
  });
  it('refuses credentials, query strings and junk', () => {
    expect(checkApiBase('deepseek', 'https://user:pw@api.deepseek.com').ok).toBe(false);
    expect(checkApiBase('deepseek', 'https://api.deepseek.com?x=1').ok).toBe(false);
    expect(checkApiBase('deepseek', 'not a url').ok).toBe(false);
  });
  it('allows local http for Ollama', () => {
    expect(checkApiBase('ollama', 'http://localhost:11434')).toEqual({ ok: true, url: 'http://localhost:11434' });
  });
});

describe('maskKey', () => {
  it('never reveals the middle of a key', () => {
    const m = maskKey('sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ-tail');
    expect(m.startsWith('sk-ant')).toBe(true);
    expect(m.endsWith('tail')).toBe(true);
    expect(m).not.toContain('ABCDEFGHIJ');
    expect(maskKey('short')).toBe('••••');
  });
});

describe('decodeTrpc', () => {
  it('returns data on success', () => {
    expect(decodeTrpc(200, { result: { data: { json: [1] } } })).toEqual({ ok: true, data: [1] });
  });
  it('flags a missing procedure as unavailable (backend not deployed yet)', () => {
    const r = decodeTrpc(404, { error: { json: { message: 'No procedure found on path "contextModels.providers.list"', data: { code: 'NOT_FOUND', httpStatus: 404 } } } });
    expect(r).toMatchObject({ ok: false, unavailable: true, code: 'NOT_FOUND' });
  });
  it('keeps real errors as errors', () => {
    expect(decodeTrpc(403, { error: { json: { message: 'admin only', data: { code: 'FORBIDDEN' } } } })).toMatchObject({ ok: false, unavailable: false, code: 'FORBIDDEN' });
  });
});

describe('ProviderListSchema', () => {
  const v = { providerId: 'anthropic', kind: 'anthropic', enabled: true, hasCredential: true };
  it('accepts an array or { items } and never needs secret fields', () => {
    expect(ProviderListSchema.parse([v])).toHaveLength(1);
    expect(ProviderListSchema.parse({ items: [v] })[0]?.hasCredential).toBe(true);
  });
});

describe('assistant settings', () => {
  it('defaults are valid and honour MSN_ASSISTANT_MODEL', () => {
    expect(AssistantSettingsSchema.parse(defaultAssistantSettings({}))).toMatchObject({ model: 'claude-opus-5-5', effort: 'medium' });
    expect(defaultAssistantSettings({ MSN_ASSISTANT_MODEL: 'claude-sonnet-5-5' }).model).toBe('claude-sonnet-5-5');
  });
  it('rejects autonomous default when autonomous is disabled, and bad model ids', () => {
    expect(AssistantSettingsSchema.safeParse({ ...defaultAssistantSettings(), allowAutonomous: false, defaultMode: 'autonomous' }).success).toBe(false);
    expect(AssistantSettingsSchema.safeParse({ ...defaultAssistantSettings(), model: 'Claude Opus!' }).success).toBe(false);
    expect(AssistantSettingsSchema.safeParse({ ...defaultAssistantSettings(), maxIterations: 99 }).success).toBe(false);
  });
  it('effectiveMode downgrades autonomous when disabled', () => {
    expect(effectiveMode('autonomous', { allowAutonomous: false })).toBe('supervised');
    expect(effectiveMode('autonomous', { allowAutonomous: true })).toBe('autonomous');
    expect(effectiveMode('supervised', { allowAutonomous: true })).toBe('supervised');
  });
});

describe('assistant providers (DeepSeek via the Anthropic-compatible API)', () => {
  const ds = { ...defaultAssistantSettings(), provider: 'deepseek' as const, model: 'deepseek-flash' };
  it('validates the model against the provider; old files without provider default to anthropic', () => {
    expect(defaultAssistantSettings({}).provider).toBe('anthropic');
    expect(defaultAssistantSettings({ MSN_ASSISTANT_PROVIDER: 'deepseek' })).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash' });
    expect(AssistantSettingsSchema.safeParse(ds).success).toBe(true);
    expect(AssistantSettingsSchema.safeParse({ ...ds, model: 'claude-opus-5-5' }).success).toBe(false);
    expect(AssistantSettingsSchema.safeParse({ ...defaultAssistantSettings(), model: 'deepseek-flash' }).success).toBe(false);
  });
  it('maps effort to what DeepSeek accepts (low / high / max)', () => {
    expect(['low', 'medium', 'high', 'xhigh', 'max'].map((e) => effortFor('deepseek', e as never))).toEqual(['low', 'high', 'high', 'max', 'max']);
    expect(effortFor('anthropic', 'medium')).toBe('medium');
  });
  it('refuses DeepSeek without DEEPSEEK_API_KEY', () => {
    expect(assistantBackend(ds, { ANTHROPIC_API_KEY: 'sk-ant-x' })).toMatchObject({ ok: false, code: 'NOT_CONFIGURED' });
  });
  it('routes Claude Code to DeepSeek with every model slot pinned and no Anthropic credential leaking', () => {
    const b = assistantBackend({ ...ds, model: 'deepseek-v4-pro', effort: 'medium', refusalFallback: true },
      { PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant-secret', ANTHROPIC_BASE_URL: 'https://gw', CLAUDE_CODE_USE_BEDROCK: '1', DEEPSEEK_API_KEY: ' sk-ds ' });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(b).toMatchObject({ model: 'deepseek-v4-pro', effort: 'high', refusalFallback: false, endpoint: 'https://api.deepseek.com/anthropic' });
    expect(b.env).toMatchObject({
      PATH: '/bin', ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'sk-ds', ANTHROPIC_MODEL: 'deepseek-v4-pro',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro', ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-flash',
      CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-flash', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    expect(b.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(b.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    const custom = assistantBackend(ds, { DEEPSEEK_API_KEY: 'k', DEEPSEEK_ANTHROPIC_BASE_URL: 'https://proxy.example/anthropic/' });
    expect(custom.ok && custom.endpoint).toBe('https://proxy.example/anthropic');
  });
  it('uses the key stored under AI providers through the model gateway when no env key is set', () => {
    const env = { MSN_MODEL_GATEWAY_URL: 'http://localhost:4000/', MSN_MODEL_GATEWAY_TOKEN: 'dev-token-console', ANTHROPIC_API_KEY: 'sk-ant-x' };
    const b = assistantBackend(ds, env, 'acme');
    expect(b).toMatchObject({ ok: true, via: 'gateway', endpoint: 'http://localhost:4000', headers: { 'x-msn-tenant-id': 'acme' } });
    if (!b.ok) return;
    expect(b.env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://localhost:4000', ANTHROPIC_AUTH_TOKEN: 'dev-token-console', ANTHROPIC_CUSTOM_HEADERS: 'x-msn-tenant-id: acme', ANTHROPIC_MODEL: 'deepseek-flash' });
    expect(b.env.ANTHROPIC_API_KEY).toBeUndefined();
    // no tenant → cannot select the stored key
    expect(assistantBackend(ds, env, null)).toMatchObject({ ok: false, code: 'NOT_CONFIGURED' });
    // an env key still wins (direct to DeepSeek)
    expect(assistantBackend(ds, { ...env, DEEPSEEK_API_KEY: 'sk-ds' }, 'acme')).toMatchObject({ ok: true, via: 'env', endpoint: 'https://api.deepseek.com/anthropic' });
  });
  it('keeps the Claude path unchanged', () => {
    const b = assistantBackend(defaultAssistantSettings(), { ANTHROPIC_API_KEY: 'sk-ant-x' });
    expect(b.ok && b.env.ANTHROPIC_API_KEY).toBe('sk-ant-x');
    expect(b.ok && b.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });
  it('refuses Claude up front when the server has no Anthropic credential (instead of a bare authentication_failed)', () => {
    const b = assistantBackend(defaultAssistantSettings(), { MSN_MODEL_GATEWAY_URL: 'http://gw:4000', MSN_MODEL_GATEWAY_TOKEN: 't' }, 'acme');
    expect(b).toMatchObject({ ok: false, code: 'NOT_CONFIGURED' });
    expect(!b.ok && b.message).toMatch(/Select DeepSeek/);
    expect(assistantBackend(defaultAssistantSettings(), { CLAUDE_CODE_USE_BEDROCK: '1' }).ok).toBe(true);
  });
  it('defaults the assistant to DeepSeek when MSN_ASSISTANT_PROVIDER=deepseek', () => {
    expect(defaultAssistantSettings({ MSN_ASSISTANT_PROVIDER: 'deepseek' })).toMatchObject({ provider: 'deepseek' });
  });
});

describe('console settings store', () => {
  let dir = '';
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'msn-settings-')); process.env.MSN_CONSOLE_SETTINGS_FILE = join(dir, 's.json'); });
  afterAll(() => { delete process.env.MSN_CONSOLE_SETTINGS_FILE; rmSync(dir, { recursive: true, force: true }); });

  it('reads defaults, writes with optimistic concurrency and refuses stale versions', async () => {
    const { readSettings, writeAssistantSettings, SettingsConflict } = await import('../lib/server/console-settings');
    const cur = await readSettings();
    expect(cur.version).toBe(0);
    const next = await writeAssistantSettings({ ...cur.assistant, effort: 'high' }, 0, 'ann');
    expect(next).toMatchObject({ version: 1, updatedBy: 'ann', assistant: { effort: 'high' } });
    expect(JSON.parse(readFileSync(process.env.MSN_CONSOLE_SETTINGS_FILE!, 'utf8')).version).toBe(1);
    await expect(writeAssistantSettings({ ...cur.assistant, effort: 'low' }, 0, 'bob')).rejects.toBeInstanceOf(SettingsConflict);
    expect((await readSettings()).assistant.effort).toBe('high');
  });
});
