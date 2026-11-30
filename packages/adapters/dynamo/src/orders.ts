import { createHash } from 'node:crypto';
import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CreateOrder, OrderReceipt, OrderRequestKey, PersistentOrder, PersistentOrderStore } from '@eps/core/commerce/application/persistent-orders';
import type { Reservation } from '@eps/core/commerce/domain/models';
import type { Ticket } from '@eps/core/fulfillment/domain/ticket';
import type { Key } from './catalog-items.ts';
import { catalogClient } from './catalog-read.ts';
import { commitReservationWrite, holdKey, readReservationStock, sellHeldStock } from './reservations.ts';
import { putTicketCredential, ticketKey } from './ticket-credentials.ts';

const absent = { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };

export const orderKey = (id: string): Key => ({ pk: `ORDER#${id}`, sk: 'CURRENT' });
export const paymentAttemptKey = (orderId: string, attemptId: string): Key => ({ pk: `ORDER#${orderId}`, sk: `ATTEMPT#${attemptId}` });
export const prototypeTicketKey = ticketKey;
const buyerKey = (email: string) => `BUYER#${createHash('sha256').update(email).digest('hex')}`;

export function prototypeBuyerOrder(order: PersistentOrder, retention: { ttlAt?: number }) {
  return { pk: buyerKey(order.buyer.email), sk: `ORDER#${String(order.createdAt).padStart(13, '0')}#${order.id}`,
    kind: 'BUYER_ORDER', orderId: order.id, ...retention };
}

export async function listPrototypeBuyerOrderIds(TableName: string, email: string, client = catalogClient()) {
  const orderIds: string[] = [];
  let cursor: Record<string, unknown> | undefined;
  do {
    const result = await client.send(new QueryCommand({
      TableName, ConsistentRead: true, ScanIndexForward: false, ExclusiveStartKey: cursor,
      KeyConditionExpression: 'pk = :buyer AND begins_with(sk, :order)',
      ExpressionAttributeValues: { ':buyer': buyerKey(email), ':order': 'ORDER#' },
      ProjectionExpression: 'orderId',
    }));
    for (const item of result.Items ?? []) if (typeof item.orderId === 'string') orderIds.push(item.orderId);
    cursor = result.LastEvaluatedKey;
  } while (cursor);
  return orderIds;
}

function receiptKey({ sessionId, idempotencyKey }: OrderRequestKey): Key {
  return { pk: `ORDER_RECEIPT#${sessionId}`, sk: `CREATE#${idempotencyKey}` };
}

