import { tableKey, type TicketingRuntime } from '../../commerce/application/store.ts';
import { conflict, notFound, type Sale } from '../../commerce/domain/ticketing.ts';
import { admissionActivityWindowMs, type AdmissionBatch, type QueueEntry, type QueueStatus } from '../domain/queue.ts';
import { admissionBudget, type AdmissionLimits } from '../domain/rate.ts';

export function saleFor(runtime: TicketingRuntime, eventId: string): Sale {
  const sale = runtime.getSale(eventId);
  if (!sale) throw notFound();
  return sale;
}

export function inventoryKey(eventId: string, offerId: string) {
  return tableKey(eventId, offerId);
}

function soldOut(runtime: TicketingRuntime, sale: Sale): boolean {
  return sale.state === 'SOLD_OUT' || sale.offers.every(offer => {
    const stock = runtime.store.stock.get(inventoryKey(sale.eventId, offer.offerId));
    return (stock?.sold ?? 0) >= offer.capacity;
  });
}

function queueKey(sale: Pick<Sale, 'eventId' | 'saleId'>, sessionId: string) {
  return tableKey(sale.eventId, sale.saleId, sessionId);
}

export function queueStatus(runtime: TicketingRuntime, sale: Sale, sessionId: string): QueueStatus {
  const entry = runtime.store.queue.get(queueKey(sale, sessionId));
  const base = { saleId: sale.saleId, nextPollMs: 5000 };
  if (sale.state === 'CLOSED') return { ...base, state: 'CLOSED' };
  if (sale.state === 'PAUSED') return { ...base, state: 'PAUSED', nextPollMs: 25_000 };
  if (sale.state === 'SOLD_OUT') return { ...base, state: 'SOLD_OUT' };
  if (entry?.permitExpiresAt !== undefined) {
    const hold = entry.reservationId ? runtime.store.reservations.get(entry.reservationId) : undefined;
    const reservationId = hold && (hold.state === 'ACTIVE' || hold.state === 'PAYMENT_PENDING') && hold.cutoffAt > runtime.now()
      ? hold.id : undefined;
    return entry.permitExpiresAt <= runtime.now() && !entry.consumed
      ? { ...base, state: 'EXPIRED' }
      : { ...base, state: 'ADMITTED', permitExpiresAt: new Date(entry.permitExpiresAt).toISOString(),
        ...(reservationId ? { reservationId } : {}) };
  }
  if (soldOut(runtime, sale)) return { ...base, state: 'SOLD_OUT' };
  if (!entry) throw conflict('WAITING_ROOM_REQUIRED', 'Intră în coada vânzării.', true);
  if (sale.state === 'QUEUED' && (runtime.admissionPaused?.(sale.eventId, sale.saleId)
    || runtime.store.admissionRates.get(tableKey(sale.eventId, sale.saleId))?.paused)) {
    return { ...base, state: 'PAUSED', nextPollMs: 25_000 };
  }
  let positionEstimate = 1;
  for (const other of runtime.store.queue.values()) {
    if (other.eventId === sale.eventId && other.saleId === sale.saleId
      && other.ordinal < entry.ordinal && other.permitExpiresAt === undefined) {
      positionEstimate++;
    }
  }
  return { ...base, state: 'WAITING', positionEstimate, nextPollMs: positionEstimate > 5 ? 25_000 : 5000 };
}

