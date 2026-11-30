import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { totalMinor, type Buyer, type Reservation, type Selection } from '../domain/models.ts';
import { TicketingError, conflict, invalid, normalizedEmail, normalizedName, notFound, type Actor } from '../domain/ticketing.ts';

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
  status: 'PAYMENT_STARTING';
  createdAt: number;
  expiresAt: number;
}>;

export type PersistentPaymentAttempt = Readonly<{
  id: string;
  orderId: string;
  amountMinor: number;
  currency: 'RON';
  status: 'PAYMENT_STARTING';
  createdAt: number;
}>;

export type CreateOrder = Readonly<{
  now: number;
  reservation: Reservation;
  order: PersistentOrder;
  attempt: PersistentPaymentAttempt;
  key: OrderRequestKey;
  receipt: OrderReceipt;
}>;

export interface PersistentOrderStore {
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
  const elapsed = order.expiresAt <= now;
  return {
    orderId: order.id, orderReference: order.reference, eventId: order.eventId, eventTitle: order.eventTitle,
    status: elapsed ? 'EXPIRED' as const : order.status,
    paymentStatus: 'NOT_STARTED' as const, nextAction: 'NONE' as const,
    totalMinor: order.amountMinor, currency: order.currency, quantity: order.selection.quantity, accessType: order.accessType,
    createdAt: new Date(order.createdAt).toISOString(),
  };
}

export function createPersistentOrders(store: PersistentOrderStore, {
  clock, id, retryDelay: wait = retryDelay,
}: { clock: () => number; id: () => string; retryDelay?: typeof retryDelay }) {
  async function getOrder(actor: Actor, orderId: string) {
    if (!idPattern.test(orderId)) throw notFound();
    const order = await store.readOrder(orderId);
    if (!order || (order.sessionId !== actor.sessionId && (!actor.customerId || order.customerId !== actor.customerId))) throw notFound();
    return orderView(order, clock());
  }

  async function startOrder(actor: Actor, input: StartOrderInput, idempotencyKey: string) {
    const { sessionId, customerId } = actor;
    if (!idPattern.test(sessionId) || !idPattern.test(input.reservationId) || !/^[A-Za-z0-9_.:-]{8,128}$/u.test(idempotencyKey)
      || !Number.isSafeInteger(input.reservationVersion) || input.reservationVersion <= 0) {
      throw invalid('Rezervarea sau cheia de idempotență este invalidă.');
    }
    const buyer: Buyer = {
      email: normalizedEmail(input.buyer?.email), firstName: normalizedName(input.buyer?.firstName), lastName: normalizedName(input.buyer?.lastName),
    };
    const key = { sessionId, idempotencyKey };
    const fingerprint = createHash('sha256').update(JSON.stringify([
      input.reservationId, input.reservationVersion, buyer.email, buyer.firstName, buyer.lastName,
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
        if (!reservation || reservation.sessionId !== sessionId) throw notFound();
        if (reservation.orderId) {
          const existing = await store.readOrder(reservation.orderId);
          if (!existing && reservation.state === 'RELEASED') throw expired();
          if (!existing || existing.reservationId !== reservation.id || existing.sessionId !== sessionId) {
            throw new Error('Reservation order link is invalid');
          }
          if (input.reservationVersion !== existing.reservationVersion) throw changed();
          if (buyer.email !== existing.buyer.email || buyer.firstName !== existing.buyer.firstName || buyer.lastName !== existing.buyer.lastName) {
            throw conflict('ORDER_EXISTS', 'Există deja o comandă pentru această rezervare.');
          }
          if (await store.saveReceipt(key, { fingerprint, orderId: existing.id }, existing.expiresAt)) return orderView(existing, clock());
        } else {
          const now = clock();
          if (reservation.state !== 'ACTIVE' || reservation.expiresAt <= now || reservation.cutoffAt <= now) throw expired();
          if (reservation.version !== input.reservationVersion) throw changed();
          const amountMinor = totalMinor(reservation);
          if (!Number.isSafeInteger(amountMinor) || amountMinor < 0 || amountMinor > 10_000_000) {
            throw invalid('Suma comenzii nu este validă pentru plată.');
          }
          const orderId = id();
          const attempt: PersistentPaymentAttempt = {
            id: id(), orderId, status: 'PAYMENT_STARTING', amountMinor, currency: 'RON', createdAt: now,
          };
          const order: PersistentOrder = {
            id: orderId, reference: `EPS-${orderId.replaceAll('-', '').toUpperCase()}`, reservationId: reservation.id,
            reservationVersion: reservation.version, tenantId: reservation.tenantId, eventId: reservation.eventId,
            eventTitle: reservation.eventTitle, sessionId, ...(customerId ? { customerId } : {}), buyer,
            selection: reservation.selection, accessType: reservation.accessType, unitPriceMinor: reservation.unitPriceMinor,
            amountMinor, currency: 'RON', status: 'PAYMENT_STARTING', attemptId: attempt.id, createdAt: now,
            expiresAt: Math.min(reservation.expiresAt, reservation.cutoffAt),
          };
          if (await store.createOrder({ now, reservation, order, attempt, key, receipt: { fingerprint, orderId } })) {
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

  return { startOrder, getOrder };
}