export function createDynamoOrderStore({ commerceTableName: TableName, client = catalogClient(), retentionSeconds, prototypeTenantId, tenantId }: {
  commerceTableName: string; client?: DynamoDBDocumentClient; retentionSeconds?: number; prototypeTenantId?: string; tenantId?: string;
}): PersistentOrderStore {
  if (!TableName.trim()) throw new Error('A DynamoDB commerce table is required');
  if (prototypeTenantId !== undefined && !prototypeTenantId.trim()) throw new Error('A prototype tenant is required');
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
    ...(prototypeTenantId ? { prototype: {
      tenantId: prototypeTenantId,
      readStock: key => readReservationStock(client, TableName, key),
      async readTicket(id) {
        const item = await read<{ kind: string; tenantId: string; ticket?: Ticket }>(prototypeTicketKey(id));
        if (item?.kind === 'PROTOTYPE_TICKET' && item.tenantId === prototypeTenantId && item.ticket?.id === id) return item.ticket;
      },
    } } : {}),
    async readReservation(id) {
      const item = await read<{ kind: string; reservation?: Reservation }>(holdKey(id));
      if (item?.kind === 'HOLD' && item.reservation?.id === id && (!tenantId || item.reservation.tenantId === tenantId)) return item.reservation;
    },
    async readOrder(id) {
      const item = await read<{ kind: string; order?: PersistentOrder }>(orderKey(id));
      if (item?.kind === 'ORDER' && item.order?.id === id && (!tenantId || item.order.tenantId === tenantId)) return item.order;
    },
    async readReceipt(key) {
      const item = await read<{ kind: string } & OrderReceipt>(receiptKey(key));
      if (item?.kind === 'ORDER_RECEIPT') return { fingerprint: item.fingerprint, orderId: item.orderId };
    },
    saveReceipt(key, receipt, orderExpiresAt) {
      return commitReservationWrite(client, [putReceipt(key, receipt, orderExpiresAt)]);
    },
    createOrder({ now, reservation, order, attempt, key, receipt, settlement }: CreateOrder) {
      if (tenantId && (reservation.tenantId !== tenantId || order.tenantId !== tenantId)) throw new Error('Invalid order tenant');
      if (settlement) {
        const { stock, tickets } = settlement;
        const { offerId, offerVersion, quantity } = reservation.selection;
        if (reservation.tenantId !== prototypeTenantId || order.tenantId !== prototypeTenantId || stock.tenantId !== prototypeTenantId
          || stock.eventId !== reservation.eventId || stock.offerId !== offerId || stock.offerVersion !== offerVersion
          || order.status !== 'TICKETS_READY' || attempt.status !== 'CAPTURED' || attempt.method !== 'PROTOTYPE'
          || tickets.length !== quantity || order.ticketIds.length !== quantity
          || tickets.some((ticket, index) => ticket.orderId !== order.id || ticket.id !== order.ticketIds[index])) {
          throw new Error('Invalid prototype order settlement');
        }
      } else if (prototypeTenantId || order.status !== 'PAYMENT_STARTING' || attempt.status !== 'PAYMENT_STARTING') {
        throw new Error('Invalid pending order write');
      }
      const attached = {
        ...reservation, orderId: order.id, version: reservation.version + 1, state: settlement ? 'SOLD' : 'ACTIVE',
      };
      const expiry = retention(order.expiresAt);
      return commitReservationWrite(client, [
        { Update: {
          TableName, Key: holdKey(reservation.id),
          UpdateExpression: `SET #hold = :attached${settlement ? ' REMOVE #shard, #due' : ''}`,
          ConditionExpression: '#kind = :hold AND #hold = :current AND #hold.#state = :active AND #hold.#session = :session'
            + ' AND attribute_not_exists(#hold.#orderId) AND #hold.#expires > :now AND #due = :cutoff AND #due > :now',
          ExpressionAttributeNames: {
            '#kind': 'kind', '#hold': 'reservation', '#state': 'state', '#session': 'sessionId',
            '#orderId': 'orderId', '#expires': 'expiresAt', '#due': 'holdDueAt',
            ...(settlement ? { '#shard': 'holdShard' } : {}),
          },
          ExpressionAttributeValues: {
            ':hold': 'HOLD', ':current': reservation, ':attached': attached, ':active': 'ACTIVE',
            ':session': key.sessionId, ':cutoff': reservation.cutoffAt, ':now': now,
          },
        } },
        { Put: { TableName, Item: { ...orderKey(order.id), kind: 'ORDER', order, ...expiry }, ...absent } },
        { Put: { TableName, Item: { ...paymentAttemptKey(order.id, attempt.id), kind: 'PAYMENT_ATTEMPT', attempt, ...expiry }, ...absent } },
        putReceipt(key, receipt, order.expiresAt),
        ...(settlement ? [
          sellHeldStock(TableName, settlement.stock, settlement.tickets.length),
          { Put: { TableName, Item: prototypeBuyerOrder(order, expiry) } },
          ...settlement.tickets.flatMap(ticket => [{ Put: { TableName, Item: {
            ...prototypeTicketKey(ticket.id), kind: 'PROTOTYPE_TICKET', tenantId: order.tenantId, ticket, ...expiry,
          }, ...absent } }, putTicketCredential(TableName, ticket, expiry.ttlAt)]),
        ] : []),
      ]);
    },
  };
}
