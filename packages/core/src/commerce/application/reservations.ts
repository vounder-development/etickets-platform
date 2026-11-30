import { consumePermit, inventoryKey, saleFor } from '../../admission/application/queue.ts';
import { reservationView, type ReplaceInput, type Reservation, type ReserveInput } from '../domain/models.ts';
import { available, conflict, notFound, selectedOffer, type SaleOffer, type Stock } from '../domain/ticketing.ts';
import { idempotent, type TicketingRuntime } from './store.ts';

export function getStock(runtime: TicketingRuntime, eventId: string, offer: SaleOffer): Stock {
  const previous = runtime.store.stock.get(inventoryKey(eventId, offer.offerId));
  if (!previous) return { capacity: offer.capacity, held: 0, sold: 0 };
  if (offer.capacity < previous.held + previous.sold) {
    throw conflict('OFFER_CHANGED', 'Capacitatea ofertei este în curs de actualizare.');
  }
  return { ...previous, capacity: offer.capacity };
}

function writeStock(runtime: TicketingRuntime, key: string, stock: Stock) {
  if (available(stock) < 0 || stock.held < 0 || stock.sold < 0) throw new Error('Invalid stock transition');
  runtime.store.stock.set(key, stock);
}

export function settleReservation(runtime: TicketingRuntime, reservation: Reservation, state: 'SOLD' | 'RELEASED') {
  if (reservation.state !== 'ACTIVE' && reservation.state !== 'PAYMENT_PENDING') {
    throw new Error('Invalid reservation transition');
  }
  const key = inventoryKey(reservation.eventId, reservation.selection.offerId);
  const current = runtime.store.stock.get(key);
  if (!current) throw new Error('Reservation stock not found');
  const quantity = reservation.selection.quantity;
  writeStock(runtime, key, {
    ...current,
    held: current.held - quantity,
    sold: current.sold + (state === 'SOLD' ? quantity : 0),
  });
  runtime.store.reservations.set(reservation.id, { ...reservation, state, version: reservation.version + 1 });
}

export function ownedReservation(runtime: TicketingRuntime, sessionId: string, id: string) {
  const reservation = runtime.store.reservations.get(id);
  if (!reservation || reservation.sessionId !== sessionId) throw notFound();
  return reservation;
}

export function requireReservation(runtime: TicketingRuntime, id: string) {
  const reservation = runtime.store.reservations.get(id);
  if (!reservation) throw new Error('Order reservation not found');
  return reservation;
}

export function createReservations(runtime: TicketingRuntime) {
  function expireReservations(eventId?: string) {
    const now = runtime.now();
    return runtime.store.transact(() => {
      let expired = 0;
      for (const reservation of runtime.store.reservations.values()) {
        if (eventId !== undefined && reservation.eventId !== eventId) continue;
        if ((reservation.state === 'ACTIVE' || reservation.state === 'PAYMENT_PENDING')
          && reservation.cutoffAt <= now) {
          settleReservation(runtime, reservation, 'RELEASED');
          expired++;
        }
      }
      return expired;
    });
  }

  return {
    expireReservations,
    getReservation(sessionId: string, reservationId: string) {
      const original = ownedReservation(runtime, sessionId, reservationId);
      expireReservations(original.eventId);
      const reservation = ownedReservation(runtime, sessionId, reservationId);
      if (reservation.state === 'RELEASED') {
        throw conflict('RESERVATION_EXPIRED', 'Rezervarea a expirat.');
      }
      return reservationView(reservation);
    },
    getAvailability(eventId: string, offerId: string): number | undefined {
      const sale = runtime.getSale(eventId);
      if (!sale) return undefined;
      expireReservations(sale.eventId);
      const offer = sale.offers.find(item => item.offerId === offerId);
      if (offer && sale.state === 'SOLD_OUT') return 0;
      return offer ? available(getStock(runtime, sale.eventId, offer)) : undefined;
    },
    reserve(sessionId: string, input: ReserveInput, key: string) {
      const sale = saleFor(runtime, input.eventId);
      expireReservations(sale.eventId);
      return idempotent(runtime, sessionId, 'reserve', key, { ...input, eventId: sale.eventId }, () => {
        const offer = selectedOffer(sale, input.offerId, input.offerVersion, input.quantity);
        const stock = getStock(runtime, sale.eventId, offer);
        const now = runtime.now();
        const reservationId = runtime.id();
        consumePermit(runtime, sale, sessionId, now, reservationId);
        if (available(stock) < input.quantity) {
          throw conflict('OUT_OF_STOCK', 'Nu mai sunt suficiente locuri pentru această ofertă.', stock.held > 0);
        }
        const expiresAt = now + runtime.holdMs;
        const reservation: Reservation = {
          id: reservationId,
          eventId: sale.eventId,
          tenantId: sale.tenantId,
          saleId: sale.saleId,
          eventTitle: sale.title,
          sessionId,
          selection: { offerId: offer.offerId, offerVersion: offer.version, quantity: input.quantity },
          unitPriceMinor: offer.unitPriceMinor,
          accessType: offer.accessType,
          policy: sale.policy,
          expiresAt,
          cutoffAt: expiresAt,
          version: 1,
          state: 'ACTIVE',
        };
        writeStock(runtime, inventoryKey(sale.eventId, offer.offerId), { ...stock, held: stock.held + input.quantity });
        runtime.store.reservations.set(reservation.id, reservation);
        return reservationView(reservation);
      });
    },
    replaceReservation(sessionId: string, reservationId: string, input: ReplaceInput, key: string) {
      const original = ownedReservation(runtime, sessionId, reservationId);
      expireReservations(original.eventId);
      return idempotent(runtime, sessionId, 'replace-reservation', key, { reservationId, ...input }, () => {
        const current = ownedReservation(runtime, sessionId, reservationId);
        if (current.cutoffAt <= runtime.now() || current.state === 'RELEASED') {
          throw conflict('RESERVATION_EXPIRED', 'Rezervarea a expirat.');
        }
        if (current.state !== 'ACTIVE' || input.version !== current.version) {
          throw conflict('RESERVATION_CHANGED', 'Rezervarea a fost deja modificată.');
        }
        const sale = saleFor(runtime, current.eventId);
        if (current.saleId !== sale.saleId || sale.state === 'CLOSED') {
          throw conflict('SALE_CLOSED', 'Vânzarea este închisă.');
        }
        const offer = selectedOffer(sale, input.offerId, input.offerVersion, input.quantity);
        const stock = getStock(runtime, current.eventId, offer);
        const previousKey = inventoryKey(current.eventId, current.selection.offerId);
        const nextKey = inventoryKey(current.eventId, offer.offerId);
        const delta = input.quantity - (previousKey === nextKey ? current.selection.quantity : 0);
        if (delta > available(stock)) {
          throw conflict('OUT_OF_STOCK', 'Nu mai sunt suficiente locuri pentru această ofertă.', stock.held > 0);
        }
        if (previousKey !== nextKey) {
          const previous = runtime.store.stock.get(previousKey);
          if (!previous) throw new Error('Reservation stock not found');
          writeStock(runtime, previousKey, { ...previous, held: previous.held - current.selection.quantity });
        }
        writeStock(runtime, nextKey, { ...stock, held: stock.held + delta });
        const updated: Reservation = {
          ...current,
          selection: { offerId: offer.offerId, offerVersion: offer.version, quantity: input.quantity },
          unitPriceMinor: offer.unitPriceMinor,
          accessType: offer.accessType,
          policy: sale.policy,
          version: current.version + 1,
        };
        runtime.store.reservations.set(updated.id, updated);
        return reservationView(updated);
      });
    },
  };
}
