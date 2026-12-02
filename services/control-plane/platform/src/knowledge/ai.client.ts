/**
 * Client of the AI service document ingestion (FastAPI, `POST /v1/knowledge/sources`, same auth as `/v1/skills`: the
 * platform calls with `MSN_SERVICE_TOKEN` + `x-msn-tenant`). Extraction, chunking and embedding happen in the AI service;
 * the platform keeps the original bytes (content-addressed blob store) and the source row. Every failure is surfaced
 * as an error — the caller marks the source `failed`, never silently `indexed`.
 */
export interface IngestRequest {
  sourceId: string; title: string; kb: string; sdlcDomain: string; projectId?: string; itemId?: string; contentType: string; contentBase64: string;
  blobSha256: string; accessRoles: string[];
}
export interface IngestResult { sourceId: string | null; status: string; extractor: string | null; chunkCount: number; error: string | null }

export interface KnowledgeAi {
  /** null = not configured (no URL). */
  readonly url: string | null;
  ingest(tenantId: string, req: IngestRequest): Promise<IngestResult>;
}

export class KnowledgeAiError extends Error {
  constructor(message: string, readonly status: number | null) { super(message); this.name = 'KnowledgeAiError'; }
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

export class HttpKnowledgeAi implements KnowledgeAi {
  constructor(readonly url: string | null, private readonly token: string | undefined, private readonly timeoutMs: number, private readonly fetchImpl: typeof fetch = fetch) {}

  async ingest(tenantId: string, req: IngestRequest): Promise<IngestResult> {
    if (!this.url) throw new KnowledgeAiError('AI service not configured (MSN_KNOWLEDGE_AI_URL is empty)', null);
    if (!this.token) throw new KnowledgeAiError('AI service token not configured (MSN_KNOWLEDGE_AI_TOKEN / MSN_SERVICE_TOKEN)', null);
    let r: Response;
    try {
      r = await this.fetchImpl(`${this.url.replace(/\/+$/, '')}/v1/knowledge/sources`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}`, 'x-msn-tenant': tenantId },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new KnowledgeAiError(`AI service unreachable: ${e instanceof Error ? e.message : String(e)}`, null);
    }
    const body = (await r.json().catch(() => null)) as Record<string, unknown> | null;
    if (!r.ok) {
      const d = body?.detail;
      throw new KnowledgeAiError(`AI service ingest answered HTTP ${r.status}${typeof d === 'string' ? `: ${d}` : Array.isArray(d) ? ': invalid request' : ''}`, r.status);
    }
    if (!body || typeof body !== 'object') throw new KnowledgeAiError('AI service ingest returned no JSON body', r.status);
    // flat fields first; the full record under `source` as fallback. Never assume success when the status is missing.
    const src = (body.source && typeof body.source === 'object' ? body.source : {}) as Record<string, unknown>;
    const pick = (k: string) => body[k] ?? src[k];
    return {
      sourceId: str(pick('sourceId')), status: str(pick('status')) ?? 'failed', extractor: str(pick('extractor')),
      chunkCount: Number(pick('chunkCount') ?? 0) || 0,
      error: str(pick('error')) ?? (str(pick('status')) ? null : 'AI service ingest returned no status'),
    };
  }
}

/** Test double: records calls, answers with `result` or throws `fail`. */
export class FakeKnowledgeAi implements KnowledgeAi {
  readonly calls: Array<{ tenantId: string; req: IngestRequest }> = [];
  result: Partial<IngestResult> = {};
  fail: Error | null = null;
  constructor(readonly url: string | null = 'http://fake-ai') {}
  async ingest(tenantId: string, req: IngestRequest): Promise<IngestResult> {
    this.calls.push({ tenantId, req });
    if (this.fail) throw this.fail;
    return { sourceId: req.sourceId, status: 'indexed', extractor: 'fake', chunkCount: 1, error: null, ...this.result };
  }
}
