/** ReviewRequest.preview_url: the preview / staging URL of a change reaches the Code Review Agent (DAST `dast` check). */
import { describe, expect, it } from 'vitest';
import { pickPreviewUrl, safeHttpUrl } from '../src/reviews/preview.js';

describe('preview URL of a change', () => {
  it('prefers staging, then development / custom; never production; per-work-item template first', () => {
    const envs = [
      { kind: 'production', position: 0, targetConfig: { url: 'https://shop.example.com' } },
      { kind: 'development', position: 1, targetConfig: { baseUrl: 'http://dev.internal:8080' } },
      { kind: 'staging', position: 2, targetConfig: { previewUrlTemplate: 'https://pr-{work_item_id}.preview.example.com', url: 'https://staging.example.com' } },
    ];
    expect(pickPreviewUrl(envs, 'wi_42')).toBe('https://pr-wi_42.preview.example.com/');
    expect(pickPreviewUrl(envs, null)).toBe('https://staging.example.com/');
    expect(pickPreviewUrl(envs.filter((e) => e.kind !== 'staging'), null)).toBe('http://dev.internal:8080/');
    expect(pickPreviewUrl(envs.filter((e) => e.kind === 'production'), 'wi_1')).toBeNull();
  });
  it('only http(s) URLs are probed', () => {
    expect(safeHttpUrl('file:///etc/passwd')).toBeNull();
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpUrl('not a url')).toBeNull();
    expect(pickPreviewUrl([{ kind: 'staging', position: 0, targetConfig: { url: 'ftp://x' } }], null)).toBeNull();
  });
});
