import { describe, expect, it } from 'vitest';
import { LOCAL_AI_URL, readEnv } from '../lib/env';

describe('console env defaults', () => {
  it('points /memory and /agents at the local AI service HTTP API on the dev stack', () => {
    expect(readEnv({}).MSN_AI_URL).toBe(LOCAL_AI_URL);
    expect(readEnv({ MSN_ENV: 'dev' }).MSN_AI_URL).toBe(LOCAL_AI_URL);
  });
  it('keeps an explicit MSN_AI_URL and never defaults in staging / prod', () => {
    expect(readEnv({ MSN_AI_URL: 'http://ai.internal:8090/' }).MSN_AI_URL).toBe('http://ai.internal:8090');
    expect(readEnv({ MSN_ENV: 'staging' }).MSN_AI_URL).toBeUndefined();
    expect(readEnv({ MSN_ENV: 'prod' }).MSN_AI_URL).toBeUndefined();
  });
});
