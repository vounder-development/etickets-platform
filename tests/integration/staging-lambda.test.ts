import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stagingHandler, type StagingHttp, type StagingReply } from '../../apps/api/src/staging-lambda.ts';
import type { GuestSession } from '../../packages/adapters/dynamo/src/guest-sessions.ts';
import { notFound } from '../../packages/core/src/commerce/domain/ticketing.ts';

const origin = 'http://localhost:3001';

test('staging isolates admission, reservations and test orders to the durable guest and uses CSRF for changes', async () => {
  const sessions = new Map<string, GuestSession>();
  const owner = new Map<string, string>();
  const now = Date.parse('2027-01-01T10:00:00Z');
  const hold = {
    reservationId: 'hold-1', eventId: 'fixture', offerId: 'ga', offerVersion: 1, quantity: 1,
    version: 1, expiresAt: new Date(now + 120_000).toISOString(), unitPriceMinor: 15900, totalMinor: 15900,
    accessType: 'STANDARD', currency: 'RON' as const,
  };
  const calls: string[] = [];
  const dependencies: Parameters<typeof stagingHandler>[0] = {
    origin, clock: () => now, queueEvents: ['missing', 'fixture'],
    guestSessions: {
      async read(hash, time) { const found = sessions.get(hash); return found && found.expiresAt > time ? found : undefined; },
      async create(hash, session) { sessions.set(hash, session); },
    },
    catalog: {
      listEvents: () => ({ items: [] }), getEvent: () => undefined, recommend: () => [],
      getFacets: () => ({ types: [], genres: [] }),
    },
    admission: {
      async joinQueue(sessionId, eventId) {
        calls.push(sessionId);
        assert.equal(eventId, 'fixture');
        return { state: 'ADMITTED', saleId: 'sale-1', nextPollMs: 5000 };
      },
      async getQueue() { return { state: 'ADMITTED', saleId: 'sale-1', nextPollMs: 5000 }; },
      async tick(id, time) { if (id === 'missing') throw notFound(); assert.equal(time, now); return 1; },
    },
    reservations: {
      async reserve(sessionId, input, key) {
        assert.deepEqual(input, { eventId: 'fixture', offerId: 'ga', offerVersion: 1, quantity: 1 });
        assert.equal(key, 'attempt-test');
        owner.set(hold.reservationId, sessionId);
        return hold;
      },
      async getReservation(sessionId, id) { if (owner.get(id) !== sessionId) throw notFound(); return hold; },
      async replaceReservation(sessionId, id, input) {
        if (owner.get(id) !== sessionId) throw notFound();
        assert.equal(input.quantity, 2);
        return { ...hold, quantity: 2, version: 2, totalMinor: 31800 };
      },
    },
    expiry: { async expireDue() { return { examined: 2, released: 1 }; }, async releaseExpired() { return false; } },
  };
  let handle = stagingHandler(dependencies);
  const call = async (method: string, path: string, headers: Record<string, string> = {}, data?: unknown) => {
    const request: StagingHttp = { operation: 'http', method, path, headers, ...(data ? { body: JSON.stringify(data) } : {}) };
    return await handle(request) as StagingReply;
  };
  const input = { eventId: 'fixture', offerId: 'ga', offerVersion: 1, quantity: 1 };
  const start = await call('GET', '/v1/session');
  assert.equal(start.status, 200);
  assert.equal(start.headers['cache-control'], 'no-store');
  const browserCookie = start.cookies[0].split(';')[0];
  assert.match(start.cookies[0], /^eps_staging_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\//);
  assert.notEqual([...sessions.keys()][0], browserCookie.split('=')[1]);
  const { csrfToken } = JSON.parse(start.body);
  const actor = { cookie: browserCookie, origin, 'x-csrf-token': csrfToken, 'idempotency-key': 'attempt-test', 'content-type': 'application/json' };
  handle = stagingHandler(dependencies);
  const resumed = await call('GET', '/v1/session', actor);
  assert.deepEqual(resumed.cookies, []);
  assert.deepEqual(JSON.parse(resumed.body), { csrfToken });
  assert.equal((await call('POST', '/v1/events/fixture/queue', { ...actor, origin: 'https://example.org' }, {})).status, 403);
  assert.equal((await call('POST', '/v1/events/fixture/queue', actor, {})).status, 200);
  assert.equal((await call('POST', '/v1/reservations', actor, { ...input, sessionId: 'forged' })).status, 400);
  const result = await call('POST', '/v1/reservations', actor, input);
  assert.equal(result.status, 201);
  assert.deepEqual(JSON.parse(result.body), { ...hold, checkoutMode: 'HOLD_ONLY' });
  assert.equal(calls[0], owner.get(hold.reservationId));
  assert.equal((await call('GET', '/v1/reservations/hold-1', actor)).status, 200);
  const otherCookie = (await call('GET', '/v1/session')).cookies[0].split(';')[0];
  assert.equal((await call('GET', '/v1/reservations/hold-1', { cookie: otherCookie })).status, 404);
  assert.equal((await call('PATCH', '/v1/reservations/hold-1', actor, { offerId: 'ga', offerVersion: 1, quantity: 2, version: 1 })).status, 200);
  assert.equal((await call('POST', '/v1/orders', actor, { reservationId: hold.reservationId })).status, 404);
  assert.deepEqual(await handle({ operation: 'tick', scheduledAt: new Date(now).toISOString() }), { examined: 2, released: 1, admitted: 1 });

  const buyer = { firstName: 'Test', lastName: 'Staging', email: 'buyer@example.invalid' };
  const orderInput = { buyer, reservationId: hold.reservationId, reservationVersion: hold.version };
  const order = {
    orderId: 'order-1', orderReference: 'EPS-ORDER1', eventId: hold.eventId, eventTitle: 'Fixture',
    status: 'PAYMENT_STARTING', paymentStatus: 'NOT_STARTED', nextAction: 'NONE',
    totalMinor: hold.totalMinor, currency: hold.currency, quantity: hold.quantity, accessType: hold.accessType,
    createdAt: new Date(now).toISOString(),
  } as const;
  handle = stagingHandler({ ...dependencies, orders: {
    async startOrder(actor, input, key) {
      assert.equal(actor.sessionId, owner.get(hold.reservationId));
      assert.deepEqual(input, orderInput);
      assert.equal(key, 'attempt-test');
      return order;
    },
    async getOrder(actor, id) {
      if (actor.sessionId !== owner.get(hold.reservationId) || id !== order.orderId) throw notFound();
      return order;
    },
  } });
  assert.equal(JSON.parse((await call('GET', '/v1/reservations/hold-1', actor)).body).checkoutMode, 'ORDER_PREVIEW');
  assert.equal((await call('POST', '/v1/orders', actor, { buyer, reservationId: hold.reservationId })).status, 400);
  assert.equal((await call('POST', '/v1/orders', { ...actor, 'x-csrf-token': 'invalid' }, orderInput)).status, 403);
  assert.equal((await call('POST', '/v1/orders', actor, { ...orderInput, sessionId: 'forged' })).status, 400);
  const saved = await call('POST', '/v1/orders', actor, orderInput);
  assert.equal(saved.status, 201);
  assert.deepEqual(JSON.parse(saved.body), { ...order, checkoutMode: 'ORDER_PREVIEW' });
  assert.deepEqual(JSON.parse((await call('GET', '/v1/orders/order-1', actor)).body), JSON.parse(saved.body));
  assert.equal((await call('GET', '/v1/orders/order-1')).status, 401);
  assert.equal((await call('GET', '/v1/orders/order-1', { cookie: otherCookie })).status, 404);
  assert.equal((await call('POST', '/v1/orders/order-1/payment-attempts', actor, {})).status, 404);
});
