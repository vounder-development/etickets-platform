import { createHash, randomUUID } from 'node:crypto';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type {
  CreateHold, OfferStockKey, ReplaceHold, ReservationPermit, ReservationReceipt, ReservationRequestKey,
  ReservationStock, ReservationStore,
} from '@eps/core/commerce/application/persistent-reservations';
import type { Reservation } from '@eps/core/commerce/domain/models';
import { publishedKey, type Key, type PublishedEvent } from './catalog-items.ts';
import { catalogClient } from './catalog-read.ts';
import { inventoryKey } from './inventory.ts';

type Write = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Item = NonNullable<NonNullable<Write['Put']>['Item']>;
type HoldItem = Key & { kind: 'HOLD'; reservation: Reservation; holdShard: string; holdDueAt: number };
type PermitItem = Key & { kind: 'PERMIT' } & ReservationPermit;
type StockItem = Key & { kind: 'INVENTORY' } & ReservationStock;
type ReceiptItem = Key & { kind: 'HOLD_RECEIPT' } & ReservationReceipt;

export const holdShards = ['HOLD#0', 'HOLD#1', 'HOLD#2', 'HOLD#3', 'HOLD#4', 'HOLD#5', 'HOLD#6', 'HOLD#7'] as const;

export function holdShard(id: string) {
  return holdShards[createHash('sha256').update(id).digest()[0] % holdShards.length];
}

export function holdKey(id: string): Key {
  return { pk: `HOLD#${id}`, sk: 'CURRENT' };
}

export function permitKey(eventId: string, saleId: string, sessionId: string): Key {
  return { pk: `PERMIT#${eventId}#${saleId}#${sessionId}`, sk: 'CURRENT' };
}

function receiptKey({ sessionId, operation, idempotencyKey }: ReservationRequestKey): Key {
  return { pk: `HOLD_RECEIPT#${sessionId}`, sk: `${operation}#${idempotencyKey}` };
}

function stockKey({ eventId, offerId, offerVersion }: OfferStockKey): Key {
  return inventoryKey(eventId, offerId, offerVersion);
}

function holdItem(reservation: Reservation): HoldItem {
  return {
    ...holdKey(reservation.id), kind: 'HOLD', reservation,
    holdShard: holdShard(reservation.id), holdDueAt: reservation.cutoffAt,
  };
}

function validStock(stock: ReservationStock) {
  return [stock.capacity, stock.available, stock.held, stock.sold].every(value => Number.isSafeInteger(value) && value >= 0)
    && stock.available + stock.held + stock.sold === stock.capacity;
}

function putNew(TableName: string, Item: Item): Write {
  return { Put: {
    TableName, Item, ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' },
  } };
}

async function readItem<T>(client: DynamoDBDocumentClient, TableName: string, Key: Key): Promise<T | undefined> {
  const { Item } = await client.send(new GetCommand({ TableName, Key, ConsistentRead: true }));
  return Item as T | undefined;
}

export async function readReservationStock(client: DynamoDBDocumentClient, tableName: string, key: OfferStockKey) {
  const item = await readItem<StockItem>(client, tableName, stockKey(key));
  if (item?.kind !== 'INVENTORY' || item.eventId !== key.eventId || item.offerId !== key.offerId
    || item.offerVersion !== key.offerVersion || !validStock(item)) return;
  const { tenantId, capacity, available, held, sold } = item;
  return { ...key, tenantId, capacity, available, held, sold };
}

export function reservationStockCondition(stock: ReservationStock) {
  const { tenantId, eventId, offerId, offerVersion, capacity, available, held, sold } = stock;
  return {
    ConditionExpression: '#kind = :kind AND #tenantId = :tenantId AND #eventId = :eventId AND #offerId = :offerId'
      + ' AND #offerVersion = :offerVersion AND #capacity = :capacity AND #available = :available AND #held = :held AND #sold = :sold',
    ExpressionAttributeNames: {
      '#kind': 'kind', '#tenantId': 'tenantId', '#eventId': 'eventId', '#offerId': 'offerId', '#offerVersion': 'offerVersion',
      '#capacity': 'capacity', '#available': 'available', '#held': 'held', '#sold': 'sold',
    },
    ExpressionAttributeValues: {
      ':kind': 'INVENTORY', ':tenantId': tenantId, ':eventId': eventId, ':offerId': offerId,
      ':offerVersion': offerVersion, ':capacity': capacity, ':available': available, ':held': held, ':sold': sold,
    },
  };
}

