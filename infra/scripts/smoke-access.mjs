import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

const origin = new URL(process.argv[2]).origin;
const session = await fetch(origin + '/v1/checkout/session', { signal: AbortSignal.timeout(15_000) });
assert.equal(session.status, 200);
const cookie = session.headers.get('set-cookie')?.split(';')[0];
assert.match(cookie ?? '', /^__Host-eps_prototype=/u);
const { csrfToken } = await session.json();

async function post(path, value) {
  const body = JSON.stringify(value);
  const headers = { 'Content-Type': 'application/json', 'X-Amz-Content-Sha256': createHash('sha256').update(body).digest('hex'),
    'X-CSRF-Token': csrfToken, 'Idempotency-Key': randomUUID(), Origin: origin, Cookie: cookie };
  return fetch(origin + path, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
}

for (const [path, field] of [['order-links', 'orderReference'], ['ticket-links', 'ticketReference']]) {
  const response = await post('/v1/session/' + path, { email: 'eps-smoke@example.invalid', [field]: randomUUID() });
  assert.equal(response.status, 202, path);
  assert.match(response.headers.get('cache-control') ?? '', /no-store/u);
  assert.deepEqual(await response.json(), { accepted: true });
}

const invalid = await post('/v1/session/order-claims', { mode: 'VIEW', token: randomUUID().replaceAll('-', '') });
assert.equal(invalid.status, 404);
assert.equal(invalid.headers.get('set-cookie'), null);
console.log('Verified generic recovery replies and rejected an invalid access link.');
