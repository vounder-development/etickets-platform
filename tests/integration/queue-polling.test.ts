import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, readRetryAfter, request } from '../../apps/web/src/api.ts';
import { queuePollDelay, queueRetryDelay } from '../../apps/web/src/queue-polling.mjs';

test('waiting-room polls spread out while respecting the server interval', () => {
  assert.equal(queuePollDelay(25_000, 0), 25_000);
  assert.equal(queuePollDelay(25_000, 0.9), 29_500);
  assert.equal(queuePollDelay(5000, 0.5), 5500);
  assert.equal(queuePollDelay(undefined, 0), 5000);
});

test('waiting-room retries back off and honor both forms of Retry-After', () => {
  const now = Date.parse('Tue, 01 Dec 2026 10:00:00 GMT');
  assert.equal(readRetryAfter('60', now), 60_000);
  assert.equal(readRetryAfter('Tue, 01 Dec 2026 10:00:10 GMT', now), 10_000);
  assert.equal(readRetryAfter('Tue, 01 Dec 2026 09:59:50 GMT', now), 0);
  assert.equal(readRetryAfter('1.5', now), undefined);
  assert.equal(readRetryAfter(null, now), undefined);
  assert.equal(queueRetryDelay(1, undefined, 0), 3000);
  assert.equal(queueRetryDelay(3, undefined, 0.5), 13_200);
  assert.equal(queueRetryDelay(10, undefined, 0), 60_000);
  assert.equal(queueRetryDelay(1, 300_000, 0.5), 300_300);
});

test('an edge response without JSON preserves Retry-After for the queue', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('Limit reached', { status: 429, headers: { 'Retry-After': '300' } }));
  await assert.rejects(request('/events/event-id/queue'), (error: unknown) =>
    error instanceof ApiError && error.status === 429 && error.retryAfterMs === 300_000);
});
