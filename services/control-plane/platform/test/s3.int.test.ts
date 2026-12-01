/** S3-compatible CAS against the local SeaweedFS (http://localhost:58333) with the SigV4 client and presigned upload. */
import { describe, expect, it } from 'vitest';
import { S3BlobStore, sha256Hex } from '../src/evidence/blob.js';
import { uniqueTenant } from './helpers.js';

const ENDPOINT = process.env.MSN_S3_ENDPOINT ?? 'http://localhost:58333';
const up = await fetch(ENDPOINT, { method: 'GET' }).then(() => true, () => false);

describe.skipIf(!up)('S3 blob store (SeaweedFS)', () => {
  const s3 = new S3BlobStore({ endpoint: ENDPOINT, bucket: 'msn-evidence-test', region: 'us-east-1', accessKey: 'msn', secretKey: 'msn_dev_password' });
  it('put/get by content address; locked blobs cannot be deleted; presigned PUT is bound to the hash', async () => {
    const tenant = uniqueTenant('s3');
    const ref = await s3.put(tenant, new TextEncoder().encode('evidence bytes'), { contentType: 'text/plain', objectLock: true });
    expect(ref.sha256).toBe(sha256Hex('evidence bytes'));
    expect(new TextDecoder().decode(await s3.get(tenant, ref.sha256))).toBe('evidence bytes');
    await expect(s3.delete(tenant, ref.sha256)).rejects.toMatchObject({ reason: 'BLOB_LOCKED' });
    const body = 'uploaded by the harness';
    const p = await s3.presignPut(tenant, sha256Hex(body), 'text/plain', 60);
    const res = await fetch(p.uploadUrl, { method: 'PUT', headers: p.headers, body });
    expect(res.status).toBeLessThan(300);
    expect(new TextDecoder().decode(await s3.get(tenant, sha256Hex(body)))).toBe(body);
  });
});
