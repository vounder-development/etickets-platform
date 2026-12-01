import { createHash, randomBytes } from 'node:crypto';
import { hasCurrentHolderGrant, ticketSummary, ticketView, type Ticket } from '../../fulfillment/domain/ticket.ts';
import type { Buyer, Reservation } from '../domain/models.ts';
import { conflict, invalid, notFound, type Actor } from '../domain/ticketing.ts';
import type { createPersistentOrders, PersistentOrder, StartOrderInput } from './persistent-orders.ts';
import type { OfferStockKey, ReservationStock } from './persistent-reservations.ts';

export type SandboxObservation = Readonly<{
  observationId: string;
  externalOrderId: string;
  providerId: string;
  amountMinor: number;
  currency: string;
  status: 'PENDING' | 'AUTHORIZED' | 'CAPTURED' | 'DECLINED' | 'REFUNDED';
}>;

export interface SandboxGateway {
  start(input: { externalOrderId: string; amountMinor: number; currency: 'RON'; buyer: Buyer; description: string;
    redirectUrl: string }): Promise<{ providerId: string; paymentUrl: string }>;
  status?(input: { externalOrderId: string; providerId: string }): Promise<SandboxObservation>;
  credit?(input: { providerId: string; amountMinor: number }): Promise<void>;
}

export type SandboxPayment = Readonly<{
  attemptId: string;
  orderId: string;
  amountMinor: number;
  currency: 'RON';
  state: 'SENT' | 'READY' | 'AUTHORIZED' | 'DECLINED' | 'CAPTURED' | 'REFUND_PENDING' | 'REFUNDED';
  sentAt: number;
  reservationCutoff: number;
  nextStatusAt: number;
  providerId?: string;
  paymentUrl?: string;
  ticketIds?: readonly string[];
  workerManaged?: true;
  fulfillmentPending?: true;
  authorizationChecks?: number;
}>;

export type WakeSandboxWork = (work: 'PAYMENT' | 'TICKETS', attemptId: string, dueAt: number) => Promise<void>;

export type ObserveSandboxPayment = {
  current: SandboxPayment;
  updated: SandboxPayment;
  observation: SandboxObservation;
  now: number;
  captureOrder?: PersistentOrder;
  settlement?: { order: PersistentOrder; reservation: Reservation; stock: ReservationStock; tickets: Ticket[] };
  refundReason?: 'CAPTURED_AFTER_EXPIRY' | 'CAPTURED_SUPERSEDED_ATTEMPT';
};

export type SandboxRetry = {
  order: PersistentOrder;
  reservation: Reservation;
  previous: SandboxPayment;
  payment: SandboxPayment;
  requestId: string;
};

export interface SandboxPaymentStore {
  readOrder(orderId: string): Promise<PersistentOrder | undefined>;
  readReservation(id: string): Promise<Reservation | undefined>;
  readStock(key: OfferStockKey): Promise<ReservationStock | undefined>;
  readPayment(attemptId: string): Promise<SandboxPayment | undefined>;
  readObservation(attemptId: string, observationId: string): Promise<SandboxObservation | undefined>;
  readTicket(id: string): Promise<Ticket | undefined>;
  beginPayment(payment: SandboxPayment, reservation: Reservation): Promise<boolean>;
  readRetry(orderId: string, requestId: string): Promise<string | undefined>;
  beginRetry(input: SandboxRetry): Promise<boolean>;
  rememberRetry(order: PersistentOrder, requestId: string, previousAttemptId: string): Promise<boolean>;
  updatePayment(current: SandboxPayment, updated: SandboxPayment): Promise<boolean>;
  recordObservation(input: ObserveSandboxPayment): Promise<boolean>;
  claimRefund?(attemptId: string, input: { providerId: string; amountMinor: number; now: number }): Promise<boolean>;
}

const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const pollInterval = 15_000;
const authorizedPollInterval = 3_000;
const authorizationFollowUps = [5_000, 10_000];
const maxWrites = 5;
const observedTerminal = new Set(['DECLINED', 'CAPTURED', 'REFUNDED']);
export const sandboxStatusDue = (payment: SandboxPayment) => payment.providerId && !observedTerminal.has(payment.state);
const canManagePending = (actor: Actor, order: PersistentOrder) =>
  order.sessionId === actor.sessionId || actor.orderGrant === order.id ||
  Boolean(actor.customerId && actor.customerId === order.customerId && actor.verifiedEmail === order.buyer.email);

