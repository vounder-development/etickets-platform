import { admissionTickWindowMs, type QueueStatus } from '../domain/queue.ts';
import { saleAt, type ReservationPermit, type ReservationStore } from '../../commerce/application/persistent-reservations.ts';
import type { Reservation } from '../../commerce/domain/models.ts';
import { conflict, invalid, notFound, type Sale } from '../../commerce/domain/ticketing.ts';
import type { QueueControlStore } from './queue-control.ts';

type Scope = Readonly<{ eventId: string; saleId: string; sessionId: string }>;
export type WaitingEntry = Scope & Readonly<{ kind: 'QUEUE_ENTRY'; joinedAt: number; entryId: string }>;
type IssuedPermit = ReservationPermit & Readonly<{ kind: 'PERMIT' }>;
export type AdmissionEntry = WaitingEntry | IssuedPermit;
export type WaitingCandidate = Readonly<{ sessionId: string; joinedAt: number }>;
export type AdmissionWrite = Readonly<{
  entry: AdmissionEntry;
  previous?: AdmissionEntry;
  previousHoldState?: 'SOLD';
  revision: number;
  tenantId: string;
  now: number;
  tickWindow?: number;
  controlVersion?: number;
}>;

export interface AdmissionStore extends Pick<ReservationStore, 'readSale' | 'readStock' | 'readReservation'>, Pick<QueueControlStore, 'readControl'> {
  readEntry(scope: Scope): Promise<AdmissionEntry | undefined>;
  findWaiting(eventId: string, saleId: string): Promise<WaitingCandidate[]>;
  writeEntry(input: AdmissionWrite): Promise<boolean>;
}

const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const joinAttempts = 4;

function queueStatus(saleId: string, state: QueueStatus['state'], expiresAt?: number): QueueStatus {
  return {
    saleId, state, nextPollMs: state === 'WAITING' || state === 'PAUSED' ? 25_000 : 5_000,
    ...(expiresAt === undefined ? {} : { permitExpiresAt: new Date(expiresAt).toISOString() }),
  };
}

function closedStatus(sale: Sale) {
  if (sale.state === 'CLOSED' || sale.state === 'PAUSED' || sale.state === 'SOLD_OUT') return queueStatus(sale.saleId, sale.state);
}

function permitStatus(permit: IssuedPermit, now: number, hold?: Reservation): QueueStatus {
  if (permit.consumedAt === undefined && permit.expiresAt <= now) return queueStatus(permit.saleId, 'EXPIRED');
  const admitted = queueStatus(permit.saleId, 'ADMITTED', permit.expiresAt);
  if (hold?.state !== 'ACTIVE' && hold?.state !== 'PAYMENT_PENDING') return admitted;
  return hold.cutoffAt > now ? { ...admitted, reservationId: hold.id } : queueStatus(permit.saleId, 'EXPIRED');
}

