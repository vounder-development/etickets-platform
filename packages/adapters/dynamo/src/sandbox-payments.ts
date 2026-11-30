import { GetCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { ObserveSandboxPayment, SandboxObservation, SandboxPayment, SandboxPaymentStore } from '@eps/core/commerce/application/sandbox-payments';
import type { PersistentOrder } from '@eps/core/commerce/application/persistent-orders';
import type { Reservation } from '@eps/core/commerce/domain/models';
import type { Ticket } from '@eps/core/fulfillment/domain/ticket';
import type { Key } from './catalog-items.ts';
import { catalogClient } from './catalog-read.ts';
import { createDynamoOrderStore, orderKey, prototypeBuyerOrder } from './orders.ts';
import { accessMailWrite } from './purchase-access.ts';
import { commitReservationWrite, holdKey, readReservationStock, sellHeldStock } from './reservations.ts';
import { putTicketCredential, ticketKey } from './ticket-credentials.ts';

type Write = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
const absent = { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };
const paymentKey = (id: string): Key => ({ pk: `NETOPIA#${id}`, sk: 'CURRENT' });
const observationKey = (id: string, observation: string): Key => ({ ...paymentKey(id), sk: `OBS#${observation}` });
const refundKey = (id: string): Key => ({ ...paymentKey(id), sk: 'REFUND' });
const retryKey = (orderId: string, requestId: string): Key => ({ ...orderKey(orderId), sk: `PAYMENT_RETRY#${requestId}` });

export function createDynamoSandboxPaymentStore({ commerceTableName: TableName, client = catalogClient(), tenantId, retentionSeconds, notifyOnCapture }: {
  commerceTableName: string; client?: DynamoDBDocumentClient; tenantId?: string; retentionSeconds?: number; notifyOnCapture?: boolean;
}): SandboxPaymentStore {
  const orders = createDynamoOrderStore({ commerceTableName: TableName, client, tenantId, retentionSeconds });
  const commit = (writes: Write[]) => commitReservationWrite(client, writes);
  const retention = (payment: Pick<SandboxPayment, 'reservationCutoff'>) => retentionSeconds === undefined ? {}
    : { ttlAt: Math.ceil(payment.reservationCutoff / 1000) + retentionSeconds };

  async function read<T>(Key: Key): Promise<T | undefined> {
    const { Item } = await client.send(new GetCommand({ TableName, Key, ConsistentRead: true }));
    return Item as T | undefined;
  }

  function paymentWrite(payment: SandboxPayment, previous?: SandboxPayment): Write {
    return { Put: {
      TableName, Item: { ...paymentKey(payment.attemptId), kind: 'NETOPIA_SANDBOX', payment, ...retention(payment) },
      ...(previous ? {
        ConditionExpression: '#kind = :kind AND #payment = :previous',
        ExpressionAttributeNames: { '#kind': 'kind', '#payment': 'payment' },
        ExpressionAttributeValues: { ':kind': 'NETOPIA_SANDBOX', ':previous': previous },
      } : absent),
    } };
  }

  function holdGuard(reservation: Reservation, now: number) {
    return {
      TableName, Key: holdKey(reservation.id),
      ConditionExpression: '#kind = :kind AND #hold = :current AND #hold.#state = :active'
        + ' AND #hold.#owner = :orderId AND #hold.#expires > :now AND #due = :cutoff AND #due > :now',
      ExpressionAttributeNames: { '#kind': 'kind', '#hold': 'reservation', '#state': 'state', '#owner': 'orderId',
        '#expires': 'expiresAt', '#due': 'holdDueAt' },
      ExpressionAttributeValues: { ':kind': 'HOLD', ':current': reservation, ':active': 'ACTIVE', ':orderId': reservation.orderId,
        ':cutoff': reservation.cutoffAt, ':now': now },
    };
  }

  function orderGuard(order: PersistentOrder) {
    return { TableName, Key: orderKey(order.id), ConditionExpression: '#kind = :kind AND #order.#attempt = :attempt',
      ExpressionAttributeNames: { '#kind': 'kind', '#order': 'order', '#attempt': 'attemptId' },
      ExpressionAttributeValues: { ':kind': 'ORDER', ':attempt': order.attemptId } };
  }

  function retryWrite(order: PersistentOrder, requestId: string, previousAttemptId: string, attemptId: string): Write {
    return { Put: { TableName, Item: { ...retryKey(order.id, requestId), kind: 'NETOPIA_SANDBOX_RETRY',
      previousAttemptId, attemptId, ...retention({ reservationCutoff: order.expiresAt }) }, ...absent } };
  }

  function captureWrites({ order, reservation, stock, tickets }: NonNullable<ObserveSandboxPayment['settlement']>, now: number,
    expires: ReturnType<typeof retention>): Write[] {
    const guard = holdGuard(reservation, now);
    const confirmationAction = reservation.policy.assignmentRequired ? 'ASSIGN_ATTENDEE'
      : reservation.policy.onlineCheckInRequired ? 'CHECK_IN' : 'VIEW_TICKETS';
    return [
      { Update: { ...guard, UpdateExpression: 'SET #hold = :sold REMOVE #due, #shard',
        ExpressionAttributeNames: { ...guard.ExpressionAttributeNames, '#shard': 'holdShard' },
        ExpressionAttributeValues: { ...guard.ExpressionAttributeValues,
          ':sold': { ...reservation, state: 'SOLD', version: reservation.version + 1 } },
      } },
      sellHeldStock(TableName, stock, reservation.selection.quantity),
      ...(tenantId ? [{ Put: { TableName, Item: prototypeBuyerOrder(order, expires) } }] : []),
      ...(notifyOnCapture ? [accessMailWrite(TableName, {
        id: `capture-${order.id}`, purpose: 'ORDER_ACCESS', resourceId: order.id, recipient: order.buyer.email,
        reference: order.reference, createdAt: now, expiresAt: now + 86_400_000, confirmation: true, confirmationAction,
      })] : []),
      ...tickets.flatMap(ticket => [{ Put: { TableName, Item: { ...ticketKey(ticket.id), kind: 'SANDBOX_TICKET', ticket, ...expires }, ...absent } },
        putTicketCredential(TableName, ticket, expires.ttlAt)]),
    ];
  }

  return {
    readOrder: orders.readOrder,
    readReservation: orders.readReservation,
    readStock: key => readReservationStock(client, TableName, key),
    async readPayment(attemptId) {
      const record = await read<{ kind: string; payment?: SandboxPayment }>(paymentKey(attemptId));
      if (record?.kind === 'NETOPIA_SANDBOX' && record.payment?.attemptId === attemptId) return record.payment;
    },
    async readObservation(attemptId, observationId) {
      const record = await read<{ kind: string; observation?: SandboxObservation }>(observationKey(attemptId, observationId));
      if (record?.kind === 'NETOPIA_SANDBOX_OBSERVATION' && record.observation?.externalOrderId === attemptId &&
        record.observation.observationId === observationId) return record.observation;
    },
    async readTicket(id) {
      const record = await read<{ kind: string; ticket?: Ticket }>(ticketKey(id));
      if (record?.kind === 'SANDBOX_TICKET' && record.ticket?.id === id) return record.ticket;
    },
    beginPayment(payment, reservation) {
      if (reservation.orderId !== payment.orderId || payment.state !== 'SENT') throw new Error('Invalid NETOPIA sandbox transmission');
      return commit([{ ConditionCheck: holdGuard(reservation, payment.sentAt) }, paymentWrite(payment)]);
    },
    async readRetry(orderId, requestId) {
      const item = await read<{ kind: string; previousAttemptId: string }>(retryKey(orderId, requestId));
      if (item?.kind === 'NETOPIA_SANDBOX_RETRY') return item.previousAttemptId;
    },
    beginRetry({ order, reservation, previous, payment, requestId }) {
      if (order.attemptId !== previous.attemptId || previous.orderId !== order.id || previous.state !== 'DECLINED' ||
          payment.orderId !== order.id || payment.state !== 'SENT') throw new Error('Invalid NETOPIA sandbox retry');
      const guard = orderGuard(order);
      return commit([
        { ConditionCheck: holdGuard(reservation, payment.sentAt) },
        { ConditionCheck: { TableName, Key: paymentKey(previous.attemptId), ConditionExpression: '#payment = :previous',
          ExpressionAttributeNames: { '#payment': 'payment' }, ExpressionAttributeValues: { ':previous': previous } } },
        { Update: { ...guard, UpdateExpression: 'SET #order.#attempt = :next',
          ExpressionAttributeValues: { ...guard.ExpressionAttributeValues, ':next': payment.attemptId } } },
        paymentWrite(payment),
        retryWrite(order, requestId, previous.attemptId, payment.attemptId),
      ]);
    },
    rememberRetry(order, requestId, previousAttemptId) {
      return commit([retryWrite(order, requestId, previousAttemptId, order.attemptId)]);
    },
    updatePayment(current, updated) {
      return commit([paymentWrite(updated, current)]);
    },
    recordObservation({ current, updated, observation, now, captureOrder, settlement, refundReason }) {
      const expires = retention(current);
      return commit([
        paymentWrite(updated, current),
        { Put: { TableName, Item: { ...observationKey(current.attemptId, observation.observationId),
          kind: 'NETOPIA_SANDBOX_OBSERVATION', observation, recordedAt: now, ...expires }, ...absent } },
        ...(captureOrder ? [{ ConditionCheck: orderGuard(captureOrder) }] : []),
        ...(settlement ? captureWrites(settlement, now, expires) : []),
        ...(refundReason ? [{ Put: { TableName, Item: { ...refundKey(current.attemptId), kind: 'NETOPIA_SANDBOX_REFUND_INTENT',
          reason: refundReason, attemptId: current.attemptId, orderId: current.orderId, providerId: observation.providerId,
          amountMinor: current.amountMinor, currency: current.currency, recordedAt: now }, ...absent } }] : []),
      ]);
    },
  };
}