function updateStock(tableName: string, stock: ReservationStock, next: ReservationStock): Write {
  if (!validStock(stock) || !validStock(next)) throw new Error('Invalid reservation stock transition');
  const condition = reservationStockCondition(stock);
  return { Update: {
    TableName: tableName, Key: stockKey(stock), ...condition,
    UpdateExpression: 'SET #available = :nextAvailable, #held = :nextHeld, #sold = :nextSold',
    ExpressionAttributeValues: {
      ...condition.ExpressionAttributeValues, ':nextAvailable': next.available, ':nextHeld': next.held, ':nextSold': next.sold,
    },
  } };
}

export function stockUpdate(tableName: string, stock: ReservationStock, delta: number): Write {
  return updateStock(tableName, stock, { ...stock, available: stock.available - delta, held: stock.held + delta });
}

export function sellHeldStock(tableName: string, stock: ReservationStock, quantity: number): Write {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error('Invalid fulfilled quantity');
  return updateStock(tableName, stock, { ...stock, held: stock.held - quantity, sold: stock.sold + quantity });
}

export async function commitReservationWrite(client: DynamoDBDocumentClient, writes: Write[]): Promise<boolean> {
  try {
    await client.send(new TransactWriteCommand({ ClientRequestToken: randomUUID(), TransactItems: writes }));
    return true;
  } catch (error) {
    if (!(error instanceof TransactionCanceledException)) throw error;
    const reasons = (error.CancellationReasons ?? []).map(reason => reason.Code).filter(code => code && code !== 'None');
    if (reasons.length > 0 && reasons.every(code => code === 'ConditionalCheckFailed' || code === 'TransactionConflict')) return false;
    throw error;
  }
}

