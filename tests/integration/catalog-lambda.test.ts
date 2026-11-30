import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { routes } from '../../packages/contracts/src/http.ts';
import { catalogHandler } from '../../apps/api/src/catalog-lambda.ts';
import { createLocalCatalog, eventFacets, listEvents, type EventQuery } from '../../packages/core/src/catalog/application/catalog.ts';
import { isPublishable, type EventDetails, type PublicEvent, type PublicEventDetail } from '../../packages/core/src/catalog/domain/event.ts';
import { demoEvents } from '../../packages/core/src/catalog/application/seed.ts';
import { createProductionCatalog } from '../../packages/bootstrap/src/aws-catalog.ts';

function setup(inventory?: Parameters<typeof createProductionCatalog>[2]) {
  const memory = createLocalCatalog(demoEvents);
  const service = createProductionCatalog({
    async listPublished(query = {}) { return listEvents(memory, query); },
    async getFacets(type?: EventQuery['type']) { return eventFacets(memory.listPublished(), type); },
    async findPublished(id) { return memory.findPublished(id); }
  }, undefined, inventory);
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

test('catalog batches the public offer stock and checks the published offer version', async () => {
  const [event] = demoEvents;
  const [first, second] = event.offers;
  const batches: string[][] = [];
  const lookups: [string, string, number][] = [];
  const handler = setup({
    async getAvailability(events) {
      batches.push(events.map(({ eventId }) => eventId));
      return (eventId, offerId, version) => {
        lookups.push([eventId, offerId, version]);
        if (eventId === event.eventId && offerId === first.offerId && version === first.version) return 18;
        if (eventId === event.eventId && offerId === second.offerId && version === second.version + 1) return 21;
      };
    }
  });

  const page = await handler({ httpMethod: 'GET', path: '/v1/events' });
  const detail = await handler({ httpMethod: 'GET', path: `/v1/events/${event.slug}` });
  assert.equal(page.statusCode, 200);
  assert.equal(detail.statusCode, 200);
  const { items } = JSON.parse(page.body) as { items: PublicEvent[] };
  const published = JSON.parse(detail.body) as PublicEvent;
  assert.deepEqual(batches, [items.filter(item => item.offers.length).map(item => item.eventId), [event.eventId]]);
  assert.ok(lookups.some(([eventId, offerId, version]) => eventId === event.eventId && offerId === second.offerId && version === second.version));
  assert.deepEqual(published, items.find(item => item.eventId === event.eventId));
  assert.equal(published.saleState, 'PAUSED');
  assert.equal(published.offers[0].availability, 18);
  assert.ok(published.offers.slice(1).every(offer => offer.availability === 0));
});

test('catalog keeps the programme accessible with zero projected stock if inventory fails', async () => {
  const handler = setup({
    async getAvailability() { throw new Error('Inventory unavailable'); }
  });
  const response = await handler({ httpMethod: 'GET', path: '/v1/events/tideline' });
  assert.equal(response.statusCode, 200);
  const event = JSON.parse(response.body) as PublicEvent;
  assert.equal(event.saleState, 'PAUSED');
  assert.ok(event.offers.length);
  assert.ok(event.offers.every(offer => offer.availability === 0));
});

test('Sheii accepts a base64 Function URL body and excludes sales even when stock is available', async () => {
  const batches: string[][] = [];
  const handler = setup({
    async getAvailability(events) {
      batches.push(events.map(({ eventId }) => eventId));
      return () => 99;
    }
  });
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
  assert.equal(batches.length, 1);
  assert.ok(batches[0].includes('tideline'));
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

  let inventoryReads = 0;
  const handler = catalogHandler(createProductionCatalog({
    async listPublished() { return { items: [event] }; },
    async getFacets(type?: EventQuery['type']) { return eventFacets([event], type); },
    async findPublished() { return event; }
  }, undefined, {
    async getAvailability() {
      inventoryReads++;
      return () => 0;
    }
  }));
  const result = await handler({ httpMethod: 'GET', path: '/v1/events/official-2027' });
  const list = await handler({ httpMethod: 'GET', path: '/v1/events' });
  assert.equal(result.statusCode, 200);
  assert.equal(list.statusCode, 200);
  assert.equal(inventoryReads, 0);
  const detail = JSON.parse(result.body);
  assert.equal(detail.officialUrl, undefined);
  assert.equal(detail.programmeOnly, true);
  assert.equal(detail.datePrecision, 'DAY');
  assert.deepEqual(detail.offers, []);
  assert.equal(detail.saleState, 'CLOSED');
});

test('event detail serves announced ticket types without treating them as live EPS offers', async () => {
  const beach = JSON.parse(await readFile(new URL('../../catalog/beach-please-2027.json', import.meta.url), 'utf8'))[0] as EventDetails;
  const nibiru = JSON.parse(await readFile(new URL('../../catalog/nibiru-2027.json', import.meta.url), 'utf8')) as EventDetails[];
  const concert = nibiru.find(({ eventId }) => eventId === 'bdlp-nibiru-beer-garden-24-iunie-2027')!;
  const centerStage = nibiru.find(({ eventId }) => eventId === 'irina-rimes-nibiru-center-stage-2027-06-24')!;
  const events = [beach, concert, centerStage];
  const handler = catalogHandler(createProductionCatalog({
    async listPublished() { return { items: events }; },
    async getFacets() { return eventFacets(events); },
    async findPublished(reference) { return events.find(event => event.slug === reference || event.eventId === reference); },
  }));
  const get = (id: string) => handler({ httpMethod: 'GET', path: `/v1/events/${id}` });

  const details = await Promise.all(events.map(async ({ slug }) => {
    const response = await get(slug);
    assert.equal(response.statusCode, 200);
    const detail = JSON.parse(response.body) as PublicEventDetail;
    assert.equal(routes.event.response.safeParse(detail).success, true);
    assert.equal(detail.programmeOnly, true);
    assert.deepEqual(detail.offers, []);
    assert.equal(detail.officialUrl, undefined);
    return detail;
  }));
  assert.deepEqual(details[0].ticketOptions?.map(({ name }) => name), [
    'General Access', 'General Access Plus', 'Golden Circle', 'VIP', 'Ultra VIP', 'Ultra VIP + Golden Circle',
  ]);
  assert.deepEqual(details[1].ticketOptions?.map(({ name }) => name), ['Cat. C', 'Cat. B', 'Cat. A']);
  assert.equal(details[2].ticketOptions, undefined);
  const listing = JSON.parse((await handler({ httpMethod: 'GET', path: '/v1/events' })).body);
  assert.ok(listing.items.every((event: PublicEventDetail) => event.ticketOptions === undefined));
});

test('a closed programme shows only verified allocation in its ticket options', async () => {
  const event: EventDetails = {
    ...demoEvents[0], eventId: 'allocated-festival', slug: 'allocated-festival', officialUrl: 'https://nibiru.net/event/galaxia-2027',
    saleState: 'CLOSED', offers: [], ticketAllocations: [
      { offerId: 'general', version: 1, name: 'Acces general', description: 'Acces în zona generală.', capacity: 1000 },
      { offerId: 'vip', version: 1, name: 'VIP', description: 'Acces pe platforma VIP.', capacity: 1000 },
    ],
  };
  let inventoryReads = 0;
  const handler = catalogHandler(createProductionCatalog({
    async listPublished() { return { items: [event] }; },
    async getFacets() { return eventFacets([event]); },
    async findPublished() { return event; },
  }, undefined, {
    async getAvailability() { assert.fail('programme has no sellable offers'); },
    async getProgrammeTicketCapacities() {
      inventoryReads++;
      return new Map([['general', 1000]]);
    },
  }));
  const { items } = JSON.parse((await handler({ httpMethod: 'GET', path: '/v1/events' })).body);
  assert.equal(inventoryReads, 0);
  assert.equal(items[0].ticketAllocations, undefined);
  const detail = JSON.parse((await handler({ httpMethod: 'GET', path: '/v1/events/allocated-festival' })).body);
  assert.equal(inventoryReads, 1);
  assert.equal(routes.event.response.safeParse(detail).success, true);
  assert.equal(detail.programmeOnly, true);
  assert.equal(detail.saleState, 'CLOSED');
  assert.deepEqual(detail.offers, []);
  assert.equal(detail.ticketAllocations, undefined);
  assert.deepEqual(detail.ticketOptions, [
    { name: 'Acces general', description: 'Acces în zona generală.', capacity: 1000 },
    { name: 'VIP', description: 'Acces pe platforma VIP.' },
  ]);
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
