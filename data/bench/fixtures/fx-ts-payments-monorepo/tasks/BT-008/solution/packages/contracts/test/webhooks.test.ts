import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signWebhookPayload, validateWebhookEndpointInput, verifyWebhookSignature } from '../src/index.ts';

test('sign/verify round-trip with tolerance', () => {
  const h = signWebhookPayload('whsec_abc', 1000, '{}');
  assert.equal(verifyWebhookSignature(h, '{}', 'whsec_abc', 300, 1100), true);
  assert.equal(verifyWebhookSignature(h, '{}', 'whsec_abc', 300, 1301), false);
  assert.equal(verifyWebhookSignature(h, '{ }', 'whsec_abc', 300, 1000), false);
  assert.equal(verifyWebhookSignature(h, '{}', 'whsec_abd', 300, 1000), false);
});

test('endpoint input: https only, known events', () => {
  assert.equal(validateWebhookEndpointInput({ url: 'https://a.example/h', events: ['charge.captured'] }).ok, true);
  assert.equal(validateWebhookEndpointInput({ url: 'http://a.example/h', events: ['charge.captured'] }).ok, false);
  assert.equal(validateWebhookEndpointInput({ url: 'https://a.example/h', events: ['nope'] }).ok, false);
  assert.equal(validateWebhookEndpointInput({ url: 'https://a.example/h', events: [] }).ok, false);
});
