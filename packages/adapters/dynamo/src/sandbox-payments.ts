import { GetCommand, QueryCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { sandboxStatusDue } from '@eps/core/commerce/application/sandbox-payments';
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
const fulfillmentKey = (id: string): Key => ({ pk: `TICKET_WORK#${id}`, sk: 'CURRENT' });
const confirmationMailId = (orderId: string) => `capture-${orderId}`;
const retryKey = (orderId: string, requestId: string): Key => ({ ...orderKey(orderId), sk: `PAYMENT_RETRY#${requestId}` });
type Fulfillment = Pick<NonNullable<ObserveSandboxPayment['settlement']>, 'order' | 'tickets'> & { capturedAt: number };
type Work = 'PAYMENT' | 'TICKETS';

export function createDynamoSandboxPaymentStore({ commerceTableName: TableName, client = catalogClient(), tenantId, retentionSeconds,
  notifyOnCapture, indexBuyerOrders = Boolean(tenantId), workIndex }: {
  commerceTableName: string; client?: DynamoDBDocumentClient; tenantId?: string; retentionSeconds?: number; notifyOnCapture?: boolean;
  indexBuyerOrders?: boolean; workIndex?: string;
}) {
  const orders = createDynamoOrderStore({ commerceTableName: TableName, client, tenantId, retentionSeconds });
  const commit = (writes: Write[]) => commitReservationWrite(client, writes);
  const retention = (payment: Pick<SandboxPayment, 'reservationCutoff'>) => retentionSeconds === undefined ? {}
    : { ttlAt: Math.ceil(payment.reservationCutoff / 1000) + retentionSeconds };

  async function read<T>(Key: Key): Promise<T | undefined> {
    const { Item } = await client.send(new GetCommand({ TableName, Key, ConsistentRead: true }));
    return Item as T | undefined;
  }

  function paymentWrite(payment: SandboxPayment, previous?: SandboxPayment): Write {
    const due = !workIndex || !payment.workerManaged ? {} : sandboxStatusDue(payment)
      ? { holdShard: 'WORK#PAYMENT', holdDueAt: payment.nextStatusAt }
      : payment.state === 'SENT' ? { holdShard: 'WORK#AMBIGUOUS', holdDueAt: payment.sentAt } : {};
    return { Put: {
      TableName, Item: { ...paymentKey(payment.attemptId), kind: 'NETOPIA_SANDBOX', payment, ...retention(payment), ...due },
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
    expires: ReturnType<typeof retention>, deferred: boolean): Write[] {
    const guard = holdGuard(reservation, now);
    return [
      { Update: { ...guard, UpdateExpression: 'SET #hold = :sold REMOVE #due, #shard',
        ExpressionAttributeNames: { ...guard.ExpressionAttributeNames, '#shard': 'holdShard' },
        ExpressionAttributeValues: { ...guard.ExpressionAttributeValues,
          ':sold': { ...reservation, state: 'SOLD', version: reservation.version + 1 } },
      } },
      sellHeldStock(TableName, stock, reservation.selection.quantity),
      ...(indexBuyerOrders ? [{ Put: { TableName, Item: prototypeBuyerOrder(order, expires) } }] : []),
      ...(deferred ? [{ Put: { TableName, Item: { ...fulfillmentKey(order.attemptId), kind: 'TICKET_FULFILLMENT',
        fulfillment: { order, tickets, capturedAt: now } satisfies Fulfillment, holdShard: 'WORK#TICKETS', holdDueAt: now }, ...absent } }]
        : ticketWrites(order, tickets, now, expires)),
    ];
  }

  function ticketWrites(order: PersistentOrder, tickets: Ticket[], now: number, expires: ReturnType<typeof retention>): Write[] {
    const policy = tickets[0].policy;
    const confirmationAction = policy.assignmentRequired ? 'ASSIGN_ATTENDEE'
      : policy.onlineCheckInRequired ? 'CHECK_IN' : 'VIEW_TICKETS';
    return [
      ...(notifyOnCapture ? [accessMailWrite(TableName, {
        id: confirmationMailId(order.id), purpose: 'ORDER_ACCESS', resourceId: order.id, recipient: order.buyer.email,
        reference: order.reference, createdAt: now, expiresAt: now + 86_400_000, confirmation: true, confirmationAction,
      })] : []),
      ...tickets.flatMap(ticket => [{ Put: { TableName, Item: { ...ticketKey(ticket.id), kind: 'SANDBOX_TICKET', ticket, ...expires }, ...absent } },
        putTicketCredential(TableName, ticket, expires.ttlAt)]),
    ];
  }

  const store = {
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
        ...(settlement ? captureWrites(settlement, now, expires, Boolean(updated.fulfillmentPending)) : []),
        ...(refundReason ? [{ Put: { TableName, Item: { ...refundKey(current.attemptId), kind: 'NETOPIA_SANDBOX_REFUND_INTENT',
          reason: refundReason, attemptId: current.attemptId, orderId: current.orderId, providerId: observation.providerId,
          amountMinor: current.amountMinor, currency: current.currency, recordedAt: now }, ...absent } }] : []),
      ]);
    },
    claimRefund(attemptId, { providerId, amountMinor, now }) {
      return commit([
        { ConditionCheck: { TableName, Key: paymentKey(attemptId),
          ConditionExpression: '#kind = :kind AND #payment.#state = :state AND #payment.#provider = :provider AND #payment.#amount = :amount',
          ExpressionAttributeNames: { '#kind': 'kind', '#payment': 'payment', '#state': 'state', '#provider': 'providerId', '#amount': 'amountMinor' },
          ExpressionAttributeValues: { ':kind': 'NETOPIA_SANDBOX', ':state': 'REFUND_PENDING', ':provider': providerId, ':amount': amountMinor },
        } },
        { Update: { TableName, Key: refundKey(attemptId), UpdateExpression: 'SET #sent = :now',
          ConditionExpression: '#kind = :kind AND #provider = :provider AND #amount = :amount AND attribute_not_exists(#sent)',
          ExpressionAttributeNames: { '#kind': 'kind', '#provider': 'providerId', '#amount': 'amountMinor', '#sent': 'sentAt' },
          ExpressionAttributeValues: { ':kind': 'NETOPIA_SANDBOX_REFUND_INTENT', ':provider': providerId, ':amount': amountMinor, ':now': now },
        } },
      ]);
    },
  } satisfies SandboxPaymentStore;

  return {
    ...store,
    async findDueWork(work: Work, now: number) {
      if (!workIndex) throw new Error('A commerce work index is required');
      const { Items = [] } = await client.send(new QueryCommand({
        TableName, IndexName: workIndex, Limit: 16,
        KeyConditionExpression: '#shard = :shard AND #due <= :now',
        ExpressionAttributeNames: { '#shard': 'holdShard', '#due': 'holdDueAt' },
        ExpressionAttributeValues: { ':shard': `WORK#${work}`, ':now': now },
      }));
      const prefix = work === 'PAYMENT' ? 'NETOPIA#' : 'TICKET_WORK#';
      return Items.flatMap(item => typeof item.pk === 'string' && item.pk.startsWith(prefix) && item.sk === 'CURRENT'
        ? [item.pk.slice(prefix.length)] : []);
    },
    async fulfill(attemptId: string, now: number) {
      const key = fulfillmentKey(attemptId);
      const [job, payment] = await Promise.all([read<{ kind: string; fulfillment: Fulfillment }>(key), store.readPayment(attemptId)]);
      if (job?.kind !== 'TICKET_FULFILLMENT' || !payment?.fulfillmentPending) return false;
      const { order, tickets } = job.fulfillment;
      if (order.attemptId !== attemptId || order.id !== payment.orderId || tickets.length !== order.selection.quantity
        || tickets.some((ticket, index) => ticket.id !== payment.ticketIds?.[index] || ticket.orderId !== order.id)) {
        throw new Error('Ticket fulfillment correlation failed');
      }
      const { fulfillmentPending: _pending, ...completed } = payment;
      const issued = payment.state === 'CAPTURED';
      const saved = await commit([
        paymentWrite(completed, payment),
        { Delete: { TableName, Key: key, ConditionExpression: '#kind = :job', ExpressionAttributeNames: { '#kind': 'kind' },
          ExpressionAttributeValues: { ':job': 'TICKET_FULFILLMENT' } } },
        ...(issued ? ticketWrites(order, tickets, now, retention(payment)) : []),
      ]);
      return saved ? { mailId: issued && notifyOnCapture ? confirmationMailId(order.id) : undefined } : false;
    },
  };
}
