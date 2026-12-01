import { conflict, notFound, TicketingError } from '../../commerce/domain/ticketing.ts';
import type { ReservationStore } from '../../commerce/application/persistent-reservations.ts';
import type { EventDetails } from '../../catalog/domain/event.ts';
import { admissionActivityWindowMs, type AdmissionBatch } from '../domain/queue.ts';

export type QueueScope = Readonly<{ eventId: string; saleId: string }>;
export type QueueControl = Readonly<{ paused: boolean; version: number; updatedAt?: string; reason?: string }>;
export type QueueControlInput = Readonly<{
  saleId: string; paused: boolean; version: number; reason: string;
}>;
type ChangeKey = QueueScope & Readonly<{ operatorId: string; requestKey: string }>;
type QueueChange = Readonly<{ input: QueueControlInput; result: Required<QueueControl> }>;

export interface QueueControlStore extends Pick<ReservationStore, 'readSale'> {
  eventIds(operatorId: string): Promise<string[]>;
  readControl(scope: QueueScope): Promise<QueueControl | undefined>;
  findAdmissionBatches(scope: QueueScope, from: number, through: number): Promise<AdmissionBatch[]>;
  readChange(key: ChangeKey): Promise<QueueChange | undefined>;
  writeChange(key: ChangeKey, change: QueueChange, sale: { revision: number; tenantId: string }): Promise<boolean>;
}

const initial: QueueControl = { paused: false, version: 0 };
const changed = () => conflict('QUEUE_CONTROL_CHANGED', 'Starea cozii s-a schimbat. Verifică starea actuală și încearcă din nou.');

export function queueConfiguredSale(event: EventDetails, queuedEventIds: ReadonlySet<string>): EventDetails {
  return event.saleState === 'OPEN' && event.offers.length && queuedEventIds.has(event.eventId)
    ? { ...event, saleState: 'QUEUED' } : event;
}

export function createQueueControl(store: QueueControlStore, clock: () => number) {
  return {
    async list(operatorId: string) {
      const eventIds = await store.eventIds(operatorId);
      const sales = await Promise.all(eventIds.map(id => store.readSale(id)));
      const through = clock();
      const from = through - admissionActivityWindowMs;
      return (await Promise.all(sales.map(async sale => {
        if (sale?.event.saleState !== 'QUEUED') return;
        const { eventId, saleId, name } = sale.event;
        const scope = { eventId, saleId };
        const [control, batches] = await Promise.all([store.readControl(scope), store.findAdmissionBatches(scope, from, through)]);
        const permitsIssued = batches.reduce((total, batch) => total + batch.permits, 0);
        const latest = batches.reduce((maximum, batch) => Math.max(maximum, batch.issuedAt), -1);
        const activity = { permitsIssued, windowSeconds: admissionActivityWindowMs / 1000,
          ...(latest < 0 ? {} : { lastPermitAt: new Date(latest).toISOString() }) };
        return { ...scope, name, ...(control ?? initial), activity };
      }))).flatMap(event => event ? [event] : []);
    },
    async update(operatorId: string, eventId: string, input: QueueControlInput, requestKey: string) {
      if (!(await store.eventIds(operatorId)).includes(eventId)) {
        throw new TicketingError(403, 'FORBIDDEN', 'Contul nu poate opera coada acestui eveniment.');
      }
      const sale = await store.readSale(eventId);
      if (!sale) throw notFound();
      if (sale.event.saleState !== 'QUEUED' || sale.event.saleId !== input.saleId) throw changed();
      const key = { eventId, saleId: input.saleId, operatorId, requestKey };
      const view = (control: QueueControl) => ({ eventId, saleId: input.saleId, name: sale.event.name, ...control });
      async function replay() {
        const previous = await store.readChange(key);
        if (!previous) return;
        if (previous.input.version !== input.version || previous.input.paused !== input.paused || previous.input.reason !== input.reason) {
          throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
        }
        return view(previous.result);
      }
      const previous = await replay();
      if (previous) return previous;
      const control = await store.readControl(key) ?? initial;
      if (input.version !== control.version) {
        const concurrent = await replay();
        if (concurrent) return concurrent;
        throw changed();
      }
      if (control.paused === input.paused) return view(control);
      const result = { paused: input.paused, version: control.version + 1, updatedAt: new Date(clock()).toISOString(), reason: input.reason };
      if (await store.writeChange(key, { input, result }, { revision: sale.revision, tenantId: sale.event.tenantId })) return view(result);
      const concurrent = await replay();
      if (concurrent) return concurrent;
      throw changed();
    },
  };
}
