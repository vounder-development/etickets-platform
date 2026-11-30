import { sendMail, sendResourceLink } from '../../communications/application/mail.ts';
import { orderView, totalMinor, type Buyer, type Order, type PaymentAttempt, type PaymentObservation, type PaymentSignal, type Reservation } from '../domain/models.ts';
import { conflict, invalid, normalizedEmail, normalizedName, notFound, type Actor } from '../domain/ticketing.ts';
import { ownedReservation, requireReservation, settleReservation } from './reservations.ts';
import { idempotent, tableKey, type TicketingRuntime } from './store.ts';

export function canReadOrder(runtime: TicketingRuntime, actor: Actor, order: Order) {
  return order.sessionId === actor.sessionId
    || (actor.customerId !== undefined && order.customerId === actor.customerId)
    || runtime.store.orderGrants.get(tableKey(actor.sessionId, order.id)) === true;
}

export function ownedOrder(runtime: TicketingRuntime, actor: Actor, orderId: string) {
  const order = runtime.store.orders.get(orderId);
  if (!order || !canReadOrder(runtime, actor, order)) throw notFound();
  return order;
}

function attemptFor(runtime: TicketingRuntime, attemptId: string) {
  const attempt = runtime.store.attempts.get(attemptId);
  if (!attempt) throw notFound();
  return attempt;
}

function newAttempt(runtime: TicketingRuntime, orderId: string, reservation: Reservation): PaymentAttempt {
  const attempt: PaymentAttempt = {
    id: runtime.id(), orderId, amountMinor: totalMinor(reservation), token: runtime.token(), state: 'READY',
  };
  runtime.store.paymentTokens.set(runtime.hash(attempt.token), attempt.id);
  runtime.store.attempts.set(attempt.id, attempt);
  return attempt;
}

function recordRefund(runtime: TicketingRuntime, order: Order, attempt: PaymentAttempt, afterExpiry: boolean) {
  runtime.store.refunds.set(attempt.id, {
    id: runtime.id(),
    orderId: order.id,
    attemptId: attempt.id,
    amountMinor: attempt.amountMinor,
    status: 'PENDING',
    reason: afterExpiry ? 'CAPTURED_AFTER_EXPIRY' : 'DUPLICATE_CAPTURE',
  });
  if (afterExpiry) {
    runtime.store.orders.set(order.id, { ...order, status: 'REFUND_PENDING', capturedAttemptId: attempt.id });
    sendMail(runtime, 'REFUND_UPDATE', order.buyer.email, order.id);
  }
}

function applyObservation(runtime: TicketingRuntime, input: PaymentObservation) {
  const { attemptId, amountMinor, currency, outcome, occurredAt, observationId } = input;
  if (!['AUTHORIZED', 'CAPTURED', 'REFUSED'].includes(outcome)
    || !Number.isSafeInteger(occurredAt) || occurredAt > runtime.now()) {
    throw invalid('Semnalul de plată este invalid.');
  }
  const dedupeKey = tableKey(attemptId, observationId);
  const fingerprint = runtime.hash(JSON.stringify([amountMinor, currency, outcome, occurredAt]));
  const previous = runtime.store.observations.get(dedupeKey);
  if (previous !== undefined) {
    if (previous !== fingerprint) throw conflict('PAYMENT_UNCERTAIN', 'Semnalul de plată necesită verificare.');
    return;
  }
  const attempt = attemptFor(runtime, attemptId);
  const order = runtime.store.orders.get(attempt.orderId);
  if (!order) throw new Error('Payment attempt order not found');
  const reservation = requireReservation(runtime, order.reservationId);
  runtime.store.observations.set(dedupeKey, fingerprint);
  if (attempt.amountMinor !== amountMinor || currency !== 'RON') {
    if (order.status !== 'TICKETS_READY' && order.status !== 'TICKETS_ISSUING' && !order.capturedAttemptId) {
      runtime.store.orders.set(order.id, { ...order, status: 'SUPPORT_REVIEW' });
    }
    return;
  }
  if (attempt.state === 'CAPTURED') return;
  if (outcome === 'CAPTURED') {
    runtime.store.attempts.set(attempt.id, { ...attempt, state: 'CAPTURED', observedAt: occurredAt });
    if (order.capturedAttemptId || order.attemptId !== attempt.id) {
      recordRefund(runtime, order, attempt, false);
      return;
    }
    if (reservation.state !== 'PAYMENT_PENDING' || occurredAt >= reservation.cutoffAt) {
      if (reservation.state === 'PAYMENT_PENDING') settleReservation(runtime, reservation, 'RELEASED');
      recordRefund(runtime, order, attempt, true);
      return;
    }
    settleReservation(runtime, reservation, 'SOLD');
    runtime.store.orders.set(order.id, { ...order, capturedAttemptId: attempt.id, status: 'TICKETS_ISSUING' });
    const id = runtime.id();
    runtime.store.events.set(id, {
      id,
      type: 'OrderCaptured',
      version: 1,
      occurredAt: new Date(occurredAt).toISOString(),
      tenantId: reservation.tenantId,
      aggregateId: order.id,
      correlationId: attempt.id,
      payload: { orderId: order.id },
    });
    sendResourceLink(runtime, {
      kind: 'ORDER_CONFIRMATION',
      purpose: 'ORDER_ACCESS',
      recipient: order.buyer.email,
      resourceId: order.id,
      expiresAt: runtime.now() + 86_400_000,
    });
    return;
  }
  if (attempt.state === 'REFUSED' || (attempt.observedAt !== undefined && occurredAt < attempt.observedAt)) return;
  runtime.store.attempts.set(attempt.id, { ...attempt, state: outcome, observedAt: occurredAt });
  if (order.attemptId !== attempt.id || order.status === 'SUPPORT_REVIEW') return;
  runtime.store.orders.set(order.id, { ...order, status: outcome === 'REFUSED' ? 'PAYMENT_FAILED' : 'PAYMENT_VERIFYING' });
}

