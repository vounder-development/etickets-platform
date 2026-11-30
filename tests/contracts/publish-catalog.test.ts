import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishCatalog } from '../../apps/api/scripts/publish-catalog.ts';
import type { EventDetails } from '../../packages/core/src/catalog/domain/event.ts';

const now = Date.parse('2026-11-29T12:00:00Z');

function event(eventId: string, extra: Partial<EventDetails> = {}): EventDetails {
  return {
    eventId, slug: `${eventId}-festival`, tenantId: 'tenant', name: `Festival ${eventId}`, type: 'FESTIVAL',
    city: 'Costinești', venue: 'Costinești', startAt: '2027-07-08T00:00:00+03:00',
    endAt: '2027-07-12T00:00:00+03:00', datePrecision: 'DAY', timeZone: 'Europe/Bucharest',
    image: '', officialUrl: 'https://www.beach-please.ro/', genres: [], saleId: `${eventId}-sale`, saleState: 'CLOSED',
    policy: { assignmentRequired: false, onlineCheckInRequired: false },
    lineup: [], schedule: [], access: [], description: 'Informații oficiale.', offers: [],
    ...extra,
  };
}

type Publisher = Parameters<typeof publishCatalog>[1]['catalog'];
type Existing = NonNullable<Awaited<ReturnType<Publisher['inspectEvent']>>>;

function fakePublisher(previous: Existing[] = []) {
  const reads: string[] = [];
  const writes: string[] = [];
  const requests: { reason: string; idempotencyKey: string }[] = [];
  const entries = new Map(previous.map(row => [row.event.eventId, row]));
  const catalog: Publisher = {
    async inspectEvent(reference) {
      reads.push(reference);
      return entries.get(reference) ?? [...entries.values()].find(row => row.event.slug === reference);
    },
    async saveDraft(candidate, mutation, options) {
      assert.deepEqual(options, { createOnly: true });
      assert.equal(entries.has(candidate.eventId), false);
      writes.push(`draft:${candidate.eventId}`);
      requests.push(mutation);
      entries.set(candidate.eventId, { state: 'DRAFT', event: candidate, revision: 1 });
      return candidate;
    },
    async publishDraft(tenant, id, mutation, expected) {
      const row = entries.get(id);
      assert.ok(row?.state === 'DRAFT' && row.event.tenantId === tenant);
      assert.deepEqual(expected, row.event);
      writes.push(`publish:${id}`);
      requests.push(mutation);
      entries.set(id, { ...row, state: 'PUBLISHED', revision: row.revision + 1 });
      return row.event;
    },
    async revisePublishedImage(expected, image, mutation) {
      const { event, revision } = expected;
      const row = entries.get(event.eventId);
      assert.deepEqual(row, { state: 'PUBLISHED', event, revision });
      const updated = { ...event, image };
      writes.push(`image:${event.eventId}`);
      requests.push(mutation);
      entries.set(event.eventId, { ...row, state: 'PUBLISHED', event: updated, revision: revision + 1 });
      return updated;
    },
  };
  return { catalog, reads, writes, requests };
}

const context = { actorId: 'caller', now, log: () => {} };

test('catalog import validates all rows and shared slug/ID namespace before reading or writing', async () => {
  const { catalog, reads, writes } = fakePublisher();
  const valid = event('sample');
  const invalid = [
    event('unsafe-url', { officialUrl: 'https://beach-please.ro.attacker.invalid/' }),
    event('active-sale', { saleState: 'OPEN' }),
    event('started', { startAt: '2026-11-29T11:00:00Z' }),
    event('slug-collision', { slug: 'sample' }),
  ];
  await assert.rejects(
    publishCatalog([valid, ...invalid], { catalog, ...context, mode: 'apply' }),
    /Import invalid \(4\)/,
  );
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});

test('a reserved foreign draft alias blocks the entire import', async () => {
  const first = event('new');
  const second = event('conflict');
  const { catalog, writes } = fakePublisher([{
    state: 'DRAFT', event: event('foreign', { tenantId: 'another-tenant', slug: second.slug }), revision: 1,
  }]);
  await assert.rejects(
    publishCatalog([first, second], { catalog, ...context, mode: 'apply' }),
    /Conflicte în catalog \(1\).*conflict/s,
  );
  assert.deepEqual(writes, []);
});