function activeHold(order: PersistentOrder, reservation: Reservation | undefined, now: number): reservation is Reservation {
  return Boolean(reservation && reservation.orderId === order.id && reservation.sessionId === order.sessionId &&
    reservation.eventId === order.eventId && reservation.tenantId === order.tenantId &&
    reservation.state === 'ACTIVE' && order.expiresAt > now && reservation.expiresAt > now && reservation.cutoffAt > now);
}

function checkoutUrl(value: string) {
  const url = new URL(value);
  if (url.origin !== 'https://secure-sandbox.netopia-payments.com' || url.pathname !== '/ui/card' || url.username || url.password) {
    throw new Error('Invalid NETOPIA sandbox payment URL');
  }
  return url.href;
}

export function createSandboxPayments({ orders, store, gateway, clock, id, redirectUrl, workers = false, wakeWork }: {
  orders: ReturnType<typeof createPersistentOrders>; store: SandboxPaymentStore; gateway: SandboxGateway;
  clock: () => number; id: () => string; redirectUrl: (orderId: string) => string; workers?: boolean;
  wakeWork?: WakeSandboxWork;
}) {
  async function ownedOrder(actor: Actor, orderId: string) {
    if (!idPattern.test(orderId)) throw notFound();
    const order = await store.readOrder(orderId);
    if (!order || order.paymentMode !== 'NETOPIA_SANDBOX' || order.status !== 'PAYMENT_STARTING') throw notFound();
    if (!canManagePending(actor, order) && (!actor.customerId || actor.verifiedEmail !== order.buyer.email)) throw notFound();
    return order;
  }

  async function view(order: PersistentOrder, payment?: SandboxPayment) {
    const now = clock();
    const base = { orderId: order.id, orderReference: order.reference, eventId: order.eventId, eventTitle: order.eventTitle,
      totalMinor: order.amountMinor, currency: order.currency, quantity: order.selection.quantity, accessType: order.accessType,
      createdAt: new Date(order.createdAt).toISOString() };
    const state = payment?.state;
    if (state === 'CAPTURED') return payment?.fulfillmentPending
      ? { ...base, status: 'TICKETS_ISSUING', paymentStatus: state, nextAction: 'WAIT', nextPollMs: 3000 } as const
      : { ...base, status: 'TICKETS_READY', paymentStatus: state, nextAction: 'VIEW_TICKETS' } as const;
    if (state === 'REFUNDED') return { ...base, status: state, paymentStatus: state, nextAction: 'NONE' } as const;
    if (state === 'REFUND_PENDING') return { ...base, status: state, paymentStatus: 'CAPTURED', nextAction: 'CONTACT_SUPPORT' } as const;
    if (state === 'DECLINED') {
      const reservation = order.expiresAt > now ? await store.readReservation(order.reservationId) : undefined;
      if (activeHold(order, reservation, clock())) return {
        ...base, status: 'PAYMENT_FAILED', paymentStatus: state, nextAction: 'RETRY_PAYMENT', retryAttemptId: order.attemptId,
        reservationExpiresAt: new Date(Math.min(order.expiresAt, reservation.expiresAt, reservation.cutoffAt)).toISOString(),
      } as const;
      return { ...base, status: 'PAYMENT_FAILED', paymentStatus: state, nextAction: 'NONE' } as const;
    }
    if (order.expiresAt <= now) return payment && !payment.providerId
      ? { ...base, status: 'SUPPORT_REVIEW', paymentStatus: 'UNKNOWN', nextAction: 'CONTACT_SUPPORT' } as const
      : { ...base, status: 'EXPIRED', paymentStatus: state ?? 'NOT_STARTED', nextAction: 'NONE' } as const;
    if (state === 'READY' && payment?.paymentUrl) {
      return { ...base, status: 'PAYMENT_READY', paymentStatus: 'PENDING', nextAction: 'REDIRECT', paymentRedirectUrl: payment.paymentUrl } as const;
    }
    return { ...base, status: payment ? 'PAYMENT_VERIFYING' : 'PAYMENT_STARTING', paymentStatus: state ?? 'NOT_STARTED',
      nextAction: 'WAIT', nextPollMs: 2500 } as const;
  }

  async function observe(observation: SandboxObservation) {
    const { externalOrderId, providerId, amountMinor, currency, observationId, status } = observation;
    if (!idPattern.test(externalOrderId) || !idPattern.test(observationId) || !idPattern.test(providerId) || currency !== 'RON' ||
      !Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw invalid('Confirmarea plății este invalidă.');
    for (let tries = 0; tries < maxWrites; tries++) {
      const current = await store.readPayment(externalOrderId);
      if (!current) throw notFound();
      if (current.currency !== currency || current.amountMinor !== amountMinor || (current.providerId && current.providerId !== providerId)) {
        throw conflict('PAYMENT_MISMATCH', 'Confirmarea plății nu corespunde comenzii.');
      }
      const prior = await store.readObservation(externalOrderId, observationId);
      if (prior) {
        if (prior.providerId !== providerId || prior.status !== status || prior.amountMinor !== amountMinor || prior.currency !== currency) {
          throw conflict('PAYMENT_MISMATCH', 'Confirmarea plății nu corespunde comenzii.');
        }
        return;
      }

      let state = current.state;
      let captureOrder: ObserveSandboxPayment['captureOrder'];
      let settlement: ObserveSandboxPayment['settlement'];
      let refundReason: ObserveSandboxPayment['refundReason'];
      if (status === 'CAPTURED' && !['CAPTURED', 'REFUND_PENDING', 'REFUNDED'].includes(state)) {
        const order = await store.readOrder(current.orderId);
        const reservation = order && await store.readReservation(order.reservationId);
        if (!order || !reservation || order.paymentMode !== 'NETOPIA_SANDBOX' || reservation.orderId !== order.id ||
          reservation.sessionId !== order.sessionId || reservation.tenantId !== order.tenantId || reservation.eventId !== order.eventId ||
          order.amountMinor !== amountMinor) throw new Error('Sandbox order and reservation correlation failed');
        captureOrder = order;
        const superseded = order.attemptId !== externalOrderId;
        if (!superseded && activeHold(order, reservation, clock()) && current.reservationCutoff > clock()) {
          const { offerId, offerVersion, quantity } = reservation.selection;
          if (!Number.isInteger(quantity) || quantity < 1 || quantity > 8) throw new Error('Invalid sandbox ticket quantity');
          const stock = await store.readStock({ eventId: order.eventId, offerId, offerVersion });
          if (!stock || stock.tenantId !== order.tenantId) throw new Error('Sandbox inventory correlation failed');
          if (stock.held < quantity) continue;
          if (current.reservationCutoff > clock()) {
            const tickets: Ticket[] = Array.from({ length: quantity }, (_, index) => ({
              id: id(), index, orderId: order.id, eventId: order.eventId, eventTitle: order.eventTitle, accessType: order.accessType,
              policy: reservation.policy, version: 1, holderVersion: 1,
              checkedInOnline: false, voided: false, credential: `EPS-SANDBOX-${randomBytes(32).toString('base64url')}`,
            }));
            settlement = { order, reservation, stock, tickets };
          }
        }
        state = settlement ? 'CAPTURED' : 'REFUND_PENDING';
        if (!settlement) refundReason = superseded ? 'CAPTURED_SUPERSEDED_ATTEMPT' : 'CAPTURED_AFTER_EXPIRY';
      } else if (status === 'REFUNDED') state = 'REFUNDED';
      else if (state === 'SENT' || state === 'READY') {
        if (status === 'AUTHORIZED') state = 'AUTHORIZED';
        if (status === 'DECLINED') state = 'DECLINED';
      }

      const now = clock();
      if (settlement && current.reservationCutoff <= now) continue;
      const nextStatusAt = state === 'AUTHORIZED'
        ? (current.state === 'AUTHORIZED' ? current.nextStatusAt : now + authorizedPollInterval)
        : now + pollInterval;
      const updated: SandboxPayment = { ...current, providerId, state, nextStatusAt,
        ...(workers ? { workerManaged: true } : {}),
        ...(settlement ? { ticketIds: settlement.tickets.map(ticket => ticket.id), ...(workers ? { fulfillmentPending: true } : {}) } : {}) };
      if (await store.recordObservation({ current, updated, observation, now, captureOrder, settlement, refundReason })) {
        if (settlement && updated.fulfillmentPending) await wakeWork?.('TICKETS', externalOrderId, now);
        if (updated.workerManaged && state === 'AUTHORIZED' && current.state !== 'AUTHORIZED') {
          await wakeWork?.('PAYMENT', externalOrderId, nextStatusAt);
        }
        return;
      }
    }
    throw conflict('PAYMENT_BUSY', 'Confirmarea plății nu a fost încă salvată.', true);
  }

  async function reconcile(attemptId: string) {
    const payment = await store.readPayment(attemptId);
    const now = clock();
    if (!gateway.status || !payment?.providerId || !sandboxStatusDue(payment) || payment.nextStatusAt > now) return false;
    const checks = payment.authorizationChecks ?? 0;
    const followUp = wakeWork && payment.workerManaged && payment.state === 'AUTHORIZED'
      ? authorizationFollowUps[checks] : undefined;
    const interval = followUp ?? (payment.workerManaged ? 55_000 : payment.state === 'AUTHORIZED' ? authorizedPollInterval : pollInterval);
    const nextStatusAt = now + interval;
    if (!await store.updatePayment(payment, { ...payment, nextStatusAt,
      ...(followUp ? { authorizationChecks: checks + 1 } : {}),
    })) return false;
    const observation = await gateway.status({ externalOrderId: attemptId, providerId: payment.providerId }).catch(() => undefined);
    if (followUp && observation?.status !== 'CAPTURED' && observation?.status !== 'REFUNDED') {
      await wakeWork?.('PAYMENT', attemptId, nextStatusAt);
    }
    if (!observation) return false;
    if (observation.externalOrderId !== attemptId || observation.providerId !== payment.providerId) return false;
    await observe(observation);
    if (payment.workerManaged && payment.state === 'REFUND_PENDING' && observation.status === 'CAPTURED' && gateway.credit && store.claimRefund) {
      const request = { providerId: payment.providerId, amountMinor: payment.amountMinor };
      if (await store.claimRefund(attemptId, { ...request, now: clock() })) {
        // A claimed credit may have reached NETOPIA even when the response was lost.
        try { await gateway.credit(request); } catch { return false; }
      }
    }
    return true;
  }

  async function getOrder(actor: Actor, orderId: string) {
    const order = await ownedOrder(actor, orderId);
    let payment = await store.readPayment(order.attemptId);
    // A verified account can open a guest purchase once it has issued tickets.
    if (!canManagePending(actor, order) && !payment?.ticketIds?.length) throw notFound();
    if (payment?.providerId && (!workers || !payment.workerManaged) && sandboxStatusDue(payment) && payment.nextStatusAt <= clock()) {
      await reconcile(order.attemptId);
      payment = await store.readPayment(order.attemptId);
    }
    return view(order, payment);
  }

  async function startOrder(actor: Actor, input: StartOrderInput, key: string) {
    const summary = await orders.startOrder(actor, input, key);
    const order = await ownedOrder(actor, summary.orderId);
    const existing = await store.readPayment(order.attemptId);
    if (existing) return view(order, existing);
    const reservation = await store.readReservation(order.reservationId);
    if (!activeHold(order, reservation, clock()) || reservation.sessionId !== actor.sessionId) return view(order);
    if (order.amountMinor <= 0) throw invalid('Suma comenzii nu este validă pentru plată.');
    const now = clock();
    const payment = newPayment(order, order.attemptId, now);
    if (!await store.beginPayment(payment, reservation)) return view(order, await store.readPayment(order.attemptId));
    return launch(order, payment);
  }

  function newPayment(order: PersistentOrder, attemptId: string, now: number): SandboxPayment {
    return { attemptId, orderId: order.id, amountMinor: order.amountMinor, currency: 'RON',
      state: 'SENT', sentAt: now, reservationCutoff: order.expiresAt, nextStatusAt: now + pollInterval,
      ...(workers ? { workerManaged: true } : {}) };
  }

  async function retryPayment(actor: Actor, orderId: string, previousAttemptId: string | undefined, key: string) {
    if (!previousAttemptId || !idPattern.test(previousAttemptId)) throw invalid('Identifică încercarea de plată refuzată.');
    const requestId = createHash('sha256').update(JSON.stringify([actor.customerId ?? actor.sessionId, key])).digest('hex');
    for (let tries = 0; tries < maxWrites; tries++) {
      const order = await ownedOrder(actor, orderId);
      if (!canManagePending(actor, order)) throw notFound();
      const [replay, current] = await Promise.all([store.readRetry(orderId, requestId), store.readPayment(order.attemptId)]);
      if (replay && replay !== previousAttemptId) throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
      if (replay) return view(order, current);
      if (order.attemptId !== previousAttemptId) {
        const previous = await store.readPayment(previousAttemptId);
        if (previous?.orderId === order.id) {
          if (await store.rememberRetry(order, requestId, previousAttemptId)) return view(order, current);
          continue;
        }
      }
      if (!current || current.attemptId !== previousAttemptId || current.state !== 'DECLINED') {
        throw conflict('PAYMENT_NOT_RETRYABLE', 'O nouă plată este disponibilă după confirmarea refuzului.');
      }
      const reservation = await store.readReservation(order.reservationId);
      const now = clock();
      if (!activeHold(order, reservation, now)) throw conflict('RESERVATION_EXPIRED', 'Rezervarea a expirat. Alege din nou biletele.');
      const payment = newPayment(order, id(), now);
      if (await store.beginRetry({ order, reservation, previous: current, payment, requestId })) {
        return launch({ ...order, attemptId: payment.attemptId }, payment);
      }
    }
    throw conflict('PAYMENT_BUSY', 'Starea plății se actualizează. Încearcă din nou.', true);
  }

  async function launch(order: PersistentOrder, payment: SandboxPayment) {
    const { attemptId } = payment;
    let started: Awaited<ReturnType<SandboxGateway['start']>>;
    try {
      started = await gateway.start({ externalOrderId: attemptId, amountMinor: order.amountMinor, currency: 'RON', buyer: order.buyer,
        description: order.eventTitle, redirectUrl: redirectUrl(order.id) });
      if (!idPattern.test(started.providerId)) throw new Error('Invalid NETOPIA transaction ID');
      started = { ...started, paymentUrl: checkoutUrl(started.paymentUrl) };
    } catch {
      // A marked transmission may have reached the processor. Only IPN/status may reconcile it.
      return view(order, await store.readPayment(attemptId));
    }
    for (let tries = 0; tries < maxWrites; tries++) {
      const current = await store.readPayment(attemptId);
      if (!current || current.state !== 'SENT' || (current.providerId && current.providerId !== started.providerId)) return view(order, current);
      const ready: SandboxPayment = { ...current, ...started, state: 'READY' };
      if (await store.updatePayment(current, ready)) return view(order, ready);
    }
    return view(order, await store.readPayment(attemptId));
  }

  async function getOrderTickets(actor: Actor, orderId: string) {
    const order = await ownedOrder(actor, orderId);
    const payment = await store.readPayment(order.attemptId);
    if (!canManagePending(actor, order) && !payment?.ticketIds?.length) throw notFound();
    if (payment?.state !== 'CAPTURED' || payment.fulfillmentPending) return [];
    return Promise.all((payment.ticketIds ?? []).map(async ticketId => {
      const ticket = await store.readTicket(ticketId);
      if (!ticket || ticket.orderId !== orderId) throw new Error('Sandbox ticket correlation failed');
      return { ...ticketSummary(ticket, clock()), orderId };
    }));
  }

  async function ownedTicket(actor: Actor, ticketId: string) {
    if (!idPattern.test(ticketId)) throw notFound();
    const ticket = await store.readTicket(ticketId);
    if (!ticket) throw notFound();
    if (hasCurrentHolderGrant(ticket, actor.ticketGrant)) return ticket;
    const order = await ownedOrder(actor, ticket.orderId);
    const payment = await store.readPayment(order.attemptId);
    if (payment?.state !== 'CAPTURED' || !payment.ticketIds?.includes(ticketId)) throw notFound();
    return ticket;
  }

  async function getTicket(actor: Actor, ticketId: string) {
    const ticket = await ownedTicket(actor, ticketId);
    const asHolder = hasCurrentHolderGrant(ticket, actor.ticketGrant);
    return { ...ticketView(ticket, clock(), asHolder), ...(asHolder ? {} : { orderId: ticket.orderId }) };
  }

  return { startOrder, retryPayment, getOrder, observe, reconcile, getOrderTickets, getTicket, ownedTicket };
}
