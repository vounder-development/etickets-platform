import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalTicketing, TicketingError, type Sale } from '../../packages/adapters/local/src/ticketing.ts';
import { admissionBudget } from '../../packages/core/src/admission/domain/rate.ts';

const buyer = { firstName: 'Maria', lastName: 'Pop', email: 'maria@example.com' };
const purchaser = { sessionId: 'purchaser' };
const selection = { eventId: 'event', offerId: 'standard', offerVersion: 1, quantity: 1 };

function fixture(options: { queue?: boolean; policy?: boolean; autoProcess?: boolean; capacity?: number } = {}) {
  let now = Date.parse('2027-01-01T09:00:00Z');
  const sale: Sale = {
    eventId: 'event', tenantId: 'tenant', saleId: 'sale', title: 'EPS Festival',
    state: options.queue ? 'QUEUED' : 'OPEN',
    policy: { assignmentRequired: !!options.policy, onlineCheckInRequired: !!options.policy },
    offers: [
      { offerId: 'standard', version: 1, capacity: options.capacity ?? 1, unitPriceMinor: 15900, maxQuantity: 4, accessType: 'STANDARD' },
      { offerId: 'vip', version: 1, capacity: 1, unitPriceMinor: 34900, maxQuantity: 4, accessType: 'VIP' },
    ],
  };
  const ticketing = createLocalTicketing({
    getSale: eventId => eventId === sale.eventId ? sale : undefined, clock: () => now,
    holdMs: 1000, permitMs: 500, paymentGraceMs: 500, autoProcess: options.autoProcess,
  });
  return {
    ticketing,
    advance: (milliseconds: number) => { now += milliseconds; },
    now: () => now,
  };
}

type Ticketing = ReturnType<typeof createLocalTicketing>;

function startOrder(ticketing: Ticketing, quantity = 1) {
  ticketing.joinQueue(purchaser.sessionId, selection.eventId);
  const hold = ticketing.reserve(purchaser.sessionId, { ...selection, quantity }, 'hold');
  const order = ticketing.startOrder(purchaser, { reservationId: hold.reservationId, buyer }, 'order');
  assert.ok(order.paymentRedirectUrl);
  const token = order.paymentRedirectUrl.split('/').at(-1);
  assert.ok(token);
  return { hold, order, token };
}

function errorCode(code: string) {
  return (error: unknown) => error instanceof TicketingError && error.code === code;
}

