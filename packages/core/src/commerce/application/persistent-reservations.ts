import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EventDetails } from '../../catalog/domain/event.ts';
import { reservationView, type ReplaceInput, type Reservation, type ReserveInput, type Selection } from '../domain/models.ts';
import { TicketingError, conflict, invalid, notFound, selectedOffer, type Sale, type Stock } from '../domain/ticketing.ts';

export type OfferStockKey = Readonly<{ eventId: string; offerId: string; offerVersion: number }>;
export type ReservationStock = OfferStockKey & Stock & Readonly<{ tenantId: string; available: number }>;
export type ReservationPermit = Readonly<{
  permitId: string; eventId: string; saleId: string; sessionId: string; expiresAt: number; consumedAt?: number;
  reservationId?: string;
}>;
export type ReservationRequestKey = Readonly<{ sessionId: string; operation: 'CREATE' | 'REPLACE'; idempotencyKey: string }>;
export type ReservationReceipt = Readonly<{ fingerprint: string; result: Reservation }>;

type HoldWrite = Readonly<{ now: number; revision: number; key: ReservationRequestKey; receipt: ReservationReceipt }>;
export type CreateHold = HoldWrite & Readonly<{ permit: ReservationPermit; reservation: Reservation; stock: ReservationStock }>;
export type ReplaceHold = HoldWrite & Readonly<{
  current: Reservation; updated: Reservation; oldStock: ReservationStock; newStock: ReservationStock;
}>;

type ReservationReads = {
  readStock(key: OfferStockKey): Promise<ReservationStock | undefined>;
  readReservation(id: string): Promise<Reservation | undefined>;
};

export interface ReservationStore extends ReservationReads {
  readSale(eventId: string): Promise<{ revision: number; event: EventDetails } | undefined>;
  readPermit(eventId: string, saleId: string, sessionId: string): Promise<ReservationPermit | undefined>;
  readReceipt(key: ReservationRequestKey): Promise<ReservationReceipt | undefined>;
  createHold(input: CreateHold): Promise<boolean>;
  replaceHold(input: ReplaceHold): Promise<boolean>;
}

export interface HoldExpiryStore extends ReservationReads {
  findDueReservationIds(now: number): Promise<string[]>;
  releaseHold(input: { now: number; current: Reservation; stock: ReservationStock }): Promise<boolean>;
}

const maxAttempts = 5;
const retryDelay = (attempt: number) => sleep(15 * 2 ** attempt + Math.floor(Math.random() * 15));
const expired = () => conflict('RESERVATION_EXPIRED', 'Rezervarea a expirat.');
const busy = () => conflict('RESERVATION_BUSY', 'Rezervările sunt ocupate momentan. Încearcă din nou.', true);
const inventoryUnavailable = () => conflict('INVENTORY_UNAVAILABLE', 'Stocul este indisponibil momentan. Încearcă din nou.', true);
const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;

function keyForOffer(eventId: string, { offerId, offerVersion }: Selection): OfferStockKey {
  return { eventId, offerId, offerVersion };
}

function stockFor(stock: ReservationStock | undefined, key: OfferStockKey, tenantId: string, capacity?: number) {
  if (!stock || stock.tenantId !== tenantId || stock.eventId !== key.eventId || stock.offerId !== key.offerId
      || stock.offerVersion !== key.offerVersion || (capacity !== undefined && stock.capacity !== capacity)
      || ![stock.available, stock.held, stock.sold, stock.capacity].every(value => Number.isSafeInteger(value) && value >= 0)
      || stock.available + stock.held + stock.sold !== stock.capacity) throw inventoryUnavailable();
  return stock;
}

function requestKey(sessionId: string, operation: ReservationRequestKey['operation'], idempotencyKey: string): ReservationRequestKey {
  if (!idPattern.test(sessionId) || !/^[A-Za-z0-9_.:-]{8,128}$/u.test(idempotencyKey)) {
    throw invalid('Sesiunea sau cheia de idempotență este invalidă.');
  }
  return { sessionId, operation, idempotencyKey };
}

export function saleAt(event: EventDetails, now: number): Sale {
  const state = event.saleState === 'SCHEDULED' ? (Date.parse(event.saleOpensAt ?? '') <= now ? 'OPEN' : 'CLOSED') : event.saleState;
  return { eventId: event.eventId, tenantId: event.tenantId, saleId: event.saleId, title: event.name,
    policy: event.policy, offers: event.offers, state };
}