export function createOrders(runtime: TicketingRuntime, expireReservations: (eventId?: string) => number) {
  function getOrder(actor: Actor, orderId: string) {
    const order = ownedOrder(runtime, actor, orderId);
    let reservation = requireReservation(runtime, order.reservationId);
    if (reservation.cutoffAt <= runtime.now() && reservation.state === 'PAYMENT_PENDING') {
      expireReservations(reservation.eventId);
      reservation = requireReservation(runtime, order.reservationId);
    }
    return orderView(order, reservation, attemptFor(runtime, order.attemptId), runtime.paymentUrl, runtime.now());
  }

  function getSimulatedPayment(token: string) {
    const attemptId = runtime.store.paymentTokens.get(runtime.hash(token));
    if (!attemptId) throw notFound();
    const attempt = attemptFor(runtime, attemptId);
    return {
      attemptId: attempt.id,
      orderId: attempt.orderId,
      amountMinor: attempt.amountMinor,
      currency: 'RON',
      status: attempt.state,
    };
  }

  return {
    getOrder,
    getSimulatedPayment,
    paymentPressure(eventId: string) {
      let unclearOrders = 0;
      let oldestUnclearMs = 0;
      const now = runtime.now();
      for (const order of runtime.store.orders.values()) {
        const reservation = requireReservation(runtime, order.reservationId);
        if (reservation.eventId !== eventId) continue;
        if (order.status === 'PAYMENT_VERIFYING' || order.status === 'SUPPORT_REVIEW') {
          unclearOrders++;
          oldestUnclearMs = Math.max(oldestUnclearMs, now - (attemptFor(runtime, order.attemptId).observedAt ?? order.createdAt));
        }
      }
      return { unclearOrders, oldestUnclearMs };
    },
    listOrders(actor: Actor) {
      return Array.from(runtime.store.orders.values()).filter(order => canReadOrder(runtime, actor, order))
        .sort((first, second) => second.createdAt - first.createdAt).map(order => getOrder(actor, order.id));
    },
    startOrder(actor: Actor, input: { reservationId: string; reservationVersion?: number; buyer: Buyer }, key: string) {
      const reservation = ownedReservation(runtime, actor.sessionId, input.reservationId);
      const buyer: Buyer = {
        firstName: normalizedName(input.buyer?.firstName),
        lastName: normalizedName(input.buyer?.lastName),
        email: normalizedEmail(input.buyer?.email),
      };
      expireReservations(reservation.eventId);
      const orderId = idempotent(runtime, actor.sessionId, 'start-order', key,
        { reservationId: input.reservationId, buyer, ...(input.reservationVersion === undefined ? {} : { reservationVersion: input.reservationVersion }) }, () => {
          const current = ownedReservation(runtime, actor.sessionId, input.reservationId);
          if (current.orderId) {
            const existing = ownedOrder(runtime, actor, current.orderId);
            if (existing.buyer.email !== buyer.email || existing.buyer.firstName !== buyer.firstName
              || existing.buyer.lastName !== buyer.lastName) {
              throw conflict('ORDER_EXISTS', 'Există deja o comandă pentru această rezervare.');
            }
            return current.orderId;
          }
          if (current.state !== 'ACTIVE' || current.expiresAt <= runtime.now()) {
            throw conflict('RESERVATION_EXPIRED', 'Rezervarea a expirat.');
          }
          if (input.reservationVersion !== undefined && input.reservationVersion !== current.version) {
            throw conflict('RESERVATION_CHANGED', 'Rezervarea a fost modificată. Verifică din nou sumarul.');
          }
          const id = runtime.id();
          const reference = `EPS-${id.replaceAll('-', '').toUpperCase()}`;
          const attempt = newAttempt(runtime, id, current);
          runtime.store.reservations.set(current.id, {
            ...current,
            orderId: id,
            state: 'PAYMENT_PENDING',
            cutoffAt: current.expiresAt + runtime.paymentGraceMs,
            version: current.version + 1,
          });
          runtime.store.orders.set(id, {
            id,
            reference,
            reservationId: current.id,
            sessionId: actor.sessionId,
            ...(actor.customerId ? { customerId: actor.customerId } : {}),
            buyer,
            status: 'PAYMENT_READY',
            attemptId: attempt.id,
            ticketIds: [],
            createdAt: runtime.now(),
          });
          runtime.store.orderReferences.set(reference, id);
          return id;
        });
      return getOrder(actor, orderId);
    },
    retryPayment(actor: Actor, orderId: string, key: string) {
      const order = ownedOrder(runtime, actor, orderId);
      expireReservations(requireReservation(runtime, order.reservationId).eventId);
      idempotent(runtime, actor.sessionId, 'retry-payment', key, { orderId }, () => {
        const current = ownedOrder(runtime, actor, orderId);
        const reservation = requireReservation(runtime, current.reservationId);
        if (reservation.state !== 'PAYMENT_PENDING' || reservation.expiresAt <= runtime.now()) {
          throw conflict('RESERVATION_EXPIRED', 'Rezervarea a expirat.');
        }
        if (current.status !== 'PAYMENT_FAILED' || attemptFor(runtime, current.attemptId).state !== 'REFUSED') {
          throw conflict('PAYMENT_UNCERTAIN', 'Încercarea de plată trebuie clarificată înainte de o nouă plată.');
        }
        const attempt = newAttempt(runtime, orderId, reservation);
        runtime.store.orders.set(orderId, { ...current, attemptId: attempt.id, status: 'PAYMENT_READY' });
        return orderId;
      });
      return getOrder(actor, orderId);
    },
    observePayment(input: PaymentObservation) {
      runtime.store.transact(() => applyObservation(runtime, input));
    },
    simulatePayment(token: string, outcome: PaymentSignal) {
      const payment = getSimulatedPayment(token);
      runtime.store.transact(() => applyObservation(runtime, {
        observationId: runtime.id(),
        attemptId: payment.attemptId,
        outcome,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        occurredAt: runtime.now(),
      }));
      return { orderId: payment.orderId };
    },
    confirmRefund(orderId: string, attemptId?: string) {
      const order = runtime.store.orders.get(orderId);
      if (!order) throw notFound();
      const refund = runtime.store.refunds.get(attemptId ?? order.capturedAttemptId ?? '');
      if (refund?.orderId !== order.id) throw notFound();
      if (refund.status === 'CONFIRMED') return;
      runtime.store.transact(() => {
        runtime.store.refunds.set(refund.attemptId, { ...refund, status: 'CONFIRMED' });
        if (order.status === 'REFUND_PENDING' && order.capturedAttemptId === refund.attemptId) {
          runtime.store.orders.set(order.id, { ...order, status: 'REFUNDED' });
        }
        sendMail(runtime, 'REFUND_UPDATE', order.buyer.email, order.id);
      });
    },
  };
}
