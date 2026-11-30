import { randomBytes } from 'node:crypto';
import { ticketSummary, ticketView, type Ticket } from '../../fulfillment/domain/ticket.ts';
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
}>;

export type ObserveSandboxPayment = {
  current: SandboxPayment;
  updated: SandboxPayment;
  observation: SandboxObservation;
  now: number;
  settlement?: { order: PersistentOrder; reservation: Reservation; stock: ReservationStock; tickets: Ticket[] };
  refundReason?: 'CAPTURED_AFTER_EXPIRY';
};

export interface SandboxPaymentStore {
  readOrder(orderId: string): Promise<PersistentOrder | undefined>;
  readReservation(id: string): Promise<Reservation | undefined>;
  readStock(key: OfferStockKey): Promise<ReservationStock | undefined>;
  readPayment(attemptId: string): Promise<SandboxPayment | undefined>;
  readObservation(attemptId: string, observationId: string): Promise<SandboxObservation | undefined>;
  readTicket(id: string): Promise<Ticket | undefined>;
  beginPayment(payment: SandboxPayment, reservation: Reservation): Promise<boolean>;
  updatePayment(current: SandboxPayment, updated: SandboxPayment): Promise<boolean>;
  recordObservation(input: ObserveSandboxPayment): Promise<boolean>;
}

const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const pollInterval = 15_000;
const authorizedPollInterval = 3_000;
const maxWrites = 5;
const observedTerminal = new Set(['DECLINED', 'CAPTURED', 'REFUNDED']);

function checkoutUrl(value: string) {
  const url = new URL(value);
  if (url.origin !== 'https://secure-sandbox.netopia-payments.com' || url.pathname !== '/ui/card' || url.username || url.password) {
    throw new Error('Invalid NETOPIA sandbox payment URL');
  }
  return url.href;
}