export function createAdmission(runtime: TicketingRuntime) {
  let ordinal = 0;
  const recentAdmissions = new Map<string, AdmissionBatch[]>();
  function allocatePermits(sale: Sale, limit: number, now: number) {
    const waiting = Array.from(runtime.store.queue.values()).filter(
      entry => entry.eventId === sale.eventId && entry.saleId === sale.saleId && entry.permitExpiresAt === undefined,
    ).sort((left, right) => left.ordinal - right.ordinal).slice(0, limit);
    for (const entry of waiting) {
      runtime.store.queue.set(queueKey(sale, entry.sessionId), { ...entry, permitExpiresAt: now + runtime.permitMs });
    }
    return waiting.length;
  }
  function recordAdmissions(sale: Sale, issuedAt: number, permits: number) {
    if (permits > 0) {
      const key = tableKey(sale.eventId, sale.saleId);
      const batches = recentAdmissions.get(key)?.filter(batch => batch.issuedAt > issuedAt - admissionActivityWindowMs) ?? [];
      batches.push({ issuedAt, permits });
      recentAdmissions.set(key, batches);
    }
    return permits;
  }
  return {
    findAdmissionBatches({ eventId, saleId }: Pick<Sale, 'eventId' | 'saleId'>, from: number, through: number) {
      return recentAdmissions.get(tableKey(eventId, saleId))?.filter(({ issuedAt }) => issuedAt > from && issuedAt <= through) ?? [];
    },
    joinQueue(sessionId: string, eventId: string) {
      const sale = saleFor(runtime, eventId);
      return runtime.store.transact(() => {
        const key = queueKey(sale, sessionId);
        if (sale.state !== 'CLOSED' && !soldOut(runtime, sale)) {
          const existing = runtime.store.queue.get(key);
          const now = runtime.now();
          const rejoining = existing && !existing.consumed && existing.permitExpiresAt !== undefined
            && existing.permitExpiresAt <= now;
          const entry: QueueEntry = existing && !rejoining ? existing : {
            eventId: sale.eventId, saleId: sale.saleId, sessionId, joinedAt: now, ordinal: ordinal++, consumed: false,
          };
          if (sale.state === 'OPEN' && entry.permitExpiresAt === undefined) {
            runtime.store.queue.set(key, { ...entry, permitExpiresAt: now + runtime.permitMs });
          } else if (!existing || rejoining) {
            runtime.store.queue.set(key, entry);
          }
        }
        return queueStatus(runtime, sale, sessionId);
      });
    },
    getQueue(sessionId: string, eventId: string) {
      return queueStatus(runtime, saleFor(runtime, eventId), sessionId);
    },
    tickAdmissions(eventId: string, limit: number) {
      const sale = saleFor(runtime, eventId);
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid admission budget');
      if (sale.state !== 'QUEUED' || runtime.admissionPaused?.(sale.eventId, sale.saleId) || soldOut(runtime, sale)) return 0;
      const now = runtime.now();
      const permits = runtime.store.transact(() => allocatePermits(sale, limit, now));
      return recordAdmissions(sale, now, permits);
    },
    tickAdaptiveAdmissions(eventId: string, limits: AdmissionLimits) {
      const sale = saleFor(runtime, eventId);
      if (sale.state !== 'QUEUED' || runtime.admissionPaused?.(sale.eventId, sale.saleId) || soldOut(runtime, sale)) return 0;
      const now = runtime.now();
      const granted = runtime.store.transact(() => {
        let outstandingPermits = 0;
        for (const entry of runtime.store.queue.values()) {
          if (entry.eventId === sale.eventId && entry.saleId === sale.saleId && !entry.consumed && (entry.permitExpiresAt ?? 0) > now) {
            outstandingPermits++;
          }
        }
        const availableUnits = sale.offers.reduce((total, offer) => {
          const stock = runtime.store.stock.get(inventoryKey(sale.eventId, offer.offerId));
          return total + Math.max(0, offer.capacity - (stock?.held ?? 0) - (stock?.sold ?? 0));
        }, 0);
        const rateKey = tableKey(sale.eventId, sale.saleId);
        const { permits, ...progress } = admissionBudget({
          ...limits, previous: runtime.store.admissionRates.get(rateKey), now, availableUnits, outstandingPermits,
        });
        runtime.store.admissionRates.set(rateKey, progress);
        return permits > 0 ? allocatePermits(sale, permits, now) : 0;
      });
      return recordAdmissions(sale, now, granted);
    },
  };
}

export function consumePermit(runtime: TicketingRuntime, sale: Sale, sessionId: string, now: number, reservationId: string) {
  if (sale.state === 'PAUSED') throw conflict('WAITING_ROOM_REQUIRED', 'Vânzarea este în pauză.', true);
  if (sale.state === 'CLOSED') throw conflict('SALE_CLOSED', 'Vânzarea este închisă.');
  if (sale.state === 'SOLD_OUT') throw conflict('OUT_OF_STOCK', 'Stocul pentru acest eveniment s-a epuizat.');
  const key = queueKey(sale, sessionId);
  const entry = runtime.store.queue.get(key);
  if (!entry || entry.permitExpiresAt === undefined || entry.consumed) {
    throw conflict('WAITING_ROOM_REQUIRED', 'Ai nevoie de acces la vânzare.', true);
  }
  if (entry.permitExpiresAt <= now) {
    throw conflict('PERMIT_EXPIRED', 'Timpul pentru rezervare a expirat.');
  }
  runtime.store.queue.set(key, { ...entry, consumed: true, reservationId });
}
