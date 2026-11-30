import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ticketSummary, ticketView, type Ticket } from '../../fulfillment/domain/ticket.ts';
import type { OfferStockKey, ReservationStock } from './persistent-reservations.ts';
import { totalMinor, type Buyer, type Reservation, type Selection } from '../domain/models.ts';
import { TicketingError, conflict, invalid, normalizedEmail, normalizedName, normalizedPhone, notFound, type Actor } from '../domain/ticketing.ts';

export type StartOrderInput = Readonly<{ reservationId: string; reservationVersion: number; buyer: Buyer }>;
export type OrderRequestKey = Readonly<{ sessionId: string; idempotencyKey: string }>;
export type OrderReceipt = Readonly<{ fingerprint: string; orderId: string }>;

export type PersistentOrder = Readonly<{
  id: string;
  reference: string;
  tenantId: string;
  eventId: string;
  eventTitle: string;
  reservationId: string;
  reservationVersion: number;
  sessionId: string;
  customerId?: string;
  buyer: Buyer;
  selection: Selection;
  accessType: string;
  unitPriceMinor: number;
  amountMinor: number;
  currency: 'RON';
  attemptId: string;
  createdAt: number;
  expiresAt: number;
  paymentMode?: 'NETOPIA_SANDBOX';
}> & (Readonly<{ status: 'PAYMENT_STARTING' }> | Readonly<{ status: 'TICKETS_READY'; ticketIds: readonly string[] }>);

export type PersistentPaymentAttempt = Readonly<{
  id: string;
  orderId: string;
  amountMinor: number;
  currency: 'RON';
  createdAt: number;
}> & (Readonly<{ status: 'PAYMENT_STARTING' }> | Readonly<{ status: 'CAPTURED'; method: 'PROTOTYPE'; capturedAt: number }>);

export type CreateOrder = Readonly<{
  now: number;
  reservation: Reservation;
  order: PersistentOrder;
  attempt: PersistentPaymentAttempt;
  key: OrderRequestKey;
  receipt: OrderReceipt;
  settlement?: Readonly<{ stock: ReservationStock; tickets: readonly Ticket[] }>;
}>;

export interface PersistentOrderStore {
  prototype?: Readonly<{
    tenantId: string;
    readStock(key: OfferStockKey): Promise<ReservationStock | undefined>;
    readTicket(id: string): Promise<Ticket | undefined>;
  }>;
  readReservation(id: string): Promise<Reservation | undefined>;
  readOrder(id: string): Promise<PersistentOrder | undefined>;
  readReceipt(key: OrderRequestKey): Promise<OrderReceipt | undefined>;
  createOrder(input: CreateOrder): Promise<boolean>;
  saveReceipt(key: OrderRequestKey, receipt: OrderReceipt, orderExpiresAt: number): Promise<boolean>;
}

const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const maxAttempts = 5;
const retryDelay = (attempt: number) => sleep(15 * 2 ** attempt + Math.floor(Math.random() * 15));
const expired = () => conflict('RESERVATION_EXPIRED', 'Rezervarea a expirat.');
const changed = () => conflict('RESERVATION_CHANGED', 'Rezervarea a fost modificată. Verifică din nou sumarul.');

function orderView(order: PersistentOrder, now: number) {
  const ready = order.status === 'TICKETS_READY';
  return {
    orderId: order.id, orderReference: order.reference, eventId: order.eventId, eventTitle: order.eventTitle,
    status: !ready && order.expiresAt <= now ? 'EXPIRED' as const : order.status,
    paymentStatus: ready ? 'CAPTURED' as const : 'NOT_STARTED' as const,
    nextAction: ready ? 'VIEW_TICKETS' as const : 'NONE' as const,
    totalMinor: order.amountMinor, currency: order.currency, quantity: order.selection.quantity, accessType: order.accessType,
    createdAt: new Date(order.createdAt).toISOString(),
  };
}