export function createPersistentAdmission(store: AdmissionStore, {
  clock, id, permitMs = 180_000, allowRepeatOrders = false, releaseExpiredHold,
}: { clock: () => number; id: () => string; permitMs?: number; allowRepeatOrders?: boolean;
  releaseExpiredHold?: (reservationId: string) => Promise<boolean> }) {
  if (!Number.isSafeInteger(permitMs) || permitMs <= 0) throw new Error('A positive permit duration is required');

  async function saleFor(eventId: string) {
    if (!idPattern.test(eventId)) throw invalid('Identificatorul evenimentului este invalid.');
    const published = await store.readSale(eventId);
    if (!published) throw notFound();
    return { revision: published.revision, sale: saleAt(published.event, clock()) };
  }

  async function inventory(sale: Sale) {
    const stock = await Promise.all(sale.offers.map(async offer => {
      const row = await store.readStock({ eventId: sale.eventId, offerId: offer.offerId, offerVersion: offer.version });
      if (!row || row.tenantId !== sale.tenantId || row.capacity !== offer.capacity || row.eventId !== sale.eventId
        || row.offerId !== offer.offerId || row.offerVersion !== offer.version) {
        throw conflict('INVENTORY_UNAVAILABLE', 'Stocul este indisponibil momentan. Încearcă din nou.', true);
      }
      return row;
    }));
    return { soldOut: stock.every(row => row.sold >= row.capacity), hasAvailable: stock.some(row => row.available > 0) };
  }

  function scopeFor(sale: Sale, sessionId: string): Scope {
    if (!idPattern.test(sessionId)) throw invalid('Sesiunea este invalidă.');
    return { eventId: sale.eventId, saleId: sale.saleId, sessionId };
  }

  function issue(scope: Scope, now: number): IssuedPermit {
    return { ...scope, kind: 'PERMIT', permitId: id(), expiresAt: now + permitMs };
  }

  async function holdFor(permit: IssuedPermit, tenantId: string) {
    if (permit.consumedAt === undefined || !permit.reservationId || !idPattern.test(permit.reservationId)) return undefined;
    const hold = await store.readReservation(permit.reservationId);
    if (hold?.id !== permit.reservationId || hold.tenantId !== tenantId || hold.sessionId !== permit.sessionId
      || hold.eventId !== permit.eventId || hold.saleId !== permit.saleId) return undefined;
    return hold;
  }

  async function waitingStatus(sale: Sale) {
    return queueStatus(sale.saleId, sale.state === 'QUEUED' && (await store.readControl(sale))?.paused ? 'PAUSED' : 'WAITING');
  }

  return {
    async joinQueue(sessionId: string, eventId: string) {
      for (let attempt = 0; attempt < joinAttempts; attempt++) {
        const { sale, revision } = await saleFor(eventId);
        const closed = closedStatus(sale);
        if (closed) return closed;
        const scope = scopeFor(sale, sessionId);
        const previous = await store.readEntry(scope);
        let previousHoldState: 'SOLD' | undefined;
        if (previous?.kind === 'PERMIT') {
          const hold = await holdFor(previous, sale.tenantId);
          if (releaseExpiredHold && hold?.state === 'ACTIVE' && hold.cutoffAt <= clock()) {
            await releaseExpiredHold(hold.id);
            continue;
          }
          const unusedExpired = previous.consumedAt === undefined && previous.reservationId === undefined && previous.expiresAt <= clock();
          if (allowRepeatOrders && hold?.state === 'SOLD') previousHoldState = 'SOLD';
          if (!unusedExpired && hold?.state !== 'RELEASED' && !previousHoldState) return permitStatus(previous, clock(), hold);
        }
        if ((await inventory(sale)).soldOut) return queueStatus(sale.saleId, 'SOLD_OUT');
        const now = clock();
        if (sale.state === 'QUEUED' && previous?.kind === 'QUEUE_ENTRY') return waitingStatus(sale);
        const entry: AdmissionEntry = sale.state === 'OPEN' ? issue(scope, now)
          : { ...scope, kind: 'QUEUE_ENTRY', joinedAt: now, entryId: id() };
        if (await store.writeEntry({ entry, previous, revision, tenantId: sale.tenantId, now,
          ...(previousHoldState ? { previousHoldState } : {}) })) {
          return entry.kind === 'PERMIT' ? permitStatus(entry, now) : waitingStatus(sale);
        }
      }
      throw conflict('ADMISSION_BUSY', 'Admiterea este ocupată momentan. Încearcă din nou.', true);
    },

    async getQueue(sessionId: string, eventId: string) {
      const { sale } = await saleFor(eventId);
      const closed = closedStatus(sale);
      if (closed) return closed;
      const entry = await store.readEntry(scopeFor(sale, sessionId));
      if (entry?.kind === 'PERMIT') {
        const hold = await holdFor(entry, sale.tenantId);
        return permitStatus(entry, clock(), hold);
      }
      if ((await inventory(sale)).soldOut) return queueStatus(sale.saleId, 'SOLD_OUT');
      if (entry && sale.state === 'QUEUED') return waitingStatus(sale);
      throw conflict('WAITING_ROOM_REQUIRED', 'Intră în coada vânzării.', true);
    },

    async tick(eventId: string, scheduledAt = clock()) {
      const tickWindow = Math.floor(scheduledAt / admissionTickWindowMs) * admissionTickWindowMs;
      function currentWindow(now: number) { return now >= scheduledAt && now < tickWindow + admissionTickWindowMs; }
      if (!Number.isSafeInteger(scheduledAt) || scheduledAt < 0 || !currentWindow(clock())) return 0;
      const { sale, revision } = await saleFor(eventId);
      if (sale.state !== 'QUEUED') return 0;
      const control = await store.readControl(sale);
      if (control?.paused || !(await inventory(sale)).hasAvailable) return 0;
      const candidates = await store.findWaiting(sale.eventId, sale.saleId);
      for (const candidate of candidates) {
        const scope = scopeFor(sale, candidate.sessionId);
        const previous = await store.readEntry(scope);
        if (previous?.kind !== 'QUEUE_ENTRY' || previous.joinedAt !== candidate.joinedAt) continue;
        const now = clock();
        if (!currentWindow(now)) return 0;
        const applied = await store.writeEntry({
          entry: issue(scope, now), previous, revision, tenantId: sale.tenantId, now, tickWindow, controlVersion: control?.version ?? 0,
        });
        return applied ? 1 : 0;
      }
      return 0;
    },
  };
}