function checkPermit(sale: Sale, permit: ReservationPermit | undefined, sessionId: string, now: number) {
  if (sale.state === 'PAUSED') throw conflict('WAITING_ROOM_REQUIRED', 'Vânzarea este în pauză.', true);
  if (sale.state === 'CLOSED') throw conflict('SALE_CLOSED', 'Vânzarea este închisă.');
  if (sale.state === 'SOLD_OUT') throw conflict('OUT_OF_STOCK', 'Stocul pentru acest eveniment s-a epuizat.');
  if (!permit || permit.consumedAt !== undefined || permit.reservationId !== undefined || permit.sessionId !== sessionId
    || permit.saleId !== sale.saleId || permit.eventId !== sale.eventId) {
    throw conflict('WAITING_ROOM_REQUIRED', 'Ai nevoie de acces la vânzare.', true);
  }
  if (permit.expiresAt <= now) throw conflict('PERMIT_EXPIRED', 'Timpul pentru rezervare a expirat.');
  return permit;
}

function checkAvailability(stock: ReservationStock, quantity: number) {
  if (quantity > stock.available) {
    throw conflict('OUT_OF_STOCK', 'Nu mai sunt suficiente locuri pentru această ofertă.', stock.held > 0);
  }
}

export function createPersistentReservations(store: ReservationStore, {
  clock, id, holdMs = 600_000, retryDelay: wait = retryDelay,
}: { clock: () => number; id: () => string; holdMs?: number; retryDelay?: typeof retryDelay }) {
  if (!Number.isSafeInteger(holdMs) || holdMs <= 0) throw new Error('A positive reservation duration is required');

  async function owned(sessionId: string, reservationId: string) {
    const item = await store.readReservation(reservationId);
    if (!item || item.sessionId !== sessionId) throw notFound();
    return item;
  }

  async function mutate(key: ReservationRequestKey, payload: (string | number)[], apply: (fingerprint: string) => Promise<Reservation | undefined>) {
    const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    async function replay() {
      const receipt = await store.readReceipt(key);
      if (!receipt) return undefined;
      if (receipt.fingerprint !== fingerprint) throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
      return reservationView(receipt.result);
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const previous = await replay();
      if (previous) return previous;
      try {
        const result = await apply(fingerprint);
        if (result) return reservationView(result);
      } catch (error) {
        if (!(error instanceof TicketingError)) throw error;
        // A concurrent replay can commit after the first receipt read and already consume the permit.
        const committed = await replay();
        if (committed) return committed;
        throw error;
      }
      if (attempt < maxAttempts - 1) await wait(attempt);
    }
    const previous = await replay();
    if (previous) return previous;
    throw busy();
  }

  return {
    async getReservation(sessionId: string, reservationId: string) {
      const current = await owned(sessionId, reservationId);
      if (current.state === 'RELEASED' || (current.state !== 'SOLD' && current.cutoffAt <= clock())) throw expired();
      return reservationView(current);
    },

    reserve(sessionId: string, input: ReserveInput, idempotencyKey: string) {
      const key = requestKey(sessionId, 'CREATE', idempotencyKey);
      return mutate(key, [input.eventId, input.offerId, input.offerVersion, input.quantity], async fingerprint => {
        const published = await store.readSale(input.eventId);
        if (!published) throw notFound();
        const { event, revision } = published;
        const offerKey = keyForOffer(event.eventId, input);
        const [permit, stockRow] = await Promise.all([
          store.readPermit(event.eventId, event.saleId, sessionId), store.readStock(offerKey),
        ]);
        const now = clock();
        const sale = saleAt(event, now);
        const unused = checkPermit(sale, permit, sessionId, now);
        const offer = selectedOffer(sale, input.offerId, input.offerVersion, input.quantity);
        const stock = stockFor(stockRow, offerKey, event.tenantId, offer.capacity);
        checkAvailability(stock, input.quantity);
        const expiresAt = now + holdMs;
        const reservation: Reservation = {
          id: id(), eventId: event.eventId, tenantId: event.tenantId, saleId: event.saleId, eventTitle: event.name, sessionId,
          selection: { offerId: offer.offerId, offerVersion: offer.version, quantity: input.quantity },
          unitPriceMinor: offer.unitPriceMinor, accessType: offer.accessType, policy: sale.policy,
          expiresAt, cutoffAt: expiresAt, state: 'ACTIVE', version: 1,
        };
        return await store.createHold({ now, revision, permit: unused, reservation, stock, key,
          receipt: { fingerprint, result: reservation } }) ? reservation : undefined;
      });
    },

    replaceReservation(sessionId: string, reservationId: string, input: ReplaceInput, idempotencyKey: string) {
      const key = requestKey(sessionId, 'REPLACE', idempotencyKey);
      return mutate(key, [reservationId, input.offerId, input.offerVersion, input.quantity, input.version], async fingerprint => {
        const current = await owned(sessionId, reservationId);
        const oldKey = keyForOffer(current.eventId, current.selection);
        const newKey = keyForOffer(current.eventId, input);
        const same = oldKey.offerId === newKey.offerId && oldKey.offerVersion === newKey.offerVersion;
        const originalStock = store.readStock(oldKey);
        const [published, oldRow, newRow] = await Promise.all([
          store.readSale(current.eventId), originalStock, same ? originalStock : store.readStock(newKey),
        ]);
        const now = clock();
        if (current.cutoffAt <= now || current.state === 'RELEASED') throw expired();
        if (current.state !== 'ACTIVE' || current.orderId !== undefined || input.version !== current.version) {
          throw conflict('RESERVATION_CHANGED', 'Rezervarea a fost deja modificată.');
        }
        if (!published || published.event.saleId !== current.saleId || published.event.tenantId !== current.tenantId) {
          throw conflict('SALE_CLOSED', 'Vânzarea este închisă.');
        }
        const sale = saleAt(published.event, now);
        if (sale.state === 'CLOSED') throw conflict('SALE_CLOSED', 'Vânzarea este închisă.');
        const offer = selectedOffer(sale, input.offerId, input.offerVersion, input.quantity);
        const oldStock = stockFor(oldRow, oldKey, current.tenantId);
        if (oldStock.held < current.selection.quantity) {
          const latest = await owned(sessionId, reservationId);
          if (latest.version !== current.version) return undefined;
          throw inventoryUnavailable();
        }
        const newStock = stockFor(newRow, newKey, current.tenantId, offer.capacity);
        checkAvailability(newStock, input.quantity - (same ? current.selection.quantity : 0));
        const updated: Reservation = {
          ...current, selection: { offerId: offer.offerId, offerVersion: offer.version, quantity: input.quantity },
          unitPriceMinor: offer.unitPriceMinor, accessType: offer.accessType, policy: sale.policy, version: current.version + 1,
        };
        return await store.replaceHold({ now, revision: published.revision, current, updated, oldStock, newStock, key,
          receipt: { fingerprint, result: updated } }) ? updated : undefined;
      });
    },
  };
}

