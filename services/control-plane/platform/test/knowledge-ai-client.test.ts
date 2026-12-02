/** Platform ↔ AI service ingest contract (POST /v1/knowledge/sources, msn_ai.knowledge.kb.http). */
import { describe, expect, it } from 'vitest';
import { HttpKnowledgeAi } from '../src/knowledge/ai.client.js';

const req = {
  sourceId: 'ks_1', title: 'Doc', kb: 'project', sdlcDomain: 'requirement', contentType: 'text/plain', contentBase64: 'aGk=',
  blobSha256: 'a'.repeat(64), accessRoles: [],
};
const fakeFetch = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('HttpKnowledgeAi.ingest', () => {
  it('reads the flat contract fields', async () => {
    const ai = new HttpKnowledgeAi('http://ai', 'tok', 1000, fakeFetch(201, { sourceId: 'ks_1', status: 'indexed', extractor: 'text', chunkCount: 3, error: null }));
    expect(await ai.ingest('t1', req)).toEqual({ sourceId: 'ks_1', status: 'indexed', extractor: 'text', chunkCount: 3, error: null });
  });
  it('falls back to the nested source record', async () => {
    const ai = new HttpKnowledgeAi('http://ai', 'tok', 1000, fakeFetch(201, { source: { sourceId: 'ks_2', status: 'failed', extractor: 'pdf-basic', chunkCount: 0, error: 'no text' } }));
    expect(await ai.ingest('t1', req)).toMatchObject({ sourceId: 'ks_2', status: 'failed', error: 'no text' });
  });
  it('never reports success when the status is missing', async () => {
    const ai = new HttpKnowledgeAi('http://ai', 'tok', 1000, fakeFetch(201, { unchanged: false }));
    const r = await ai.ingest('t1', req);
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/no status/);
  });
});