export function createDynamoReservationStore({
  catalogTableName, commerceTableName, client = catalogClient(),
}: { catalogTableName: string; commerceTableName: string; client?: DynamoDBDocumentClient }): ReservationStore {
  if (!catalogTableName.trim() || !commerceTableName.trim()) throw new Error('DynamoDB catalog and commerce tables are required');

  function saleCheck({ eventId, tenantId, saleId }: Reservation, revision: number): Write {
    return { ConditionCheck: {
      TableName: catalogTableName, Key: publishedKey(eventId),
      ConditionExpression: '#kind = :kind AND #revision = :revision AND #event.#eventId = :eventId'
        + ' AND #event.#tenantId = :tenantId AND #event.#saleId = :saleId',
      ExpressionAttributeNames: {
        '#kind': 'kind', '#revision': 'revision', '#event': 'event',
        '#eventId': 'eventId', '#tenantId': 'tenantId', '#saleId': 'saleId',
      },
      ExpressionAttributeValues: { ':kind': 'PUBLISHED', ':revision': revision, ':eventId': eventId, ':tenantId': tenantId, ':saleId': saleId },
    } };
  }

  function consumePermit(permit: ReservationPermit, reservationId: string, now: number): Write {
    const { eventId, saleId, sessionId, permitId, expiresAt } = permit;
    return { Update: {
      TableName: commerceTableName, Key: permitKey(eventId, saleId, sessionId),
      UpdateExpression: 'SET #consumedAt = :now, #reservationId = :reservationId',
      ConditionExpression: '#kind = :kind AND #permitId = :permitId AND #eventId = :eventId AND #saleId = :saleId'
        + ' AND #sessionId = :sessionId AND #expiresAt = :expiresAt AND #expiresAt > :now'
        + ' AND attribute_not_exists(#consumedAt) AND attribute_not_exists(#reservationId)',
      ExpressionAttributeNames: {
        '#kind': 'kind', '#permitId': 'permitId', '#eventId': 'eventId', '#saleId': 'saleId',
        '#sessionId': 'sessionId', '#expiresAt': 'expiresAt', '#consumedAt': 'consumedAt', '#reservationId': 'reservationId',
      },
      ExpressionAttributeValues: {
        ':kind': 'PERMIT', ':permitId': permitId, ':eventId': eventId, ':saleId': saleId,
        ':sessionId': sessionId, ':expiresAt': expiresAt, ':now': now, ':reservationId': reservationId,
      },
    } };
  }

  function writeReceipt(key: ReservationRequestKey, receipt: ReservationReceipt) {
    return putNew(commerceTableName, { ...receiptKey(key), kind: 'HOLD_RECEIPT', ...receipt });
  }

  return {
    async readSale(eventId) {
      const item = await readItem<PublishedEvent>(client, catalogTableName, publishedKey(eventId));
      if (item?.kind === 'PUBLISHED' && item.event.eventId === eventId) return { revision: item.revision, event: item.event };
    },
    async readPermit(eventId, saleId, sessionId) {
      const item = await readItem<PermitItem>(client, commerceTableName, permitKey(eventId, saleId, sessionId));
      if (item?.kind !== 'PERMIT' || item.eventId !== eventId || item.saleId !== saleId || item.sessionId !== sessionId) return;
      const { permitId, expiresAt, consumedAt, reservationId } = item;
      return { permitId, eventId, saleId, sessionId, expiresAt, ...(consumedAt === undefined ? {} : { consumedAt }),
        ...(reservationId === undefined ? {} : { reservationId }) };
    },
    readStock: key => readReservationStock(client, commerceTableName, key),
    async readReservation(id) {
      const item = await readItem<HoldItem>(client, commerceTableName, holdKey(id));
      if (item?.kind === 'HOLD' && item.reservation?.id === id) return item.reservation;
    },
    async readReceipt(key) {
      const item = await readItem<ReceiptItem>(client, commerceTableName, receiptKey(key));
      if (item?.kind === 'HOLD_RECEIPT' && item.result?.sessionId === key.sessionId) {
        return { fingerprint: item.fingerprint, result: item.result };
      }
    },
    createHold({ now, revision, permit, reservation, stock, key, receipt }: CreateHold) {
      return commitReservationWrite(client, [
        saleCheck(reservation, revision), consumePermit(permit, reservation.id, now), stockUpdate(commerceTableName, stock, reservation.selection.quantity),
        putNew(commerceTableName, holdItem(reservation)), writeReceipt(key, receipt),
      ]);
    },
    replaceHold({ now, revision, current, updated, oldStock, newStock, key, receipt }: ReplaceHold) {
      const previous = current.selection;
      const next = updated.selection;
      const sameStock = previous.offerId === next.offerId && previous.offerVersion === next.offerVersion;
      const changes = sameStock ? [stockUpdate(commerceTableName, newStock, next.quantity - previous.quantity)]
        : [stockUpdate(commerceTableName, oldStock, -previous.quantity), stockUpdate(commerceTableName, newStock, next.quantity)];
      return commitReservationWrite(client, [
        saleCheck(current, revision), ...changes,
        { Put: {
          TableName: commerceTableName, Item: holdItem(updated),
          ConditionExpression: '#kind = :kind AND #reservation = :current'
            + ' AND #reservation.#state = :active AND #reservation.#cutoffAt > :now',
          ExpressionAttributeNames: {
            '#kind': 'kind', '#reservation': 'reservation', '#state': 'state', '#cutoffAt': 'cutoffAt',
          },
          ExpressionAttributeValues: { ':kind': 'HOLD', ':current': current, ':active': 'ACTIVE', ':now': now },
        } },
        writeReceipt(key, receipt),
      ]);
    },
  };
}
