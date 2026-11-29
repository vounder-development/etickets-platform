import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApi } from '../../apps/api/src/http.ts';
import { createLocalTools } from '../../apps/api/src/local-tools.ts';
import { createLocalPlatform } from '../../packages/bootstrap/src/local.ts';

const origin = 'http://localhost:3000';

test('guest payment, order recovery, invited participant and unique gate scan', async () => {
  const platform = createLocalPlatform({ operatorEmail: 'gate@example.test' });
  const api = createApi(platform, origin);
  const tools = createLocalTools(platform, origin);

  function browser() {
    let cookie = '';
    let csrfToken = '';
    async function request(path: string, method = 'GET', body?: unknown, idempotency = randomUUID()) {
      const headers = new Headers({ Cookie: cookie });
      if (method !== 'GET') {
        headers.set('Origin', origin);
        headers.set('X-CSRF-Token', csrfToken);
        headers.set('Idempotency-Key', idempotency);
      }
      if (body !== undefined) headers.set('Content-Type', 'application/json');
      const handler = path.startsWith('/__local/') ? tools : api;
      const response = await handler(new Request(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
      const next = response.headers.get('Set-Cookie');
      if (next) cookie = next.split(';', 1)[0];
      return response;
    }
    return {
      request,
      async start() { csrfToken = (await (await request('/v1/session')).json()).csrfToken; },
      async signIn(email: string) {
        const login = await request('/v1/auth/login?returnTo=/cont/');
        assert.equal(login.status, 303);
        const local = new URL(login.headers.get('Location')!, origin);
        const session = platform.sessions.read(new Request(origin, { headers: { Cookie: cookie } }))!;
        const state = local.searchParams.get('state')!;
        const code = platform.sessions.sendChallenge(session, state, email);
        assert.ok(code);
        const callback = await request(`/v1/auth/callback?state=${state}&code=${code}`);
        assert.equal(callback.headers.get('Location'), '/cont/');
      },
      actor: () => platform.sessions.read(new Request(origin, { headers: { Cookie: cookie } }))!
    };
  }
  const purchase = browser();
  await purchase.start();
  const festival = await (await purchase.request('/v1/events/tideline')).json();
  assert.equal(festival.name, 'Tideline 2027');
  const recommendations = await (await purchase.request('/v1/discovery/recommendations', 'POST', {
    genres: ['el'], party: 'CREW', quantity: 4, budget: 'BOGAT'
  })).json();
  assert.equal(recommendations.find((item: { eventId: string }) => item.eventId === festival.eventId).totalMinor, 179600);

  const queue = await (await purchase.request('/v1/events/tideline/queue', 'POST', {})).json();
  assert.equal(queue.state, 'ADMITTED');
  const selection = { eventId: 'tideline', offerId: 'gc', offerVersion: 1, quantity: 4 };
  const key = randomUUID();
  const hold = await purchase.request('/v1/reservations', 'POST', selection, key);
  assert.equal(hold.status, 201);
  const reservation = await hold.json();
  assert.deepEqual(await (await purchase.request('/v1/reservations', 'POST', selection, key)).json(), reservation);
  assert.equal((await purchase.request('/v1/reservations', 'POST', { ...selection, quantity: 2 }, key)).status, 409);
  const orderStart = await purchase.request('/v1/orders', 'POST', {
    reservationId: reservation.reservationId, buyer: { firstName: 'Ana', lastName: 'Fan', email: 'ana@example.test' }
  });
  assert.equal(orderStart.status, 201);
  const order = await orderStart.json();
  const orderPath = `/v1/orders/${order.orderId}`;
  const token = order.paymentRedirectUrl.split('/').at(-1);
  platform.ticketing.simulatePayment(token, 'AUTHORIZED');
  assert.equal((await (await purchase.request(orderPath)).json()).status, 'PAYMENT_VERIFYING');
  platform.ticketing.simulatePayment(token, 'CAPTURED');
  platform.ticketing.simulatePayment(token, 'CAPTURED');
  assert.equal((await (await purchase.request(orderPath)).json()).status, 'TICKETS_READY');
  const tickets = await (await purchase.request(`${orderPath}/tickets`)).json();
  assert.equal(tickets.length, 4);
  assert.equal(new Set(tickets.map((ticket: { ticketId: string }) => ticket.ticketId)).size, 4);

  const recovered = browser();
  await recovered.start();
  assert.equal((await recovered.request(orderPath)).status, 404);
  assert.equal((await recovered.request('/v1/session/order-links', 'POST', { email: 'ana@example.test', orderReference: order.orderReference })).status, 202);
  const access = platform.ticketing.readMail().find(mail => mail.kind === 'ORDER_ACCESS');
  assert.ok(access?.token);
  assert.equal((await recovered.request(orderPath)).status, 404);
  assert.equal((await recovered.request('/v1/session/order-claims', 'POST', { mode: 'VIEW', token: access.token })).status, 200);
  await recovered.signIn('ana@example.test');
  assert.equal((await recovered.request('/v1/session/order-claims', 'POST', { mode: 'ATTACH', orderId: order.orderId })).status, 200);
  const secondLogin = browser();
  await secondLogin.start();
  await secondLogin.signIn('ana@example.test');
  assert.equal((await secondLogin.request(orderPath)).status, 200);

  const firstTicketPath = `/v1/tickets/${tickets[0].ticketId}`;
  const secondTicketPath = `/v1/tickets/${tickets[1].ticketId}`;
  assert.equal((await recovered.request(firstTicketPath + '/attendee', 'PATCH', {
    firstName: 'Ana', lastName: 'Fan', version: tickets[0].version
  })).status, 200);
  assert.equal((await recovered.request(secondTicketPath + '/invitations', 'POST', {
    email: 'ion@example.test', version: tickets[1].version
  })).status, 201);
  const invitation = platform.ticketing.readMail().find(mail => mail.kind === 'TICKET_INVITATION');
  assert.ok(invitation?.token);
  const participant = browser();
  await participant.start();
  assert.equal((await participant.request('/v1/session/ticket-invitation-claims', 'POST', { token: invitation.token })).status, 200);
  assert.equal((await participant.request(orderPath)).status, 404);
  assert.equal((await participant.request(firstTicketPath)).status, 404);
  const ticket = await (await participant.request(secondTicketPath)).json();
  const assigned = await (await participant.request(secondTicketPath + '/attendee', 'PATCH', {
    firstName: 'Ion', lastName: 'Fan', version: ticket.version
  })).json();
  const checkedIn = await (await participant.request(secondTicketPath + '/check-in', 'POST', { version: assigned.version })).json();
  assert.equal(checkedIn.admissionStatus, 'READY');
  assert.equal(checkedIn.qrCredential, undefined);
  const readyResponse = await participant.request(secondTicketPath);
  assert.ok((await readyResponse.json()).qrImage.startsWith('data:image/png;base64,'));
  assert.equal(readyResponse.headers.get('Cache-Control'), 'no-store');
  const pdf = await participant.request(secondTicketPath + '/document');
  assert.equal(pdf.headers.get('Content-Type'), 'application/pdf');
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');

  const credential = platform.ticketing.getTicket(participant.actor(), ticket.ticketId).qrCredential!;
  const scanPath = '/v1/admin/events/tideline/scans';
  assert.equal((await participant.request(scanPath, 'POST', { credential, scanId: 'scan-1' })).status, 403);
  const gate = browser();
  await gate.start();
  await gate.signIn('gate@example.test');
  const scans = await Promise.all(['scan-1', 'scan-2'].map(scanId => gate.request(scanPath, 'POST', { credential, scanId }).then(response => response.json())));
  assert.equal(scans.filter(result => result.accepted).length, 1);
  assert.equal((await (await participant.request(secondTicketPath)).json()).admissionStatus, 'CHECKED_IN');
  assert.equal((await participant.request(secondTicketPath + '/document')).status, 409);
});
