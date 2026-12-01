import type { QueueEntry } from '../../admission/domain/queue.ts';
import type { AdmissionProgress } from '../../admission/domain/rate.ts';
import type { MailMessage } from '../../communications/domain/message.ts';
import type { Invitation, Ticket } from '../../fulfillment/domain/ticket.ts';
import type { Order, PaymentAttempt, RefundIntent, Reservation } from '../domain/models.ts';
import { conflict, invalid, type Sale, type Stock } from '../domain/ticketing.ts';

export interface Table<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  delete(key: string): void;
  values(): Iterable<T>;
}

export type ResourceProof = Readonly<{
  purpose: 'ORDER_ACCESS' | 'TICKET_INVITATION' | 'TICKET_ACCESS';
  resourceId: string;
  email: string;
  expiresAt: number;
  holderVersion?: number;
  consumed?: boolean;
}>;

type Repeat = Readonly<{ fingerprint: string; outcome: unknown }>;

export type OrderCaptured = Readonly<{
  id: string;
  type: 'OrderCaptured';
  version: 1;
  occurredAt: string;
  tenantId: string;
  aggregateId: string;
  correlationId: string;
  payload: Readonly<{ orderId: string }>;
  processed?: boolean;
}>;

export interface TicketingStore {
  stock: Table<Stock>;
  queue: Table<QueueEntry>;
  admissionRates: Table<AdmissionProgress>;
  reservations: Table<Reservation>;
  orders: Table<Order>;
  orderReferences: Table<string>;
  attempts: Table<PaymentAttempt>;
  paymentTokens: Table<string>;
  observations: Table<string>;
  refunds: Table<RefundIntent>;
  events: Table<OrderCaptured>;
  tickets: Table<Ticket>;
  ticketUnits: Table<string>;
  scanCredentials: Table<string>;
  invitations: Table<Invitation>;
  proofs: Table<ResourceProof>;
  orderGrants: Table<boolean>;
  ticketGrants: Table<number>;
  mail: Table<MailMessage>;
  cooldowns: Table<number>;
  repeats: Table<Repeat>;
  scans: Table<Repeat>;
  transact<T>(work: () => T): T;
}

export type TicketingRuntime = Readonly<{
  store: TicketingStore;
  now: () => number;
  id: () => string;
  token: () => string;
  hash: (value: string) => string;
  getSale: (eventId: string) => Sale | undefined;
  admissionPaused?: (eventId: string, saleId: string) => boolean;
  paymentUrl: (token: string) => string;
  holdMs: number;
  permitMs: number;
  paymentGraceMs: number;
}>;

export function tableKey(...parts: string[]): string {
  return JSON.stringify(parts);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, part: unknown) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return part;
    return Object.fromEntries(Object.entries(part).sort(([left], [right]) => left.localeCompare(right)));
  });
}

export function idempotent<T>(
  runtime: TicketingRuntime,
  actorId: string,
  operation: string,
  key: string,
  payload: unknown,
  execute: () => T,
): T {
  if (typeof key !== 'string' || !/^[!#-~]{1,128}$/u.test(key)) {
    throw invalid('Trimite o cheie Idempotency-Key validă.');
  }
  const id = tableKey(actorId, operation, key);
  const fingerprint = runtime.hash(canonicalJson(payload));
  return runtime.store.transact(() => {
    const previous = runtime.store.repeats.get(id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost deja folosită pentru o altă cerere.');
      }
      return structuredClone(previous.outcome) as T;
    }
    const outcome = execute();
    runtime.store.repeats.set(id, { fingerprint, outcome: structuredClone(outcome) });
    return outcome;
  });
}
