import assert from 'node:assert/strict';
import { test } from 'node:test';
import beachPlease from '../../catalog/beach-please-2027.json' with { type: 'json' };
import nibiru from '../../catalog/nibiru-2027.json' with { type: 'json' };
import announced from '../../catalog/ticket-options.json' with { type: 'json' };
import { purchaseDemoEvents, purchaseDemoPrices } from '../../packages/bootstrap/src/purchase-demo-catalog.ts';
import { isPublishable } from '../../packages/core/src/catalog/domain/event.ts';

test('the prototype offers 1,000 units per verified category and keeps other events as programme entries', () => {
  const originals = new Map([...beachPlease, ...nibiru].map(event => [event.eventId, event]));
  const categories = new Map(announced.flatMap(({ eventIds, options }) => eventIds.map(id => [id, options] as const)));
  const result = purchaseDemoEvents();
  assert.equal(result.length, originals.size);
  assert.equal(new Set(result.map(event => event.slug)).size, result.length);
  assert.equal(new Set(result.map(event => event.eventId)).size, result.length);
  assert.equal(result.flatMap(event => event.offers).length, 197);
  assert.equal(result.filter(event => event.saleState === 'OPEN').length, 61);
  for (const event of result) {
    const original = originals.get(event.eventId);
    assert.ok(original);
    assert.equal(event.tenantId, 'eps-purchase-demo');
    const quote = purchaseDemoPrices[event.eventId];
    assert.equal(event.saleState, quote ? 'OPEN' : 'CLOSED');
    assert.equal(event.officialUrl, quote ? undefined : original.officialUrl);
    assert.deepEqual([event.slug, event.startAt, event.image, event.lineup, event.schedule],
      [original.slug, original.startAt, original.image, original.lineup, original.schedule]);
    assert.equal(original.offers.length, 0);
    assert.equal(original.saleState, 'CLOSED');
    assert.equal(isPublishable(event), true);
    const expected = categories.get(event.eventId)?.map(({ offerId, name, description }) => ({ offerId, name, description }))
      ?? [];
    assert.deepEqual(event.offers.map(({ offerId, name, description }) => ({ offerId, name, description })), expected);
    for (const offer of event.offers) assert.deepEqual([offer.capacity, offer.unitPriceMinor, offer.maxQuantity], [1000, quote.unitPriceMinor[offer.offerId], 8]);
  }
  assert.equal(purchaseDemoPrices['beach-please-2027'].unitPriceMinor.general, 97600);
  assert.equal(purchaseDemoPrices['bdlp-nibiru-beer-garden-24-iunie-2027'].unitPriceMinor['cat-c'], 7900);
});