export function createSandboxPayments({ orders, store, gateway, clock, id, redirectUrl }: {
  orders: ReturnType<typeof createPersistentOrders>; store: SandboxPaymentStore; gateway: SandboxGateway;
  clock: () => number; id: () => string; redirectUrl: (orderId: string) => string;
}) {
  async function ownedOrder(actor: Actor, orderId: string) {
    if (!idPattern.test(orderId)) throw notFound();
    const order = await store.readOrder(orderId);
    if (!order || order.paymentMode !== 'NETOPIA_SANDBOX' || order.status !== 'PAYMENT_STARTING') throw notFound();
    if (order.sessionId !== actor.sessionId && actor.orderGrant !== order.id &&
      (!actor.customerId || actor.verifiedEmail !== order.buyer.email)) throw notFound();
    return order;
  }

  function view(order: PersistentOrder, payment?: SandboxPayment) {
    const now = clock();
    const base = { orderId: order.id, orderReference: order.reference, eventId: order.eventId, eventTitle: order.eventTitle,
      totalMinor: order.amountMinor, currency: order.currency, quantity: order.selection.quantity, accessType: order.accessType,
      createdAt: new Date(order.createdAt).toISOString() };
    const state = payment?.state;
    if (state === 'CAPTURED') return { ...base, status: 'TICKETS_READY', paymentStatus: state, nextAction: 'VIEW_TICKETS' } as const;
    if (state === 'REFUNDED') return { ...base, status: state, paymentStatus: state, nextAction: 'NONE' } as const;
    if (state === 'REFUND_PENDING') return { ...base, status: state, paymentStatus: 'CAPTURED', nextAction: 'CONTACT_SUPPORT' } as const;
    if (state === 'DECLINED') return { ...base, status: 'PAYMENT_FAILED', paymentStatus: state, nextAction: 'NONE' } as const;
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
      let settlement: ObserveSandboxPayment['settlement'];
      let refundReason: ObserveSandboxPayment['refundReason'];
      if (status === 'CAPTURED' && !['CAPTURED', 'REFUND_PENDING', 'REFUNDED'].includes(state)) {
        const order = await store.readOrder(current.orderId);
        const reservation = order && await store.readReservation(order.reservationId);
        if (!order || !reservation || order.paymentMode !== 'NETOPIA_SANDBOX' || order.attemptId !== externalOrderId || reservation.orderId !== order.id ||
          reservation.sessionId !== order.sessionId || reservation.tenantId !== order.tenantId || reservation.eventId !== order.eventId ||
          order.amountMinor !== amountMinor) throw new Error('Sandbox order and reservation correlation failed');
        if (reservation.state === 'ACTIVE' && current.reservationCutoff > clock()) {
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
        if (!settlement) refundReason = 'CAPTURED_AFTER_EXPIRY';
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
        ...(settlement ? { ticketIds: settlement.tickets.map(ticket => ticket.id) } : {}) };
      if (await store.recordObservation({ current, updated, observation, now, settlement, refundReason })) return;
    }
    throw conflict('PAYMENT_BUSY', 'Confirmarea plății nu a fost încă salvată.', true);
  }

  async function getOrder(actor: Actor, orderId: string) {
    const order = await ownedOrder(actor, orderId);
    let payment = await store.readPayment(order.attemptId);
    // A verified account can open a guest purchase once it has issued tickets.
    if (order.sessionId !== actor.sessionId && actor.orderGrant !== order.id && !payment?.ticketIds?.length) throw notFound();
    const now = clock();
    if (gateway.status && payment?.providerId && !observedTerminal.has(payment.state) && payment.nextStatusAt <= now) {
      const leased = { ...payment, nextStatusAt: now + (payment.state === 'AUTHORIZED' ? authorizedPollInterval : pollInterval) };
      if (await store.updatePayment(payment, leased)) {
        let observation: SandboxObservation | undefined;
        try { observation = await gateway.status({ externalOrderId: order.attemptId, providerId: payment.providerId }); }
        catch { /* The signed notification remains authoritative when the status endpoint is unavailable. */ }
        if (observation?.externalOrderId === order.attemptId && observation.providerId === payment.providerId) await observe(observation);
      }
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
    if (!reservation || reservation.orderId !== order.id || reservation.state !== 'ACTIVE' || reservation.sessionId !== actor.sessionId ||
      order.expiresAt <= clock()) return view(order);
    if (order.amountMinor <= 0) throw invalid('Suma comenzii nu este validă pentru plată.');
    const now = clock();
    const payment: SandboxPayment = { attemptId: order.attemptId, orderId: order.id, amountMinor: order.amountMinor, currency: 'RON',
      state: 'SENT', sentAt: now, reservationCutoff: order.expiresAt, nextStatusAt: now + pollInterval };
    if (!await store.beginPayment(payment, reservation)) return view(order, await store.readPayment(order.attemptId));
    let started: Awaited<ReturnType<SandboxGateway['start']>>;
    try {
      started = await gateway.start({ externalOrderId: order.attemptId, amountMinor: order.amountMinor, currency: 'RON', buyer: order.buyer,
        description: order.eventTitle, redirectUrl: redirectUrl(order.id) });
      if (!idPattern.test(started.providerId)) throw new Error('Invalid NETOPIA transaction ID');
      started = { ...started, paymentUrl: checkoutUrl(started.paymentUrl) };
    } catch {
      // A marked transmission may have reached the processor. Only IPN/status may reconcile it.
      return view(order, await store.readPayment(order.attemptId));
    }
    for (let tries = 0; tries < maxWrites; tries++) {
      const current = await store.readPayment(order.attemptId);
      if (!current || current.state !== 'SENT' || (current.providerId && current.providerId !== started.providerId)) return view(order, current);
      const ready: SandboxPayment = { ...current, ...started, state: 'READY' };
      if (await store.updatePayment(current, ready)) return view(order, ready);
    }
    return view(order, await store.readPayment(order.attemptId));
  }

  async function getOrderTickets(actor: Actor, orderId: string) {
    const order = await ownedOrder(actor, orderId);
    const payment = await store.readPayment(order.attemptId);
    if (order.sessionId !== actor.sessionId && actor.orderGrant !== order.id && !payment?.ticketIds?.length) throw notFound();
    if (payment?.state !== 'CAPTURED') return [];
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
    if (actor.ticketGrant?.ticketId === ticketId && actor.ticketGrant.holderVersion === ticket.holderVersion && ticket.holderEmail) return ticket;
    const order = await ownedOrder(actor, ticket.orderId);
    const payment = await store.readPayment(order.attemptId);
    if (payment?.state !== 'CAPTURED' || !payment.ticketIds?.includes(ticketId)) throw notFound();
    return ticket;
  }

  async function getTicket(actor: Actor, ticketId: string) {
    const ticket = await ownedTicket(actor, ticketId);
    return { ...ticketView(ticket, clock()), ...(actor.ticketGrant?.ticketId === ticketId ? {} : { orderId: ticket.orderId }) };
  }

  return { startOrder, getOrder, observe, getOrderTickets, getTicket, ownedTicket };
}
