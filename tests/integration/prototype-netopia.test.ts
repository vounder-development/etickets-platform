import assert from 'node:assert/strict';
import { test } from 'node:test';
import { netopiaCallback, type SandboxCallbackEvent } from '../../apps/api/src/netopia-callback.ts';
import { createPaymentWorker } from '../../apps/api/src/payment-worker.ts';
import { prototypeHandler } from '../../apps/api/src/prototype-lambda.ts';
import { hash, randomProof } from '../../apps/api/src/session-proof.ts';
import type { GuestSession } from '../../packages/adapters/dynamo/src/guest-sessions.ts';
import { publicEvent } from '../../packages/core/src/catalog/application/catalog.ts';
import { demoEvents } from '../../packages/core/src/catalog/application/seed.ts';
import { notFound, TicketingError, type Actor } from '../../packages/core/src/commerce/domain/ticketing.ts';
import { createPersistentTicketActions } from '../../packages/core/src/fulfillment/application/persistent-tickets.ts';
import { ticketProgress, ticketView, type Ticket } from '../../packages/core/src/fulfillment/domain/ticket.ts';

const origin = 'https://events.example.invalid';
const paymentUrl = 'https://secure-sandbox.netopia-payments.com/ui/card?payment=fixture';
const now = Date.parse('2027-01-01T10:00:00Z');
const selection = { offerId: 'ga', offerVersion: 1, quantity: 1 };
const reservation = {
  ...selection, eventId: 'event-fixture', reservationId: 'reservation-fixture',
  accessType: 'STANDARD', currency: 'RON', version: 1, unitPriceMinor: 15900, totalMinor: 15900,
  expiresAt: new Date(now + 600_000).toISOString(),
} as const;
const order = {
  orderId: 'sandbox-order', orderReference: 'EPS-SANDBOX-ORDER', eventId: reservation.eventId, eventTitle: 'Fixture',
  accessType: reservation.accessType, currency: reservation.currency, totalMinor: 31800, quantity: 2,
  createdAt: new Date(now).toISOString(),
} as const;
const ready = { ...order, status: 'PAYMENT_READY', paymentStatus: 'PENDING', nextAction: 'REDIRECT', paymentRedirectUrl: paymentUrl } as const;
const failed = { ...order, status: 'PAYMENT_FAILED', paymentStatus: 'DECLINED', nextAction: 'RETRY_PAYMENT',
  retryAttemptId: 'refused-attempt', reservationExpiresAt: reservation.expiresAt } as const;
const authorized = { ...order, status: 'PAYMENT_VERIFYING', paymentStatus: 'AUTHORIZED', nextAction: 'WAIT', nextPollMs: 2500 } as const;
const captured = { ...order, status: 'TICKETS_READY', paymentStatus: 'CAPTURED', nextAction: 'VIEW_TICKETS' } as const;
const legacy = { ...captured, orderId: 'legacy-order', orderReference: 'EPS-LEGACY-ORDER' } as const;
const ticket: Ticket = {
  id: 'sandbox-ticket', orderId: order.orderId, index: 0, eventId: order.eventId, eventTitle: order.eventTitle,
  accessType: order.accessType, policy: { assignmentRequired: false, onlineCheckInRequired: false }, version: 1,
  holderVersion: 1, checkedInOnline: false, voided: false, credential: 'fixture-ticket-credential',
};
const legacyTicket = { ...ticket, id: 'legacy-ticket', orderId: legacy.orderId };

test('queued commerce work handles only the supplied jobs and reports failures per message', async () => {
  const processed: string[] = [];
  const worker = createPaymentWorker({ mode: 'TICKETS', clock: () => now,
    async find() { return ['scheduled-job']; },
    async process(id) {
      processed.push(id);
      if (id === 'failing-job') throw new Error('Temporary storage failure');
      return true;
    },
  });
  assert.deepEqual(await worker({ Records: [
    { messageId: 'first', body: '{"id":"ready-job"}' },
    { messageId: 'second', body: '{"id":"failing-job"}' },
  ] }), { batchItemFailures: [{ itemIdentifier: 'second' }] });
  assert.deepEqual(processed, ['ready-job', 'failing-job']);
  assert.deepEqual(await worker({ operation: 'commerce-work' }), { examined: 1, completed: 1 });
  assert.equal(processed.at(-1), 'scheduled-job');
});

