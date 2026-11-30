import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CreateOrder, OrderReceipt, OrderRequestKey, PersistentOrder, PersistentOrderStore } from '@eps/core/commerce/application/persistent-orders';
import type { Reservation } from '@eps/core/commerce/domain/models';
import type { Key } from './catalog-items.ts';
import { catalogClient } from './catalog-read.ts';
import { commitReservationWrite, holdKey } from './reservations.ts';

const absent = { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };

export const orderKey = (id: string): Key => ({ pk: `ORDER#${id}`, sk: 'CURRENT' });
export const paymentAttemptKey = (orderId: string, attemptId: string): Key => ({ pk: `ORDER#${orderId}`, sk: `ATTEMPT#${attemptId}` });

function receiptKey({ sessionId, idempotencyKey }: OrderRequestKey): Key {
  return { pk: `ORDER_RECEIPT#${sessionId}`, sk: `CREATE#${idempotencyKey}` };
}

export function createDynamoOrderStore({ commerceTableName: TableName, client = catalogClient(), retentionSeconds }: {
  commerceTableName: string; client?: DynamoDBDocumentClient; retentionSeconds?: number;
}): PersistentOrderStore {
  if (!TableName.trim()) throw new Error('A DynamoDB commerce table is required');
  if (retentionSeconds !== undefined && (!Number.isSafeInteger(retentionSeconds) || retentionSeconds <= 0)) {
    throw new Error('Order retention must be a positive interval in seconds');
  }

  function retention(orderExpiresAt: number) {
    return retentionSeconds === undefined ? {} : { ttlAt: Math.ceil(orderExpiresAt / 1000) + retentionSeconds };
  }

  async function read<T>(Key: Key): Promise<T | undefined> {
    const { Item } = await client.send(new GetCommand({ TableName, Key, ConsistentRead: true }));
    return Item as T | undefined;
  }

  function putReceipt(key: OrderRequestKey, receipt: OrderReceipt, expiresAt: number) {
    return { Put: { TableName, Item: { ...receiptKey(key), kind: 'ORDER_RECEIPT', ...receipt, ...retention(expiresAt) }, ...absent } };
  }

  return {
    async readReservation(id) {
      const item = await read<{ kind: string; reservation?: Reservation }>(holdKey(id));
      if (item?.kind === 'HOLD' && item.reservation?.id === id) return item.reservation;
    },
    async readOrder(id) {
      const item = await read<{ kind: string; order?: PersistentOrder }>(orderKey(id));
      if (item?.kind === 'ORDER' && item.order?.id === id) return item.order;
    },
    async readReceipt(key) {
      const item = await read<{ kind: string } & OrderReceipt>(receiptKey(key));
      if (item?.kind === 'ORDER_RECEIPT') return { fingerprint: item.fingerprint, orderId: item.orderId };
    },
    saveReceipt(key, receipt, orderExpiresAt) {
      return commitReservationWrite(client, [putReceipt(key, receipt, orderExpiresAt)]);
    },
    createOrder({ now, reservation, order, attempt, key, receipt }: CreateOrder) {
      const attached = { ...reservation, orderId: order.id, version: reservation.version + 1 };
      const expiry = retention(order.expiresAt);
      return commitReservationWrite(client, [
        { Update: {
          TableName, Key: holdKey(reservation.id), UpdateExpression: 'SET #hold = :attached',
          ConditionExpression: '#kind = :hold AND #hold = :current AND #hold.#state = :active AND #hold.#session = :session'
            + ' AND attribute_not_exists(#hold.#orderId) AND #hold.#expires > :now AND #due = :cutoff AND #due > :now',
          ExpressionAttributeNames: {
            '#kind': 'kind', '#hold': 'reservation', '#state': 'state', '#session': 'sessionId',
            '#orderId': 'orderId', '#expires': 'expiresAt', '#due': 'holdDueAt',
          },
          ExpressionAttributeValues: {
            ':hold': 'HOLD', ':current': reservation, ':attached': attached, ':active': 'ACTIVE',
            ':session': key.sessionId, ':cutoff': reservation.cutoffAt, ':now': now,
          },
        } },
        { Put: { TableName, Item: { ...orderKey(order.id), kind: 'ORDER', order, ...expiry }, ...absent } },
        { Put: { TableName, Item: { ...paymentAttemptKey(order.id, attempt.id), kind: 'PAYMENT_ATTEMPT', attempt, ...expiry }, ...absent } },
        putReceipt(key, receipt, order.expiresAt),
      ]);
    },
  };
}
