import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDynamoInventoryReader, inventoryItem, inventoryKey, programmeInventoryItem } from '../../packages/adapters/dynamo/src/inventory.ts';
import type { DynamoCatalogOptions } from '../../packages/adapters/dynamo/src/catalog-read.ts';
import { demoEvents } from '../../packages/core/src/catalog/application/seed.ts';
import type { EventDetails } from '../../packages/core/src/catalog/domain/event.ts';

test('inventory reads use the offer version, batch up to 100 keys, and retry only unprocessed keys', async () => {
  const events: EventDetails[] = Array.from({ length: 102 }, (_, index) => ({
    ...demoEvents[0],
    eventId: `inventory-${index}`,
    offers: [{ ...demoEvents[0].offers[0], capacity: 10 }],
  }));
  const [first, second, third] = events;
  const [offer] = first.offers;
  const rows = events.map(event => inventoryItem(event, offer));
  const firstKey = inventoryKey(first.eventId, offer.offerId, offer.version);
  let calls = 0;
  const client = {
    async send(command: { input: { RequestItems: { commerce: { Keys: unknown[]; ConsistentRead: boolean } } } }) {
      const request = command.input.RequestItems.commerce;
      assert.equal(request.ConsistentRead, true);
      switch (++calls) {
        case 1:
          assert.equal(request.Keys.length, 100);
          assert.equal(new Set(request.Keys.map(key => JSON.stringify(key))).size, 100);
          return {
            Responses: { commerce: [{ ...rows[1], offerVersion: offer.version + 1 }, { ...rows[2], held: 1 }] },
            UnprocessedKeys: { commerce: { Keys: [firstKey], ConsistentRead: true } },
          };
        case 2:
          assert.deepEqual(request.Keys, [firstKey]);
          return { Responses: { commerce: [{ ...rows[0], available: 6, held: 3, sold: 1 }] } };
        case 3:
          assert.equal(request.Keys.length, 2);
          return { Responses: { commerce: [rows.at(-1)] } };
        default:
          assert.fail('unexpected BatchGetItem');
      }
    },
  } as unknown as DynamoCatalogOptions['client'];

  const inventory = createDynamoInventoryReader({ tableName: 'commerce', client });
  await inventory.getAvailability([{ ...first, offers: [] }]);
  assert.equal(calls, 0);
  const availability = await inventory.getAvailability([first, ...events]);
  assert.equal(calls, 3);
  assert.equal(availability(first.eventId, offer.offerId, offer.version), 6);
  assert.equal(availability(first.eventId, offer.offerId, offer.version + 1), undefined);
  assert.equal(availability(second.eventId, offer.offerId, offer.version), undefined);
  assert.equal(availability(third.eventId, offer.offerId, offer.version), undefined);
  assert.equal(availability(events.at(-1)!.eventId, offer.offerId, offer.version), 10);
});

test('programme ticket capacity requires a matching inventory row outside the sellable offer keys', async () => {
  const category = (offerId: string) => ({ offerId, version: 1, name: offerId, description: 'Acces', capacity: 1000 });
  const ticketAllocations = ['general', 'vip', 'day'].map(category);
  const event: EventDetails = { ...demoEvents[0], offers: [], ticketAllocations };
  const rows = ticketAllocations.map(option => programmeInventoryItem(event, option));
  let requests = 0;
  const client = {
    async send(command: { input: { RequestItems: { commerce: { Keys: unknown[]; ConsistentRead: boolean } } } }) {
      requests++;
      const request = command.input.RequestItems.commerce;
      assert.equal(request.ConsistentRead, true);
      assert.deepEqual(request.Keys, rows.map(({ pk, sk }) => ({ pk, sk })));
      assert.ok(rows.every(({ sk }) => sk.startsWith('PROGRAMME#')));
      return { Responses: { commerce: [rows[0], { ...rows[1], kind: 'INVENTORY' }, { ...rows[2], sold: 1, available: 999 }] } };
    },
  } as unknown as DynamoCatalogOptions['client'];
  const inventory = createDynamoInventoryReader({ tableName: 'commerce', client });
  await inventory.getAvailability([event]);
  assert.equal(requests, 0);
  assert.deepEqual(await inventory.getProgrammeTicketCapacities(event), new Map([['general', 1000]]));
  assert.equal(requests, 1);
});