test('public checkout redirects its buyer to NETOPIA and shows verified progress and private tickets', async () => {
  const sessions = new Map<string, GuestSession>();
  let owner: string | undefined;
  let payment: typeof ready | typeof authorized | typeof captured | typeof failed;
  let hold = { ...reservation, version: 1, quantity: 1, totalMinor: 15900 };
  const buyer = { email: 'buyer@example.invalid', firstName: 'Ana', lastName: 'Verificare', phone: '+40700000000' };
  const buyerProof = randomProof();
  const otherProof = randomProof();
  const accountBrowser = { cookie: `__Host-eps_session=${buyerProof}` };
  const otherAccount = { cookie: `__Host-eps_session=${otherProof}` };
  const input = { buyer, reservationId: hold.reservationId, reservationVersion: 2 };
  const checkOwner = (actual: string, id?: string, expected?: string) => {
    if (owner !== actual || id !== expected) throw notFound();
  };
  const checkPaidRead = (actor: Actor, id: string, expected: string, issued: boolean) => {
    if (actor.sessionId === owner) return checkOwner(actor.sessionId, id, expected);
    if (id !== expected || !issued || !actor.customerId || actor.verifiedEmail !== buyer.email) throw notFound();
  };
  let currentTicket = ticket;
  const receipts = new Map<string, string>();
  const ticketActions = createPersistentTicketActions({
    async readReceipt({ receiptId }) { return receipts.get(receiptId); },
    async update({ key, current, updated, fingerprint }) {
      if (current !== currentTicket) return false;
      currentTicket = updated;
      receipts.set(key.receiptId, fingerprint);
      return true;
    },
  }, { clock: () => now, async ownedTicket(actor, id) {
    checkPaidRead(actor, id, ticket.id, payment === captured);
    if (payment !== captured) throw notFound();
    return currentTicket;
  } });
  const callback = netopiaCallback({
    browserOrigin: origin,
    verifyIpn(raw, token) {
      assert.equal(token, 'fixture-token');
      const { status } = JSON.parse(Buffer.from(raw).toString('utf8'));
      assert.ok(status === 'AUTHORIZED' || status === 'CAPTURED' || status === 'DECLINED');
      return { externalOrderId: 'sandbox-attempt', providerId: 'sandbox-provider', observationId: status,
        amountMinor: order.totalMinor, currency: order.currency, status };
    },
    async observe(observation) { payment = observation.status === 'AUTHORIZED' ? authorized : observation.status === 'DECLINED' ? failed : captured; },
  });
  const handler = prototypeHandler({
    origin, clock: () => now, callback, ticketActions,
    admissionTick: { eventIds: [demoEvents[0].eventId], async run(eventId, scheduledAt) {
      assert.equal(eventId, demoEvents[0].eventId);
      assert.equal(scheduledAt, now - 1000);
      return 1;
    } },
    queueControl: {
      async list(operator) {
        return operator === 'other-account' ? [{ eventId: demoEvents[0].eventId, saleId: demoEvents[0].saleId,
          name: demoEvents[0].name, paused: false, version: 0, activity: { permitsIssued: 1, windowSeconds: 300 } }] : [];
      },
      async update(operator, eventId, input, key) {
        if (operator !== 'other-account') throw new TicketingError(403, 'FORBIDDEN', 'Contul nu poate opera coada.');
        assert.equal(eventId, demoEvents[0].eventId);
        assert.equal(key, 'fixture-pause');
        return { ...input, eventId, name: demoEvents[0].name, version: input.version + 1 };
      },
    },
    async listGateEventIds(operator) { return operator === 'other-account' ? [demoEvents[0].eventId] : []; },
    async gateScan(operator, eventId, received, key) {
      if (operator !== 'other-account') throw new TicketingError(403, 'FORBIDDEN', 'Contul nu este operator.');
      assert.equal(eventId, ticket.eventId);
      assert.deepEqual(received, { credential: currentTicket.credential, scanId: 'entrance' });
      assert.equal(key, 'fixture-scan');
      currentTicket = { ...currentTicket, scannedAt: now, version: currentTicket.version + 1 };
      return { ticketId: ticket.id, status: 'CHECKED_IN', accepted: true };
    },
    account: {
      async readSession(proof) {
        if (![hash(buyerProof), hash(otherProof)].includes(proof)) return undefined;
        const buyerAccount = proof === hash(buyerProof);
        return { sessionId: buyerAccount ? 'buyer-account-session' : 'other-account-session',
          customerId: buyerAccount ? 'buyer-account' : 'other-account',
          email: buyerAccount ? buyer.email : 'other@example.invalid', expiresAt: now + 60_000 };
      },
      async listOrderIds(email) { return email === buyer.email ? [order.orderId, legacy.orderId] : []; },
    },
    guestSessions: {
      async read(hash, time) { const session = sessions.get(hash); return session && session.expiresAt > time ? session : undefined; },
      async create(hash, session) { sessions.set(hash, session); },
    },
    catalog: { listEvents: () => ({ items: [] }),
      getEvent: id => id === demoEvents[0].eventId ? publicEvent(demoEvents[0], () => 0, now) : undefined,
      recommend: () => [],
      getFacets: () => ({ types: [], genres: [] }) },
    admission: {
      async joinQueue() { return { state: 'ADMITTED', saleId: 'fixture-sale', nextPollMs: 5000 }; },
      async getQueue() { return { state: 'ADMITTED', saleId: 'fixture-sale', nextPollMs: 5000 }; },
    },
    reservations: {
      async reserve(sessionId, received) {
        assert.deepEqual(received, { eventId: hold.eventId, ...selection });
        owner = sessionId;
        return hold;
      },
      async getReservation(sessionId, id) { checkOwner(sessionId, id, hold.reservationId); return hold; },
      async replaceReservation(sessionId, id, received) {
        checkOwner(sessionId, id, hold.reservationId);
        assert.deepEqual(received, { ...selection, quantity: 2, version: 1 });
        hold = { ...hold, version: 2, quantity: 2, totalMinor: 31800 };
        return hold;
      },
    },
    orders: {
      async startOrder() { assert.fail('A public sandbox checkout must never start a simulated payment'); },
      async getOrder(actor, id) { checkPaidRead(actor, id, legacy.orderId, true); return legacy; },
      async getOrderTickets(actor, id) {
        checkPaidRead(actor, id, legacy.orderId, true);
        return [{ ...ticketProgress(legacyTicket), orderId: legacy.orderId }];
      },
      async getTicket(actor, id) {
        checkPaidRead(actor, id, legacyTicket.id, true);
        return { ...ticketView(legacyTicket), orderId: legacy.orderId };
      },
    },
    sandbox: {
      async startOrder(actor, received, key) {
        checkOwner(actor.sessionId);
        assert.deepEqual(received, input);
        assert.equal(key, 'fixture-checkout');
        payment = ready;
        return payment;
      },
      async retryPayment(actor, id, previousAttemptId, key) {
        checkOwner(actor.sessionId, id, order.orderId);
        assert.equal(previousAttemptId, failed.retryAttemptId);
        assert.equal(key, 'fixture-retry');
        assert.equal(payment, failed);
        payment = ready;
        return payment;
      },
      async getOrder(actor, id) { checkPaidRead(actor, id, order.orderId, payment === captured); return payment; },
      async getOrderTickets(actor, id) {
        checkPaidRead(actor, id, order.orderId, payment === captured);
        return payment === captured ? [{ ...ticketProgress(currentTicket), orderId: order.orderId }] : [];
      },
      async getTicket(actor: Actor, id) {
        checkPaidRead(actor, id, ticket.id, payment === captured);
        if (payment !== captured) throw notFound();
        return { ...ticketView(currentTicket), orderId: order.orderId };
      },
    },
    expiry: { async expireDue() { return { examined: 0, released: 0 }; } },
  });
  const call = async (method: string, path: string, headers: Record<string, string> = {}, data?: unknown, rawQueryString?: string) => {
    const result = await handler({ version: '2.0', routeKey: '$default', rawPath: path, requestContext: { http: { method } }, headers,
      rawQueryString, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    assert.ok('statusCode' in result);
    return result;
  };
  const session = await call('GET', '/v1/checkout/session');
  assert.equal(session.statusCode, 200);
  assert.ok('cookies' in session && session.cookies);
  assert.match(session.cookies[0], /^__Host-eps_prototype=.+; Secure; HttpOnly; SameSite=Lax; Path=\//u);
  const browser = { cookie: session.cookies[0].split(';')[0], origin, 'content-type': 'application/json',
    'x-csrf-token': JSON.parse(session.body).csrfToken, 'idempotency-key': 'fixture-checkout' };
  const other = await call('GET', '/v1/checkout/session');
  assert.ok('cookies' in other && other.cookies);
  const stranger = { cookie: other.cookies[0].split(';')[0] };
  const mode = 'NETOPIA_SANDBOX';
  const reservationPath = '/v1/reservations/' + hold.reservationId;
  const orderPath = '/v1/orders/' + order.orderId;
  const ticketPath = '/v1/tickets/' + ticket.id;
  const reserved = await call('POST', '/v1/reservations', browser, { eventId: hold.eventId, ...selection });
  assert.equal(reserved.statusCode, 201);
  assert.deepEqual(JSON.parse(reserved.body), { ...hold, checkoutMode: mode });
  assert.equal(JSON.parse((await call('GET', reservationPath, browser)).body).checkoutMode, mode);
  const changed = await call('PATCH', reservationPath, browser, { ...selection, quantity: 2, version: 1 });
  assert.equal(changed.statusCode, 200);
  assert.deepEqual(JSON.parse(changed.body), { ...hold, checkoutMode: mode });
  assert.equal((await call('POST', '/v1/orders', { ...browser, origin: 'https://wrong.example.invalid' }, input)).statusCode, 403);
  assert.equal((await call('POST', '/v1/orders', { ...browser, 'x-csrf-token': 'wrong' }, input)).statusCode, 403);
  const started = await call('POST', '/v1/orders', browser, input);
  assert.equal(started.statusCode, 201);
  assert.deepEqual(JSON.parse(started.body), { ...ready, checkoutMode: mode });
  assert.equal((await call('GET', orderPath)).statusCode, 401);
  assert.equal((await call('GET', orderPath, stranger)).statusCode, 404);
  assert.equal((await call('GET', orderPath, accountBrowser)).statusCode, 404);
  assert.equal((await call('GET', '/v1/me/tickets', browser)).statusCode, 401);
  assert.deepEqual(JSON.parse((await call('GET', orderPath + '/tickets', browser)).body), []);
  assert.equal((await call('GET', ticketPath, browser)).statusCode, 404);

  const ipn = { version: '2.0', routeKey: 'POST /ipn', rawPath: '/ipn', requestContext: { http: { method: 'POST' } },
    headers: { 'Content-Type': 'application/json', 'Verification-Token': 'fixture-token' } } as const satisfies SandboxCallbackEvent;
  assert.equal((await call('POST', '/ipn', ipn.headers, {})).statusCode, 404);
  const returned = await handler({ version: '2.0', routeKey: 'GET /return/{orderId}', rawPath: '/return/' + order.orderId,
    requestContext: { http: { method: 'GET' } } });
  assert.ok('statusCode' in returned);
  assert.equal(returned.statusCode, 303);
  assert.equal(new Headers(returned.headers).get('Location'), origin + '/payment-confirmed/?id=' + order.orderId + '&pspReturn=1');
  const callbackStatus = async (status: 'AUTHORIZED' | 'CAPTURED' | 'DECLINED') => {
    const response = await handler({ ...ipn, body: JSON.stringify({ status }) });
    assert.ok('statusCode' in response);
    assert.equal(response.statusCode, 200);
  };
  await callbackStatus('DECLINED');
  assert.deepEqual(JSON.parse((await call('GET', orderPath, browser)).body), { ...failed, checkoutMode: mode });
  const retryEndpoint = orderPath + '/payment-attempts';
  const retryBody = { previousAttemptId: failed.retryAttemptId };
  const retryBrowser = { ...browser, 'idempotency-key': 'fixture-retry' };
  assert.equal((await call('POST', retryEndpoint, { ...retryBrowser, 'x-csrf-token': JSON.parse(other.body).csrfToken }, retryBody)).statusCode, 403);
  assert.equal((await call('POST', retryEndpoint,
    { ...retryBrowser, cookie: stranger.cookie, 'x-csrf-token': JSON.parse(other.body).csrfToken }, retryBody)).statusCode, 404);
  assert.equal((await call('POST', retryEndpoint, retryBrowser, { previousAttemptId: 'bad/input' })).statusCode, 400);
  assert.deepEqual(JSON.parse((await call('POST', retryEndpoint, retryBrowser, retryBody)).body), { ...ready, checkoutMode: mode });
  await callbackStatus('AUTHORIZED');
  assert.deepEqual(JSON.parse((await call('GET', orderPath, browser)).body), { ...authorized, checkoutMode: mode });
  await callbackStatus('CAPTURED');
  assert.deepEqual(JSON.parse((await call('GET', orderPath, browser)).body), { ...captured, checkoutMode: mode });
  const tickets = JSON.parse((await call('GET', orderPath + '/tickets', browser)).body);
  assert.equal(tickets[0].ticketId, ticket.id);
  const details = JSON.parse((await call('GET', ticketPath, browser)).body);
  assert.match(details.qrImage, /^data:image\/png;base64,/u);
  assert.equal(details.qrCredential, undefined);
  const statusOnly = await call('GET', ticketPath, browser, undefined, 'view=status');
  assert.equal(JSON.parse(statusOnly.body).admissionStatus, 'READY');
  assert.equal(JSON.parse(statusOnly.body).qrImage, undefined);
  const pdf = await call('GET', ticketPath + '/document', browser);
  assert.equal(pdf.statusCode, 200);
  assert.equal(new Headers(pdf.headers).get('Content-Type'), 'application/pdf');
  assert.equal(Buffer.from(pdf.body, 'base64').subarray(0, 4).toString(), '%PDF');
  assert.equal((await call('GET', ticketPath + '/document', stranger)).statusCode, 404);
  assert.equal((await call('GET', ticketPath + '/document', accountBrowser)).statusCode, 200);
  assert.equal((await call('GET', ticketPath + '/document', otherAccount)).statusCode, 404);
  assert.deepEqual(JSON.parse((await call('GET', '/v1/me/orders', accountBrowser)).body).map((value: typeof order) => value.orderId),
    [order.orderId, legacy.orderId]);
  assert.deepEqual(JSON.parse((await call('GET', '/v1/me/tickets', accountBrowser)).body).map((value: { ticketId: string }) => value.ticketId),
    [ticket.id, legacyTicket.id]);
  assert.deepEqual(JSON.parse((await call('GET', '/v1/me/tickets', otherAccount)).body), []);

  assert.deepEqual(JSON.parse((await call('GET', '/v1/orders/' + legacy.orderId, browser)).body), legacy);
  assert.equal(JSON.parse((await call('GET', '/v1/orders/' + legacy.orderId + '/tickets', browser)).body)[0].ticketId, legacyTicket.id);
  assert.equal((await call('GET', '/v1/tickets/' + legacyTicket.id, browser)).statusCode, 200);
  assert.equal((await call('GET', '/v1/orders/' + legacy.orderId, stranger)).statusCode, 404);
  const attendee = { firstName: 'Ana', lastName: 'Popescu', version: 1 };
  const accountMutation = { ...browser, cookie: `${stranger.cookie}; ${accountBrowser.cookie}`,
    'x-csrf-token': JSON.parse(other.body).csrfToken, 'idempotency-key': 'fixture-attendee' };
  const attendeePath = ticketPath + '/attendee';
  assert.equal((await call('PATCH', attendeePath, { ...accountMutation, origin: 'https://wrong.example.invalid' }, attendee)).statusCode, 403);
  assert.equal((await call('PATCH', attendeePath, { ...accountMutation, cookie: `${stranger.cookie}; ${otherAccount.cookie}` }, attendee)).statusCode, 404);
  assert.equal((await call('POST', attendeePath, accountMutation, attendee)).statusCode, 404);
  const assigned = await call('PATCH', attendeePath, accountMutation, attendee);
  assert.equal(assigned.statusCode, 200);
  assert.equal(new Headers(assigned.headers).get('Cache-Control'), 'no-store');
  assert.deepEqual(JSON.parse(assigned.body).attendee, { firstName: 'Ana', lastName: 'Popescu' });
  assert.equal(JSON.parse(assigned.body).qrCredential, undefined);
  assert.notEqual(JSON.parse((await call('GET', ticketPath, browser)).body).qrImage, details.qrImage);
  const scanPath = '/v1/admin/events/' + ticket.eventId + '/scans';
  const gateEvents = '/v1/admin/gate/events';
  const queueControlList = '/v1/admin/admission/events';
  const queueControlPath = `/v1/admin/events/${demoEvents[0].eventId}/admission`;
  const pause = { saleId: demoEvents[0].saleId, paused: true, reason: 'Procesator degradat', version: 0 };
  const salesOperator = { ...accountMutation, cookie: `${stranger.cookie}; ${otherAccount.cookie}`, 'idempotency-key': 'fixture-pause' };
  assert.equal((await call('GET', queueControlList, browser)).statusCode, 401);
  assert.deepEqual(JSON.parse((await call('GET', queueControlList, accountBrowser)).body), []);
  const queueOverview = JSON.parse((await call('GET', queueControlList, otherAccount)).body)[0];
  assert.equal(queueOverview.eventId, demoEvents[0].eventId);
  assert.deepEqual(queueOverview.activity, { permitsIssued: 1, windowSeconds: 300 });
  assert.equal((await call('PATCH', queueControlPath, accountMutation, pause)).statusCode, 403);
  assert.equal((await call('PATCH', queueControlPath, { ...salesOperator, 'x-csrf-token': 'wrong' }, pause)).statusCode, 403);
  assert.equal((await call('PATCH', queueControlPath, salesOperator, { ...pause, reason: ' ' })).statusCode, 400);
  const paused = await call('PATCH', queueControlPath, salesOperator, pause);
  assert.equal(paused.statusCode, 200);
  assert.equal(JSON.parse(paused.body).version, 1);
  assert.deepEqual(await handler({ operation: 'tick', scheduledAt: new Date(now - 1000).toISOString() }), { examined: 0, released: 0, admitted: 1 });
  assert.equal((await call('GET', gateEvents, browser)).statusCode, 401);
  assert.deepEqual(JSON.parse((await call('GET', gateEvents, accountBrowser)).body), []);
  const allowedEvents = await call('GET', gateEvents, otherAccount);
  assert.equal(allowedEvents.statusCode, 200);
  assert.deepEqual(JSON.parse(allowedEvents.body).map((event: { eventId: string }) => event.eventId), [demoEvents[0].eventId]);
  const scan = { credential: currentTicket.credential, scanId: 'entrance' };
  const scanner = { ...accountMutation, cookie: `${stranger.cookie}; ${otherAccount.cookie}`, 'idempotency-key': 'fixture-scan' };
  assert.equal((await call('POST', scanPath, browser, scan)).statusCode, 401);
  assert.equal((await call('POST', scanPath, accountMutation, scan)).statusCode, 403);
  assert.equal((await call('POST', scanPath, { ...scanner, 'x-csrf-token': 'wrong' }, scan)).statusCode, 403);
  assert.equal((await call('POST', scanPath, scanner, { ...scan, credential: 'invalid' })).statusCode, 400);
  assert.deepEqual(JSON.parse((await call('POST', scanPath, scanner, scan)).body), { ticketId: ticket.id, status: 'CHECKED_IN', accepted: true });
  const scanned = JSON.parse((await call('GET', ticketPath, browser)).body);
  assert.equal(scanned.scannedAt, new Date(now).toISOString());
  assert.equal(scanned.qrImage, undefined);
  assert.equal((await call('GET', ticketPath + '/document', browser)).statusCode, 409);
});
