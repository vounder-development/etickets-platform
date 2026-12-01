import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createAdmission } from '../../../core/src/admission/application/queue.ts';
import { createAccess } from '../../../core/src/commerce/application/access.ts';
import { createOrders } from '../../../core/src/commerce/application/orders.ts';
import { createReservations } from '../../../core/src/commerce/application/reservations.ts';
import type { TicketingRuntime } from '../../../core/src/commerce/application/store.ts';
import type { PaymentObservation, PaymentSignal } from '../../../core/src/commerce/domain/models.ts';
import type { Sale } from '../../../core/src/commerce/domain/ticketing.ts';
import { createTickets, processFulfillment } from '../../../core/src/fulfillment/application/tickets.ts';
import { createMemoryTicketingStore } from './store.ts';

export type { PaymentObservation, PaymentSignal } from '../../../core/src/commerce/domain/models.ts';
export { TicketingError, type Actor, type Sale } from '../../../core/src/commerce/domain/ticketing.ts';

type Options = Readonly<{
  getSale: (eventId: string) => Sale | undefined;
  admissionPaused?: (eventId: string, saleId: string) => boolean;
  clock?: () => number;
  id?: () => string;
  paymentUrl?: (token: string) => string;
  holdMs?: number;
  permitMs?: number;
  paymentGraceMs?: number;
  autoProcess?: boolean;
  captureOnStart?: boolean;
}>;

export function createLocalTicketing(options: Options) {
  const store = createMemoryTicketingStore();
  const runtime: TicketingRuntime = {
    store,
    getSale: options.getSale,
    admissionPaused: options.admissionPaused,
    now: options.clock ?? Date.now,
    id: options.id ?? randomUUID,
    token: () => randomBytes(32).toString('base64url'),
    hash: value => createHash('sha256').update(value).digest('base64url'),
    paymentUrl: options.paymentUrl ?? (token => `/v1/local/payment/${token}`),
    holdMs: options.holdMs ?? 600_000,
    permitMs: options.permitMs ?? 180_000,
    paymentGraceMs: options.paymentGraceMs ?? 300_000,
  };
  const reservations = createReservations(runtime);
  const orders = createOrders(runtime, reservations.expireReservations);
  const process = () => processFulfillment(runtime);
  return {
    ...createAdmission(runtime),
    hasActiveHold(eventId: string) {
      return [...store.reservations.values()].some(hold => hold.eventId === eventId &&
        (hold.state === 'ACTIVE' || hold.state === 'PAYMENT_PENDING') && hold.cutoffAt > runtime.now());
    },
    ...reservations,
    ...orders,
    ...createTickets(runtime),
    ...createAccess(runtime),
    startOrder(...[actor, input, key]: Parameters<typeof orders.startOrder>) {
      const order = orders.startOrder(actor, input, key);
      if (!options.captureOnStart) return order;
      if (order.status === 'PAYMENT_READY') {
        const payment = store.orders.get(order.orderId);
        const attempt = payment && store.attempts.get(payment.attemptId);
        if (!attempt) throw new Error('The simulated order has no payment attempt');
        orders.simulatePayment(attempt.token, 'CAPTURED');
      }
      if (options.autoProcess !== false) process();
      return orders.getOrder(actor, order.orderId);
    },
    observePayment(input: PaymentObservation) {
      orders.observePayment(input);
      if (options.autoProcess !== false) process();
    },
    simulatePayment(token: string, outcome: PaymentSignal) {
      const result = orders.simulatePayment(token, outcome);
      if (options.autoProcess !== false) process();
      return result;
    },
    processFulfillment: process,
    readMail() {
      return structuredClone(Array.from(store.mail.values()));
    },
  };
}

export type LocalTicketing = ReturnType<typeof createLocalTicketing>;
