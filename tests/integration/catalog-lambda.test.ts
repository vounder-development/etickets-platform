import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogHandler } from '../../apps/api/src/catalog-lambda.ts';
import { createLocalCatalog, listEvents } from '../../packages/core/src/catalog/application/catalog.ts';
import { demoEvents } from '../../packages/core/src/catalog/application/seed.ts';
import { createProductionCatalog } from '../../packages/bootstrap/src/aws-catalog.ts';

function setup() {
  const memory = createLocalCatalog(demoEvents);
  const service = createProductionCatalog({
    async listPublished(query = {}) { return listEvents(memory, query); },
    async findPublished(id) { return memory.findPublished(id); }
  });
  return catalogHandler(service);
}

test('Lambda catalog accepts and validates same-origin public queries in both integration formats', async () => {
  const handler = setup();
  const result = await handler({
    version: '2.0',
    rawPath: '/v1/events',
    rawQueryString: 'q=Constan%C8%9Ba&type=FESTIVAL&limit=1',
    requestContext: { http: { method: 'GET' } },
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['cache-control'], 'no-store');
  const page = JSON.parse(result.body);
  assert.deepEqual(page.items.map((item: { slug: string }) => item.slug), ['tideline']);
  assert.equal(page.items[0].tenantId, undefined);
  assert.equal(page.items[0].offers[0].capacity, undefined);
  assert.equal(page.items[0].offers[0].availability, 0);
  assert.equal(page.items[0].saleState, 'PAUSED');
  assert.equal((await handler({ httpMethod: 'GET', path: '/v1/events/tideline' })).statusCode, 200);
  assert.equal((await handler({ httpMethod: 'GET', path: '/v1/events/unknown' })).statusCode, 404);
  assert.equal((await handler({ httpMethod: 'GET', path: '/v1/events', queryStringParameters: { limit: '1000' } })).statusCode, 400);
  assert.equal((await handler({ httpMethod: 'GET', path: '/v1/me' })).statusCode, 404);
  assert.equal((await handler({ httpMethod: 'POST', path: '/v1/admin/events', body: '{}' })).statusCode, 404);
});

test('Sheii accepts a base64 Function URL body and excludes sales without production stock', async () => {
  const handler = setup();
  const event = {
    version: '2.0' as const, rawPath: '/v1/discovery/recommendations', rawQueryString: '',
    requestContext: { http: { method: 'POST' } },
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: Buffer.from(JSON.stringify({
      genres: ['Electronic'], party: 'DUO', budget: 'BOGAT', quantity: 2
    })).toString('base64'),
    isBase64Encoded: true
  };
  const result = await handler(event);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), []);
  const invalid = await handler({ ...event, body: 'eA==' });
  assert.equal(invalid.statusCode, 400);
});