export function createHoldExpiry(store: HoldExpiryStore, { clock, retryDelay: wait = retryDelay }: {
  clock: () => number; retryDelay?: typeof retryDelay;
}) {
  async function releaseExpired(id: string) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const current = await store.readReservation(id);
      // PAYMENT_PENDING holds need a payment cutoff and compensation policy.
      if (!current || current.state !== 'ACTIVE' || current.cutoffAt > clock()) return false;
      const key = keyForOffer(current.eventId, current.selection);
      const stock = stockFor(await store.readStock(key), key, current.tenantId);
      if (stock.held < current.selection.quantity) {
        const latest = await store.readReservation(id);
        if (!latest || latest.state !== 'ACTIVE') return false;
        if (latest.version !== current.version) continue;
        throw inventoryUnavailable();
      }
      if (await store.releaseHold({ now: clock(), current, stock })) return true;
      if (attempt < maxAttempts - 1) await wait(attempt);
    }
    const remaining = await store.readReservation(id);
    if (remaining?.state === 'ACTIVE' && remaining.cutoffAt <= clock()) throw busy();
    return false;
  }

  return {
    releaseExpired,
    async expireDue() {
      const ids = Array.from(new Set(await store.findDueReservationIds(clock())));
      let released = 0;
      const failures: unknown[] = [];
      for (let offset = 0; offset < ids.length; offset += 8) {
        for (const result of await Promise.allSettled(ids.slice(offset, offset + 8).map(releaseExpired))) {
          if (result.status === 'rejected') failures.push(result.reason);
          else if (result.value) released++;
        }
      }
      if (failures.length) throw new AggregateError(failures, 'One or more expired reservations could not be released');
      return { examined: ids.length, released };
    },
  };
}