test('queue admission remains idempotent and a competing reservation cannot consume the final unit twice', async () => {
  const { ticketing } = fixture({ queue: true });
  assert.equal(ticketing.joinQueue('first', 'event').positionEstimate, 1);
  assert.equal(ticketing.joinQueue('second', 'event').positionEstimate, 2);
  assert.equal(ticketing.joinQueue('first', 'event').positionEstimate, 1);
  assert.equal(ticketing.tickAdmissions('event', 2), 2);
  assert.equal(ticketing.tickAdmissions('event', 2), 0);
  const results = await Promise.allSettled(['first', 'second'].map(async sessionId =>
    ticketing.reserve(sessionId, selection, 'same-key')));
  assert.equal(results[0]?.status, 'fulfilled');
  assert.equal(results[1]?.status, 'rejected');
  assert.ok(errorCode('OUT_OF_STOCK')(results[1]?.status === 'rejected' && results[1].reason));
  assert.equal(ticketing.getAvailability('event', 'standard'), 0);
  const firstHold = ticketing.reserve('first', selection, 'same-key');
  assert.deepEqual(results[0]?.status === 'fulfilled' && results[0].value, firstHold);
  assert.throws(() => ticketing.reserve('first', { ...selection, quantity: 2 }, 'same-key'), errorCode('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => ticketing.reserve('first', { ...selection, offerId: 'vip' }, 'new-key'), errorCode('WAITING_ROOM_REQUIRED'));
  assert.equal(ticketing.reserve('second', { ...selection, offerId: 'vip' }, 'other-offer').totalMinor, 34900);
});

test('an expired unused permit re-enters behind existing waiters on explicit join', () => {
  const { ticketing, advance } = fixture({ queue: true });
  ticketing.joinQueue('first', 'event');
  ticketing.joinQueue('second', 'event');
  assert.equal(ticketing.tickAdmissions('event', 1), 1);
  const admitted = ticketing.getQueue('first', 'event');
  assert.deepEqual(ticketing.joinQueue('first', 'event'), admitted);
  advance(501);
  assert.equal(ticketing.getQueue('first', 'event').state, 'EXPIRED');
  assert.throws(() => ticketing.reserve('first', selection, 'reserve'), errorCode('PERMIT_EXPIRED'));
  assert.equal(ticketing.joinQueue('first', 'event').positionEstimate, 2);
  assert.equal(ticketing.tickAdmissions('event', 1), 1);
  assert.equal(ticketing.getQueue('second', 'event').state, 'ADMITTED');
  assert.equal(ticketing.getQueue('first', 'event').positionEstimate, 1);
});

test('replacement either moves the whole allocation or preserves the existing hold', () => {
  const { ticketing } = fixture();
  ticketing.joinQueue('first', 'event');
  const hold = ticketing.reserve('first', selection, 'hold');
  const replacement = { offerId: 'vip', offerVersion: 1, quantity: 2, version: hold.version };
  assert.throws(() => ticketing.replaceReservation('first', hold.reservationId, replacement, 'replace'), errorCode('OUT_OF_STOCK'));
  assert.deepEqual(ticketing.getReservation('first', hold.reservationId), hold);
  assert.equal(ticketing.getAvailability('event', 'standard'), 0);
  assert.equal(ticketing.getAvailability('event', 'vip'), 1);
  const replaced = ticketing.replaceReservation('first', hold.reservationId, { ...replacement, quantity: 1 }, 'replace');
  assert.equal(replaced.totalMinor, 34900);
  assert.equal(replaced.version, hold.version + 1);
  assert.equal(ticketing.getAvailability('event', 'standard'), 1);
  assert.equal(ticketing.getAvailability('event', 'vip'), 0);
});

test('verified capture survives delayed and duplicate observations and fulfillment emits each unit once', () => {
  const { ticketing, advance, now } = fixture({ capacity: 4, autoProcess: false });
  const { order, token } = startOrder(ticketing, 4);
  const payment = ticketing.getSimulatedPayment(token);
  advance(10);
  ticketing.simulatePayment(token, 'AUTHORIZED');
  ticketing.observePayment({
    observationId: 'out-of-order-refusal', attemptId: payment.attemptId, outcome: 'REFUSED',
    amountMinor: payment.amountMinor, currency: 'RON', occurredAt: now() - 1,
  });
  assert.equal(ticketing.getOrder(purchaser, order.orderId).status, 'PAYMENT_VERIFYING');
  assert.throws(() => ticketing.retryPayment(purchaser, order.orderId, 'retry'), errorCode('PAYMENT_UNCERTAIN'));
  assert.equal(ticketing.getOrderTickets(purchaser, order.orderId).length, 0);
  const capture = {
    observationId: 'capture', attemptId: payment.attemptId, outcome: 'CAPTURED' as const,
    amountMinor: payment.amountMinor, currency: 'RON', occurredAt: now(),
  };
  ticketing.observePayment(capture);
  ticketing.observePayment(capture);
  ticketing.simulatePayment(token, 'REFUSED');
  assert.equal(ticketing.getOrder(purchaser, order.orderId).status, 'TICKETS_ISSUING');
  assert.equal(ticketing.processFulfillment(), 1);
  assert.equal(ticketing.processFulfillment(), 0);
  assert.equal(ticketing.getOrder(purchaser, order.orderId).status, 'TICKETS_READY');
  const tickets = ticketing.getOrderTickets(purchaser, order.orderId);
  assert.equal(new Set(tickets.map(ticket => ticket.ticketId)).size, 4);
  assert.equal(ticketing.getAvailability('event', 'standard'), 0);
  assert.deepEqual(ticketing.readMail().map(mail => mail.kind), ['ORDER_CONFIRMATION', 'TICKETS_AVAILABLE']);
});

test('late capture compensates after release and leaves the replacement purchase allocated', () => {
  const { ticketing, advance } = fixture();
  const { order, token } = startOrder(ticketing);
  advance(1501);
  assert.equal(ticketing.expireReservations(), 1);
  const second = { sessionId: 'second' };
  ticketing.joinQueue(second.sessionId, 'event');
  const secondHold = ticketing.reserve(second.sessionId, selection, 'hold');
  ticketing.simulatePayment(token, 'CAPTURED');
  ticketing.simulatePayment(token, 'CAPTURED');
  assert.equal(ticketing.getOrder(purchaser, order.orderId).status, 'REFUND_PENDING');
  assert.equal(ticketing.getOrderTickets(purchaser, order.orderId).length, 0);
  assert.equal(ticketing.getReservation(second.sessionId, secondHold.reservationId).totalMinor, 15900);
  ticketing.confirmRefund(order.orderId);
  ticketing.confirmRefund(order.orderId);
  assert.equal(ticketing.getOrder(purchaser, order.orderId).status, 'REFUNDED');
  assert.equal(ticketing.readMail().filter(mail => mail.kind === 'REFUND_UPDATE').length, 2);
});

test('an invitation grants only its ticket, checks version and allows exactly one gate scan', () => {
  const { ticketing } = fixture({ capacity: 4, policy: true });
  const { order, token } = startOrder(ticketing, 4);
  ticketing.simulatePayment(token, 'CAPTURED');
  const [first, second] = ticketing.getOrderTickets(purchaser, order.orderId);
  assert.ok(first && second);
  assert.equal(first.orderId, order.orderId);
  assert.ok(!first.ticketId.includes(order.orderId));
  const participant = { sessionId: 'participant' };
  ticketing.invite(purchaser, first.ticketId, { email: 'invitee@example.com', version: first.version }, 'invite');
  const invitation = ticketing.readMail().find(mail => mail.kind === 'TICKET_INVITATION');
  assert.ok(invitation?.token);
  assert.throws(() => ticketing.getTicket(participant, first.ticketId), errorCode('NOT_FOUND'));
  assert.deepEqual(ticketing.claimInvitation(participant, invitation.token, 'claim'), { ticketId: first.ticketId });
  assert.throws(() => ticketing.claimInvitation({ sessionId: 'other' }, invitation.token!, 'claim'), errorCode('NOT_FOUND'));
  assert.throws(() => ticketing.getOrder(participant, order.orderId), errorCode('NOT_FOUND'));
  assert.throws(() => ticketing.getTicket(participant, second.ticketId), errorCode('NOT_FOUND'));
  const accepted = ticketing.getTicket(participant, first.ticketId);
  assert.equal(accepted.attendeeEditable, true);
  const [buyerTicket] = ticketing.getOrderTickets(purchaser, order.orderId);
  assert.equal(buyerTicket?.attendeeEditable, false);
  assert.equal(buyerTicket?.invitationClaimed, true);
  assert.throws(() => ticketing.assignAttendee(purchaser, first.ticketId,
    { firstName: 'Ana', lastName: 'Pop', email: 'buyer@example.com', version: accepted.version }, 'buyer-edit'), errorCode('TICKET_CLAIMED'));
  assert.throws(() => ticketing.checkIn(purchaser, first.ticketId,
    { version: accepted.version }, 'buyer-check-in'), errorCode('TICKET_CLAIMED'));
  assert.ok(!('qrCredential' in accepted));
  assert.ok(!('orderId' in accepted));
  const participantTickets = ticketing.listTickets(participant);
  assert.equal(participantTickets.length, 1);
  assert.ok(!('orderId' in participantTickets[0]!));
  assert.throws(() => ticketing.assignAttendee(participant, first.ticketId,
    { firstName: 'Alex', lastName: 'Pop', version: first.version }, 'assign'), errorCode('TICKET_CHANGED'));
  const assigned = ticketing.assignAttendee(participant, first.ticketId,
    { firstName: 'Alex', lastName: 'Pop', version: accepted.version }, 'assign');
  const ready = ticketing.checkIn(participant, first.ticketId, { version: assigned.version }, 'checkin');
  assert.equal(ready.admissionStatus, 'READY');
  const detail = ticketing.getTicket(participant, first.ticketId);
  assert.ok('qrCredential' in detail && detail.qrCredential);
  const input = { credential: detail.qrCredential, scanId: 'first' };
  assert.throws(() => ticketing.scan('another-event', input), errorCode('NOT_FOUND'));
  assert.deepEqual(ticketing.scan('event', input), { ticketId: first.ticketId, accepted: true, status: 'CHECKED_IN' });
  assert.deepEqual(ticketing.scan('event', input), { ticketId: first.ticketId, accepted: true, status: 'CHECKED_IN' });
  assert.deepEqual(ticketing.scan('event', { ...input, scanId: 'second' }), {
    ticketId: first.ticketId, accepted: false, status: 'CHECKED_IN',
  });
  assert.ok(!('qrCredential' in ticketing.getTicket(participant, first.ticketId)));
});

test('recovery is inert until claimed and attachment requires the verified buyer address', () => {
  const { ticketing } = fixture();
  const { order } = startOrder(ticketing);
  assert.deepEqual(ticketing.requestOrderLink({ email: 'other@example.com', orderReference: order.orderReference }), { accepted: true });
  assert.deepEqual(ticketing.readMail(), []);
  ticketing.requestOrderLink({ email: buyer.email, orderReference: order.orderReference });
  const mail = ticketing.readMail()[0];
  assert.ok(mail?.token);
  const recovered = { sessionId: 'recovered' };
  assert.throws(() => ticketing.getOrder(recovered, order.orderId), errorCode('NOT_FOUND'));
  ticketing.claimOrder(recovered, { mode: 'VIEW', token: mail.token }, 'recover');
  assert.equal(ticketing.getOrder(recovered, order.orderId).orderId, order.orderId);
  assert.throws(() => ticketing.claimOrder({ ...recovered, customerId: 'other', verifiedEmail: 'other@example.com' },
    { mode: 'ATTACH', orderId: order.orderId }, 'attach'), errorCode('NOT_FOUND'));
  const account = { ...recovered, customerId: 'buyer', verifiedEmail: buyer.email };
  ticketing.claimOrder(account, { mode: 'ATTACH', orderId: order.orderId }, 'attach');
  assert.equal(ticketing.getOrder({ ...account, sessionId: 'another-browser' }, order.orderId).orderId, order.orderId);
});

test('expired and reissued invitations cannot be consumed and void invalidates access at the gate', () => {
  const { ticketing, advance } = fixture();
  const { order, token } = startOrder(ticketing);
  ticketing.simulatePayment(token, 'CAPTURED');
  const [first] = ticketing.getOrderTickets(purchaser, order.orderId);
  assert.ok(first);
  const email = 'invitee@example.com';
  ticketing.invite(purchaser, first.ticketId, { email, version: first.version }, 'invite');
  const expired = ticketing.readMail().at(-1)?.token;
  assert.ok(expired);
  advance(172_800_001);
  assert.throws(() => ticketing.claimInvitation({ sessionId: 'invitee' }, expired, 'claim'), errorCode('NOT_FOUND'));
  const afterExpiry = ticketing.getTicket(purchaser, first.ticketId);
  const invite = ticketing.invite(purchaser, first.ticketId, { email, version: afterExpiry.version }, 'reissue');
  const revoked = ticketing.readMail().at(-1)?.token;
  assert.ok(revoked);
  ticketing.revokeInvitation(purchaser, first.ticketId, invite.invitationId, 'revoke');
  assert.throws(() => ticketing.claimInvitation({ sessionId: 'invitee' }, revoked, 'claim'), errorCode('NOT_FOUND'));
  const ready = ticketing.getTicket(purchaser, first.ticketId);
  assert.ok('qrCredential' in ready && ready.qrCredential);
  assert.equal(ticketing.voidTicket('event', first.ticketId).admissionStatus, 'VOID');
  assert.ok(!('qrCredential' in ticketing.getTicket(purchaser, first.ticketId)));
  assert.deepEqual(ticketing.scan('event', { credential: ready.qrCredential, scanId: 'voided' }), {
    ticketId: first.ticketId, accepted: false, status: 'VOID',
  });
});

test('adaptive budget follows merchant and stock ceilings and reduces rate under degraded checkout', () => {
  const now = Date.parse('2027-01-01T09:00:00Z');
  const health = { observedAt: now, checkoutErrorRate: 0, checkoutP95Ms: 100, unclearOrders: 0, oldestUnclearMs: 0 };
  const input = { now, operatorRatePerSecond: 15, merchantRatePerSecond: 4, availableUnits: 25, outstandingPermits: 7 };
  const healthy = admissionBudget({ ...input, health });
  assert.equal(healthy.ratePerSecond, 4);
  assert.equal(healthy.permits, 18);
  const degraded = admissionBudget({ ...input, health: { ...health, checkoutErrorRate: 0.1 }, previous: healthy });
  assert.equal(degraded.ratePerSecond, 2);
  assert.equal(degraded.permits, 10);
  assert.equal(admissionBudget({ ...input, health: { ...health, observedAt: now - 21_000 } }).paused, true);
  assert.equal(admissionBudget({ ...input, health: { ...health, oldestUnclearMs: 125_000 } }).paused, true);
  assert.equal(admissionBudget({ ...input, operatorRatePerSecond: 0, health }).paused, true);
});

test('adaptive queue preserves waiters through stale health and resumes after three healthy windows', () => {
  const { ticketing, now } = fixture({ queue: true, capacity: 2 });
  ['first', 'second', 'third', 'fourth'].forEach(session => ticketing.joinQueue(session, 'event'));
  const health = { observedAt: now(), checkoutErrorRate: 0, checkoutP95Ms: 100, unclearOrders: 0, oldestUnclearMs: 0 };
  const limits = { operatorRatePerSecond: 15, merchantRatePerSecond: 4 };
  assert.equal(ticketing.tickAdaptiveAdmissions('event', limits), 0);
  assert.equal(ticketing.getQueue('first', 'event').state, 'PAUSED');
  assert.equal(ticketing.tickAdaptiveAdmissions('event', { ...limits, health }), 0);
  assert.equal(ticketing.tickAdaptiveAdmissions('event', { ...limits, health }), 0);
  assert.equal(ticketing.tickAdaptiveAdmissions('event', { ...limits, health, intervalMs: 1000 }), 1);
  assert.equal(ticketing.getQueue('first', 'event').state, 'ADMITTED');
  assert.equal(ticketing.getQueue('second', 'event').positionEstimate, 1);
  assert.equal(ticketing.tickAdaptiveAdmissions('event', { ...limits, health }), 2);
  assert.equal(ticketing.getQueue('fourth', 'event').state, 'WAITING');
  assert.equal(ticketing.tickAdaptiveAdmissions('event', { ...limits, health }), 0);
});