test('plan is read-only and apply resumes exact drafts and skips previously published events', async () => {
  const first = event('draft');
  const second = event('published');
  const third = event('new', { officialUrl: 'https://nibiru.net/organizare?campaign=summer' });
  const { catalog, writes, requests } = fakePublisher([
    { state: 'DRAFT', event: first, revision: 1 }, { state: 'PUBLISHED', event: second, revision: 2 },
  ]);
  const input = [first, second, third];
  const counts = { CREATE: 1, RESUME: 1, SKIP: 1, ADD_IMAGE: 0 };
  assert.deepEqual(await publishCatalog(input, { catalog, ...context, mode: 'plan' }), counts);
  assert.deepEqual(writes, []);
  assert.deepEqual(await publishCatalog(input, { catalog, ...context, mode: 'apply' }), counts);
  assert.deepEqual(writes, ['publish:draft', 'draft:new', 'publish:new']);
  assert.match(requests[1]?.idempotencyKey ?? '', /^catalog-import:draft:[0-9a-f]{64}$/);
  assert.match(requests[2]?.idempotencyKey ?? '', /^catalog-import:publish:[0-9a-f]{64}$/);
  assert.equal(requests[2]?.reason, 'Import informativ din sursa oficială https://nibiru.net/organizare');
  assert.deepEqual(await publishCatalog(input, { catalog, ...context, mode: 'apply' }), { CREATE: 0, RESUME: 0, SKIP: 3, ADD_IMAGE: 0 });
  assert.equal(writes.length, 3);
});

test('a published blank image can be revised without changing event data and then replays as a skip', async () => {
  const original = event('published');
  const withImage = { ...original, image: '/assets/official-poster.webp' };
  const { catalog, writes, requests } = fakePublisher([{ state: 'PUBLISHED', event: original, revision: 2 }]);
  const counts = { CREATE: 0, RESUME: 0, SKIP: 0, ADD_IMAGE: 1 };
  assert.deepEqual(await publishCatalog([withImage], { catalog, ...context, mode: 'plan' }), counts);
  assert.deepEqual(writes, []);
  await assert.rejects(publishCatalog([{ ...withImage, name: 'Alt eveniment' }], { catalog, ...context, mode: 'apply' }),
    /Conflicte în catalog \(1\)/);
  await assert.rejects(publishCatalog([{ ...withImage, image: '/assets/official-poster.png' }], { catalog, ...context, mode: 'apply' }),
    /Conflicte în catalog \(1\)/);
  assert.deepEqual(writes, []);
  assert.deepEqual(await publishCatalog([withImage], { catalog, ...context, mode: 'apply' }), counts);
  assert.deepEqual(writes, ['image:published']);
  assert.match(requests[0]?.idempotencyKey ?? '', /^catalog-import:image:[0-9a-f]{64}$/);
  assert.deepEqual(await publishCatalog([withImage], { catalog, ...context, mode: 'apply' }),
    { CREATE: 0, RESUME: 0, SKIP: 1, ADD_IMAGE: 0 });
  await assert.rejects(publishCatalog([{ ...withImage, image: '/assets/replacement.webp' }], { catalog, ...context, mode: 'apply' }),
    /Conflicte în catalog \(1\)/);
  assert.deepEqual(writes, ['image:published']);
});

test('priced manifests explicitly require offers and retain the operator publication reason', async () => {
  const priced = {
    ...event('priced', { officialUrl: undefined, image: '/assets/poster.webp', saleState: 'SCHEDULED', offers: [{
      offerId: 'general', name: 'Acces general', accessType: 'STANDARD', version: 1,
      unitPriceMinor: 14900, capacity: 250, maxQuantity: 4, description: 'Acces la eveniment.',
    }] }),
    reason: 'Publicare preț și inventar',
  };
  const { catalog, writes, requests } = fakePublisher();
  await assert.rejects(publishCatalog([priced], { catalog, ...context, mode: 'apply' }), /Import invalid/);
  await assert.rejects(publishCatalog([event('informative')], { catalog, ...context, mode: 'apply', kind: 'priced' }), /Import invalid/);
  const options = { catalog, ...context, kind: 'priced' as const };
  const counts = { CREATE: 1, RESUME: 0, SKIP: 0, ADD_IMAGE: 0 };
  assert.deepEqual(await publishCatalog([priced], { ...options, mode: 'plan' }), counts);
  assert.deepEqual(writes, []);
  assert.deepEqual(await publishCatalog([priced], { ...options, mode: 'apply' }), counts);
  assert.deepEqual(writes, ['draft:priced', 'publish:priced']);
  assert.ok(requests.every(request => request.reason === priced.reason));
});