export function createPersistentOrders(store: PersistentOrderStore, {
  clock, id, prototypeTenantId, sandbox = false, retryDelay: wait = retryDelay,
}: { clock: () => number; id: () => string; prototypeTenantId?: string; sandbox?: boolean; retryDelay?: typeof retryDelay }) {
  const prototype = store.prototype;
  if (prototypeTenantId !== prototype?.tenantId) throw new Error('Prototype order tenant and store do not match');
  if (prototype && sandbox) throw new Error('A prototype order cannot use NETOPIA');

  async function ownedOrder(actor: Actor, orderId: string) {
    if (!idPattern.test(orderId)) throw notFound();
    const order = await store.readOrder(orderId);
    if (!order || (prototype ? order.tenantId !== prototype.tenantId : order.status === 'TICKETS_READY') ||
      (order.paymentMode === 'NETOPIA_SANDBOX') !== sandbox) throw notFound();
    const emailOwner = prototype && actor.customerId && actor.verifiedEmail === order.buyer.email;
    if (order.sessionId !== actor.sessionId && actor.orderGrant !== order.id && !emailOwner &&
        (prototype || !actor.customerId || order.customerId !== actor.customerId)) throw notFound();
    return order;
  }

  async function getOrder(actor: Actor, orderId: string) {
    return orderView(await ownedOrder(actor, orderId), clock());
  }

  async function getOrderTickets(actor: Actor, orderId: string) {
    if (!prototype) throw notFound();
    const order = await ownedOrder(actor, orderId);
    if (order.status !== 'TICKETS_READY') return [];
    return Promise.all(order.ticketIds.map(async ticketId => {
      const ticket = await prototype.readTicket(ticketId);
      if (!ticket || ticket.orderId !== orderId) throw new Error('Order ticket link is invalid');
      return { ...ticketSummary(ticket, clock()), orderId };
    }));
  }

  async function ownedTicket(actor: Actor, ticketId: string) {
    if (!prototype || !idPattern.test(ticketId)) throw notFound();
    const ticket = await prototype.readTicket(ticketId);
    if (!ticket) throw notFound();
    if (actor.ticketGrant?.ticketId === ticketId && actor.ticketGrant.holderVersion === ticket.holderVersion && ticket.holderEmail) return ticket;
    const order = await ownedOrder(actor, ticket.orderId);
    if (order.status !== 'TICKETS_READY' || !order.ticketIds.includes(ticket.id)) throw notFound();
    return ticket;
  }

  async function getTicket(actor: Actor, ticketId: string) {
    const ticket = await ownedTicket(actor, ticketId);
    return { ...ticketView(ticket, clock()), ...(actor.ticketGrant?.ticketId === ticketId ? {} : { orderId: ticket.orderId }) };
  }

  async function startOrder(actor: Actor, input: StartOrderInput, idempotencyKey: string) {
    const { sessionId, customerId } = actor;
    if (!idPattern.test(sessionId) || !idPattern.test(input.reservationId) || !/^[A-Za-z0-9_.:-]{8,128}$/u.test(idempotencyKey)
      || !Number.isSafeInteger(input.reservationVersion) || input.reservationVersion <= 0) {
      throw invalid('Rezervarea sau cheia de idempotență este invalidă.');
    }
    const phone = sandbox && input.buyer?.phone !== undefined ? normalizedPhone(input.buyer.phone) : undefined;
    const buyer: Buyer = {
      email: normalizedEmail(input.buyer?.email), firstName: normalizedName(input.buyer?.firstName), lastName: normalizedName(input.buyer?.lastName),
      ...(phone ? { phone } : {}),
    };
    const key = { sessionId, idempotencyKey };
    const fingerprint = createHash('sha256').update(JSON.stringify([
      input.reservationId, input.reservationVersion, buyer.email, buyer.firstName, buyer.lastName, ...(phone ? [phone] : []),
    ])).digest('hex');

    async function replay() {
      const receipt = await store.readReceipt(key);
      if (!receipt) return undefined;
      if (receipt.fingerprint !== fingerprint) throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
      return getOrder(actor, receipt.orderId);
    }

    for (let tryNumber = 0; tryNumber < maxAttempts; tryNumber++) {
      const previous = await replay();
      if (previous) return previous;
      try {
        const reservation = await store.readReservation(input.reservationId);
        if (!reservation || reservation.sessionId !== sessionId || (prototype && reservation.tenantId !== prototype.tenantId)) throw notFound();
        if (reservation.orderId) {
          const existing = await store.readOrder(reservation.orderId);
          if (!existing && reservation.state === 'RELEASED') throw expired();
          if (!existing || existing.reservationId !== reservation.id || existing.sessionId !== sessionId) {
            throw new Error('Reservation order link is invalid');
          }
          if ((existing.paymentMode === 'NETOPIA_SANDBOX') !== sandbox) throw conflict('ORDER_EXISTS', 'Există deja o comandă pentru această rezervare.');
          if (input.reservationVersion !== existing.reservationVersion) throw changed();
          if (buyer.email !== existing.buyer.email || buyer.firstName !== existing.buyer.firstName ||
              buyer.lastName !== existing.buyer.lastName || buyer.phone !== existing.buyer.phone) {
            throw conflict('ORDER_EXISTS', 'Există deja o comandă pentru această rezervare.');
          }
          if (await store.saveReceipt(key, { fingerprint, orderId: existing.id }, existing.expiresAt)) return orderView(existing, clock());
        } else {
          const now = clock();
          if (reservation.state !== 'ACTIVE' || reservation.expiresAt <= now || reservation.cutoffAt <= now) throw expired();
          if (reservation.version !== input.reservationVersion) throw changed();
          if (sandbox && !phone) throw invalid('Numărul de telefon este obligatoriu pentru plată.');
          const amountMinor = totalMinor(reservation);
          if (!Number.isSafeInteger(amountMinor) || amountMinor < (sandbox ? 1 : 0) || amountMinor > 10_000_000) {
            throw invalid('Suma comenzii nu este validă pentru plată.');
          }
          const orderId = id();
          let settlement: CreateOrder['settlement'];
          if (prototype) {
            const { eventId, eventTitle, tenantId, selection: { offerId, offerVersion, quantity }, accessType } = reservation;
            if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 8) throw invalid('Cantitatea rezervată nu este validă.');
            const stock = await prototype.readStock({ eventId, offerId, offerVersion });
            if (!stock || stock.tenantId !== tenantId) throw new Error('Reserved prototype stock is unavailable');
            if (stock.held < quantity) {
              if (tryNumber < maxAttempts - 1) await wait(tryNumber);
              continue;
            }
            const tickets: Ticket[] = Array.from({ length: quantity }, (_, index) => ({
              id: id(), orderId, index, eventId, eventTitle, accessType,
              policy: reservation.policy, version: 1, holderVersion: 1,
              checkedInOnline: false, voided: false, credential: `EPS-PROTOTYPE-${randomBytes(32).toString('base64url')}`,
            }));
            settlement = { stock, tickets };
          }
          const commitTime = clock();
          if (reservation.cutoffAt <= commitTime || reservation.expiresAt <= commitTime) throw expired();
          const attempt: PersistentPaymentAttempt = {
            id: id(), orderId, amountMinor, currency: 'RON', createdAt: now,
            ...(settlement ? { status: 'CAPTURED', method: 'PROTOTYPE', capturedAt: commitTime } : { status: 'PAYMENT_STARTING' }),
          };
          const order: PersistentOrder = {
            id: orderId, reference: `EPS-${orderId.replaceAll('-', '').toUpperCase()}`, reservationId: reservation.id,
            reservationVersion: reservation.version, tenantId: reservation.tenantId, eventId: reservation.eventId,
            eventTitle: reservation.eventTitle, sessionId, ...(!prototype && customerId ? { customerId } : {}), buyer,
            selection: reservation.selection, accessType: reservation.accessType, unitPriceMinor: reservation.unitPriceMinor,
            amountMinor, currency: 'RON', attemptId: attempt.id, createdAt: now,
            expiresAt: Math.min(reservation.expiresAt, reservation.cutoffAt),
            ...(sandbox ? { paymentMode: 'NETOPIA_SANDBOX' } : {}),
            ...(settlement ? { status: 'TICKETS_READY', ticketIds: settlement.tickets.map(ticket => ticket.id) } : { status: 'PAYMENT_STARTING' }),
          };
          if (await store.createOrder({ now: commitTime, reservation, order, attempt, key, receipt: { fingerprint, orderId }, settlement })) {
            return orderView(order, clock());
          }
        }
      } catch (error) {
        if (!(error instanceof TicketingError)) throw error;
        const committed = await replay();
        if (committed) return committed;
        throw error;
      }
      if (tryNumber < maxAttempts - 1) await wait(tryNumber);
    }
    const committed = await replay();
    if (committed) return committed;
    throw conflict('ORDER_BUSY', 'Comanda nu a putut fi salvată momentan. Încearcă din nou.', true);
  }

  return { startOrder, getOrder, getOrderTickets, getTicket, ownedTicket };
}
