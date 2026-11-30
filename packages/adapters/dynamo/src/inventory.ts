import { setTimeout as sleep } from 'node:timers/promises';
import { BatchGetCommand, type BatchGetCommandInput } from '@aws-sdk/lib-dynamodb';
import type { EventDetails, Offer } from '@eps/core/catalog/domain/event';
import { catalogClient, type DynamoCatalogOptions } from './catalog-read.ts';

const batchLimit = 100;

export function inventoryKey(eventId: string, offerId: string, offerVersion: number) {
  return { pk: `INVENTORY#${eventId}`, sk: `OFFER#${offerId}#${offerVersion}` };
}

export function inventoryItem(event: EventDetails, offer: Offer) {
  return {
    ...inventoryKey(event.eventId, offer.offerId, offer.version),
    kind: 'INVENTORY' as const,
    eventId: event.eventId,
    tenantId: event.tenantId,
    offerId: offer.offerId,
    offerVersion: offer.version,
    capacity: offer.capacity,
    available: offer.capacity,
    held: 0,
    sold: 0,
  };
}

function rowKey({ pk, sk }: ReturnType<typeof inventoryKey>) {
  return JSON.stringify([pk, sk]);
}

function isQuantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function createDynamoInventoryReader({ tableName, client = catalogClient() }: DynamoCatalogOptions) {
  if (!tableName.trim()) throw new Error('A DynamoDB commerce table is required');

  async function getAvailability(events: readonly EventDetails[]) {
    const items = new Map<string, ReturnType<typeof inventoryItem>>();
    for (const event of events) {
      for (const offer of event.offers) {
        const item = inventoryItem(event, offer);
        items.set(rowKey(item), item);
      }
    }

    const keys = Array.from(items.values(), ({ pk, sk }) => ({ pk, sk }));
    const availability = new Map<string, number>();
    for (let offset = 0; offset < keys.length; offset += batchLimit) {
      let pending: NonNullable<BatchGetCommandInput['RequestItems']> = {
        [tableName]: { Keys: keys.slice(offset, offset + batchLimit), ConsistentRead: true },
      };
      for (let attempt = 0; ; attempt++) {
        const batch = await client.send(new BatchGetCommand({ RequestItems: pending }));
        for (const row of batch.Responses?.[tableName] ?? []) {
          const key = rowKey({ pk: row.pk, sk: row.sk });
          const item = items.get(key);
          if (item && row.kind === 'INVENTORY' && row.tenantId === item.tenantId && row.eventId === item.eventId &&
              row.offerId === item.offerId && row.offerVersion === item.offerVersion && row.capacity === item.capacity &&
              isQuantity(row.available) && isQuantity(row.held) && isQuantity(row.sold) &&
              row.available + row.held + row.sold === item.capacity) {
            availability.set(key, row.available);
          }
        }
        if (!batch.UnprocessedKeys?.[tableName]?.Keys?.length) break;
        if (attempt >= 4) throw new Error('Inventory read exceeded retry budget');
        pending = batch.UnprocessedKeys;
        await sleep(15 * 2 ** attempt + Math.floor(Math.random() * 15));
      }
    }

    return (eventId: string, offerId: string, offerVersion: number) =>
      availability.get(rowKey(inventoryKey(eventId, offerId, offerVersion)));
  }

  return { getAvailability };
}
