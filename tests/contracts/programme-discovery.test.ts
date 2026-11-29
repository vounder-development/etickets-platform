import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProductionCatalog } from '../../packages/bootstrap/src/aws-catalog.ts';
import { publicEvent, type EventQuery } from '../../packages/core/src/catalog/application/catalog.ts';
import { demoEvents } from '../../packages/core/src/catalog/application/seed.ts';
import type { EventDetails } from '../../packages/core/src/catalog/domain/event.ts';
import { recommendProgramme } from '../../packages/core/src/discovery/application/recommend.ts';

const now = Date.parse('2027-07-01T00:00:00Z');

function festival(eventId: string, overrides: Partial<EventDetails> = {}): EventDetails {
  return {
    ...demoEvents[0],
    eventId,
    slug: eventId,
    name: eventId,
    type: 'FESTIVAL',
    startAt: '2027-07-10T21:00:00.000Z',
    endAt: '2027-07-13T20:59:59.000Z',
    datePrecision: 'DAY',
    timeZone: 'Europe/Bucharest',
    officialUrl: 'https://nibiru.net/',
    saleState: 'CLOSED',
    offers: [],
    genres: ['Hip-Hop'],
    lineup: [],
    ...overrides,
  };
}

test('programme discovery matches published music on future festivals and exposes only announced artists', () => {
  const beach = festival('beach-festival', { lineup: ['Artist A', 'Artist B'] });
  const unknown = festival('unknown-festival', { genres: [], lineup: ['Hip-Hop A'] });
  const started = festival('ongoing', { startAt: '2027-06-30T21:00:00.000Z' });
  const concerts = festival('concert', { type: 'CONCERT' });
  const paid = festival('paid-festival', { officialUrl: undefined, saleState: 'OPEN', offers: demoEvents[0].offers });
  const events = [beach, unknown, started, concerts, paid].map(event => publicEvent(event, () => 0, now));
  const recommendations = recommendProgramme(events, ['hh', 'hiphop'], now);
  assert.deepEqual(recommendations, [{
    kind: 'PROGRAMME', eventId: beach.eventId, eventSlug: beach.slug, name: beach.name,
    image: beach.image, venue: beach.venue, city: beach.city, startAt: beach.startAt, endAt: beach.endAt,
    timeZone: 'Europe/Bucharest', datePrecision: 'DAY', lineup: ['Artist A', 'Artist B'],
    reason: 'Programul festivalului include hip-hop.',
  }]);
});

test('production pages eligible genre keys, dedupes results, and returns the same programme for any budget', async () => {
  const pop = festival('pop-festival', { genres: ['pop', 'eurodance'] });
  const eurodance = festival('eurodance-festival', {
    genres: ['eurodance'], startAt: '2027-07-05T21:00:00.000Z', lineup: ['Artist C'],
  });
  const kpop = festival('kpop-festival', { genres: ['k-pop'], startAt: '2027-07-03T21:00:00.000Z' });
  const reads: EventQuery[] = [];
  const catalog = createProductionCatalog({
    async listPublished(query = {}) {
      reads.push(query);
      if (query.genre === 'pop') return { items: [pop] };
      if (query.genre === 'k-pop') return { items: [kpop] };
      assert.equal(query.genre, 'eurodance');
      return query.cursor === pop.eventId ? { items: [eurodance] } : { items: [pop], nextCursor: pop.eventId };
    },
    async getFacets() { throw new Error('Programme discovery needs only indexed catalogue reads'); },
    async findPublished() { return undefined; },
  }, () => now);
  const first = await catalog.recommend({ genres: ['Dance', 'pop'], party: 'SOLO', quantity: 1, budget: 'SARAC' });
  assert.deepEqual(first.map(item => item.eventId), [pop.eventId, kpop.eventId, eurodance.eventId]);
  const candidate = first.find(item => item.eventId === kpop.eventId);
  assert.ok(candidate && 'kind' in candidate);
  assert.equal(candidate.reason, 'Programul festivalului include K-pop.');
  assert.deepEqual(candidate.lineup, []);
  assert.equal('totalMinor' in candidate, false);
  assert.deepEqual(reads.map(query => [query.genre, query.cursor]), [
    ['pop', undefined], ['eurodance', undefined], ['eurodance', pop.eventId], ['k-pop', undefined],
  ]);
  assert.ok(reads.every(query => query.from === '2027-07-01T00:00:00.000Z' && query.type === 'FESTIVAL'));
  const largerGroup = await catalog.recommend({ genres: ['pop'], party: 'CREW', quantity: 4, budget: 'UNLIMITED' });
  assert.deepEqual(largerGroup, first);
});
