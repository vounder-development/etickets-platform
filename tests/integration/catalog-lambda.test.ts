import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { catalogHandler } from '../../apps/api/src/catalog-lambda.ts';
import { createLocalCatalog, eventFacets, listEvents, type EventQuery } from '../../packages/core/src/catalog/application/catalog.ts';
import { isPublishable, type EventDetails } from '../../packages/core/src/catalog/domain/event.ts';
import { demoEvents } from '../../packages/core/src/catalog/application/seed.ts';
import { createProductionCatalog } from '../../packages/bootstrap/src/aws-catalog.ts';

function setup() {
  const memory = createLocalCatalog(demoEvents);
  const service = createProductionCatalog({
    async listPublished(query = {}) { return listEvents(memory, query); },
    async getFacets(type?: EventQuery['type']) { return eventFacets(memory.listPublished(), type); },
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

test('official programme entries publish without inventing an EPS offer', async () => {
  const event: EventDetails = {
    ...demoEvents[0],
    eventId: 'official-2027',
    image: '',
    officialUrl: 'https://nibiru.net/event/galaxia-2027',
    datePrecision: 'DAY',
    saleState: 'CLOSED',
    offers: []
  };
  assert.equal(isPublishable(event), true);
  assert.equal(isPublishable({ ...event, officialUrl: 'http://nibiru.net/event/galaxia-2027' }), false);
  assert.equal(isPublishable({ ...event, officialUrl: 'https://user@nibiru.net/event/galaxia-2027' }), false);
  assert.equal(isPublishable({ ...event, officialUrl: undefined }), false);
  assert.equal(isPublishable({ ...event, saleState: 'OPEN' }), false);
  assert.equal(isPublishable({ ...event, offers: demoEvents[0].offers }), false);

  const handler = catalogHandler(createProductionCatalog({
    async listPublished() { return { items: [event] }; },
    async getFacets(type?: EventQuery['type']) { return eventFacets([event], type); },
    async findPublished() { return event; }
  }));
  const result = await handler({ httpMethod: 'GET', path: '/v1/events/official-2027' });
  assert.equal(result.statusCode, 200);
  const detail = JSON.parse(result.body);
  assert.equal(detail.officialUrl, undefined);
  assert.equal(detail.programmeOnly, true);
  assert.equal(detail.datePrecision, 'DAY');
  assert.deepEqual(detail.offers, []);
  assert.equal(detail.saleState, 'CLOSED');
});

test('catalog facets are opt-in and genres are scoped to the selected published type', async () => {
  const handler = setup();
  const catalogue = await handler({ httpMethod: 'GET', path: '/v1/events' });
  assert.equal(JSON.parse(catalogue.body).facets, undefined);

  const response = await handler({
    httpMethod: 'GET', path: '/v1/events',
    queryStringParameters: { type: 'CONCERT', q: 'no-match', limit: '1', facets: '1' }
  });
  assert.equal(response.statusCode, 200);
  const page = JSON.parse(response.body);
  assert.deepEqual(page.items, []);
  assert.deepEqual(page.facets.types, [
    { value: 'FESTIVAL', count: 5 }, { value: 'CONCERT', count: 1 },
    { value: 'SHOW', count: 2 }, { value: 'SPORT', count: 1 }
  ]);
  assert.deepEqual(page.facets.genres, [{ value: 'pop', count: 1 }]);
});

test('live Sheii surfaces the published Beach, Please! programme by genre without implying ticket availability', async () => {
  const beach = JSON.parse(await readFile(new URL('../../catalog/beach-please-2027.json', import.meta.url), 'utf8')) as EventDetails[];
  const memory = createLocalCatalog(beach);
  const handler = catalogHandler(createProductionCatalog({
    async listPublished(query = {}) { return listEvents(memory, query); },
    async getFacets(type?: EventQuery['type']) { return eventFacets(memory.listPublished(), type); },
    async findPublished(id) { return memory.findPublished(id); }
  }, () => Date.parse('2026-11-29T12:00:00Z')));
  const result = await handler({
    httpMethod: 'POST', path: '/v1/discovery/recommendations',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ genres: ['hip-hop'], party: 'CREW', budget: 'BOGAT', quantity: 12 })
  });

  assert.equal(result.statusCode, 200);
  const [pick] = JSON.parse(result.body);
  assert.equal(pick.kind, 'PROGRAMME');
  assert.equal(pick.eventSlug, 'beach-please-2027');
  assert.deepEqual(pick.lineup, ['Lil Uzi Vert', 'Yeat', 'Swae Lee']);
  assert.equal(pick.officialUrl, undefined);
  assert.equal(pick.offerId, undefined);
  assert.equal(pick.totalMinor, undefined);
  assert.equal(pick.quantity, undefined);
});
