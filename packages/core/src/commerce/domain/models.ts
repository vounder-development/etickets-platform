import type { TicketPolicy } from './ticketing.ts';

export type Selection = Readonly<{ offerId: string; offerVersion: number; quantity: number }>;
export type ReserveInput = Selection & Readonly<{ eventId: string }>;
export type ReplaceInput = Selection & Readonly<{ version: number }>;
export type Buyer = Readonly<{ email: string; firstName: string; lastName: string; phone?: string }>;

export type Reservation = Readonly<{
  id: string;
  eventId: string;
  tenantId: string;
  saleId: string;
  eventTitle: string;
  sessionId: string;
  selection: Selection;
  unitPriceMinor: number;
  accessType: string;
  policy: TicketPolicy;
  expiresAt: number;
  cutoffAt: number;
  version: number;
  state: 'ACTIVE' | 'PAYMENT_PENDING' | 'SOLD' | 'RELEASED';
  orderId?: string;
}>;

export type PaymentSignal = 'AUTHORIZED' | 'CAPTURED' | 'REFUSED';
export type AttemptState = 'READY' | 'REFUSED' | 'AUTHORIZED' | 'CAPTURED';
export type PaymentObservation = Readonly<{
  observationId: string;
  attemptId: string;
  outcome: PaymentSignal;
  amountMinor: number;
  currency: string;
  occurredAt: number;
}>;

export type PaymentAttempt = Readonly<{
  id: string;
  orderId: string;
  amountMinor: number;
  token: string;
  state: AttemptState;
  observedAt?: number;
}>;

export type OrderStatus =
  | 'PAYMENT_READY' | 'PAYMENT_VERIFYING' | 'PAYMENT_FAILED'
  | 'TICKETS_ISSUING' | 'TICKETS_READY' | 'EXPIRED' | 'REFUND_PENDING' | 'REFUNDED' | 'SUPPORT_REVIEW';

export type Order = Readonly<{
  id: string;
  reference: string;
  reservationId: string;
  sessionId: string;
  customerId?: string;
  buyer: Buyer;
  attemptId: string;
  capturedAttemptId?: string;
  status: OrderStatus;
  ticketIds: readonly string[];
  createdAt: number;
  lastResendAt?: number;
}>;

export type OrderDetails = Readonly<{
  orderId: string;
  orderReference: string;
  eventId: string;
  eventTitle: string;
  status: OrderStatus;
  paymentStatus: AttemptState;
  nextAction: 'WAIT' | 'REDIRECT' | 'RETRY_PAYMENT' | 'VIEW_TICKETS' | 'CONTACT_SUPPORT' | 'NONE';
  totalMinor: number;
  currency: 'RON';
  createdAt: string;
  quantity: number;
  accessType: string;
  paymentRedirectUrl?: string;
  nextPollMs?: number;
}>;

export type RefundIntent = Readonly<{
  id: string;
  orderId: string;
  attemptId: string;
  amountMinor: number;
  status: 'PENDING' | 'CONFIRMED';
  reason: 'CAPTURED_AFTER_EXPIRY' | 'DUPLICATE_CAPTURE';
}>;

export function reservationView(reservation: Reservation) {
  return {
    reservationId: reservation.id,
    expiresAt: new Date(reservation.expiresAt).toISOString(),
    unitPriceMinor: reservation.unitPriceMinor,
    totalMinor: totalMinor(reservation),
    currency: 'RON' as const,
    version: reservation.version,
    ...reservation.selection,
    eventId: reservation.eventId,
    accessType: reservation.accessType,
    ...(reservation.orderId ? { orderId: reservation.orderId } : {}),
  };
}

export function totalMinor(reservation: Reservation): number {
  return reservation.unitPriceMinor * reservation.selection.quantity;
}

export function orderView(
  order: Order,
  reservation: Reservation,
  attempt: PaymentAttempt,
  paymentUrl: (token: string) => string,
  now: number,
): OrderDetails {
  const status = reservation.state === 'RELEASED'
    && (order.status === 'PAYMENT_READY' || order.status === 'PAYMENT_FAILED')
    ? 'EXPIRED'
    : order.status;
  const nextAction = {
    PAYMENT_READY: 'REDIRECT',
    PAYMENT_VERIFYING: 'WAIT',
    PAYMENT_FAILED: reservation.expiresAt > now ? 'RETRY_PAYMENT' : 'NONE',
    TICKETS_ISSUING: 'WAIT',
    TICKETS_READY: 'VIEW_TICKETS',
    EXPIRED: 'NONE',
    REFUND_PENDING: 'WAIT',
    REFUNDED: 'NONE',
    SUPPORT_REVIEW: 'CONTACT_SUPPORT',
  } as const;
  return {
    orderId: order.id,
    orderReference: order.reference,
    eventId: reservation.eventId,
    eventTitle: reservation.eventTitle,
    status,
    paymentStatus: attempt.state,
    nextAction: nextAction[status],
    totalMinor: totalMinor(reservation),
    currency: 'RON',
    quantity: reservation.selection.quantity,
    accessType: reservation.accessType,
    createdAt: new Date(order.createdAt).toISOString(),
    ...(status === 'PAYMENT_READY' ? { paymentRedirectUrl: paymentUrl(attempt.token) } : {}),
    ...(nextAction[status] === 'WAIT' ? { nextPollMs: 2500 } : {}),
  };
}
