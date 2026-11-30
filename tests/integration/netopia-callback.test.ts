import assert from 'node:assert/strict';
import { test } from 'node:test';
import { netopiaCallback, type SandboxCallbackEvent } from '../../apps/api/src/netopia-callback.ts';
import { TicketingError } from '../../packages/core/src/commerce/domain/ticketing.ts';

const ipn = {
  version: '2.0', routeKey: 'POST /ipn', rawPath: '/ipn', requestContext: { http: { method: 'POST' } },
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sample-token' },
} as const satisfies SandboxCallbackEvent;

test('the staging callback verifies the exact bytes before acknowledging a durable observation', async () => {
  const body = Buffer.from('{ "order": "Țară" }\n');
  const observation = { externalOrderId: 'test-order', providerId: 'test-provider', observationId: 'test-ipn',
    amountMinor: 15900, currency: 'RON', status: 'CAPTURED' } as const;
  const calls: string[] = [];
  const callback = netopiaCallback({
    browserOrigin: 'http://localhost:3001',
    verifyIpn(bytes, token) {
      assert.deepEqual(Buffer.from(bytes), body);
      assert.equal(token, 'sample-token');
      calls.push('verify');
      return observation;
    },
    async observe(value) { assert.deepEqual(value, observation); calls.push('store'); },
  });
  const refused = await callback({ ...ipn, body: body.toString(), headers: { ...ipn.headers, 'Verification-Token': 'other' } });
  assert.equal(refused.statusCode, 401);
  assert.deepEqual(calls, []);
  const accepted = await callback({ ...ipn, body: body.toString('base64'), isBase64Encoded: true });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(JSON.parse(accepted.body), { errorCode: 0 });
  assert.deepEqual(calls, ['verify', 'store']);
  const failed = netopiaCallback({ browserOrigin: 'http://localhost:3001', verifyIpn: () => observation,
    async observe() { throw new TicketingError(409, 'PAYMENT_BUSY', 'Retry', true); } });
  assert.equal((await failed({ ...ipn, body: body.toString() })).statusCode, 503);
  assert.equal((await callback({ ...ipn, rawPath: '/v1/orders', body: body.toString() })).statusCode, 404);
});

test('NETOPIA browser return can only navigate to the matching order page on the staging proxy', async () => {
  const callback = netopiaCallback({ browserOrigin: 'http://localhost:3001',
    verifyIpn: () => { throw new Error('Browser redirects are not observations'); }, async observe() {} });
  const response = await callback({ version: '2.0', routeKey: 'GET /return/{orderId}', rawPath: '/return/test-order',
    requestContext: { http: { method: 'GET' } } });
  assert.equal(response.statusCode, 303);
  assert.equal(new Headers(response.headers).get('Location'), 'http://localhost:3001/payment-verification/?id=test-order&pspReturn=1');
});
