import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const [site, origin] = process.argv.slice(2).map((value) => new URL(value));

async function verify(url, status, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  assert.equal(response.status, status, `${url.pathname} returned HTTP ${response.status}`);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/);
  return response.json();
}

const staticPage = await fetch(new URL('/?list-type=2', site), { signal: AbortSignal.timeout(15_000) });
assert.equal(staticPage.status, 200);
assert.match(staticPage.headers.get('content-type') ?? '', /^text\/html\b/);
await staticPage.body?.cancel();

const list = await verify(new URL('/v1/events?limit=1', site), 200);
assert(Array.isArray(list.items) && list.items.length <= 1, 'Invalid catalog page');
await verify(new URL('/v1/events?limit=0', site), 400);
const missing = await verify(new URL('/v1/events/__eps-missing-event__', site), 404);
assert.equal(missing.code, 'NOT_FOUND');
if (list.items.length) {
  const { eventId } = list.items[0];
  const event = await verify(new URL(`/v1/events/${encodeURIComponent(eventId)}`, site), 200);
  assert.equal(event.eventId, eventId);
}

const body = JSON.stringify({ genres: ['el'], party: 'SOLO', quantity: 1, budget: 'SARAC' });
const recommendations = await verify(new URL('/v1/discovery/recommendations', site), 200, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Amz-Content-Sha256': createHash('sha256').update(body).digest('hex'),
  },
  body,
});
assert(Array.isArray(recommendations), 'Invalid recommendation response');

const direct = await fetch(new URL('/v1/events', origin), { redirect: 'error', signal: AbortSignal.timeout(15_000) });
assert.equal(direct.status, 403, 'Direct Lambda Function URL allowed unsigned traffic');
await direct.body?.cancel();
