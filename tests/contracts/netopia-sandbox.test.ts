import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { createNetopiaSandbox, NetopiaSandboxError } from '../../apps/api/src/netopia-sandbox.ts';

const sandbox = 'https://secure-sandbox.netopia-payments.com';
const paymentUrl = `${sandbox}/ui/card?p=fixture`;
const clock = () => Date.parse('2027-01-01T10:00:00Z');
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const posSignature = 'EPS-SANDBOX-FIXTURE';
const config = {
  apiKey: 'fixture-api-key', posSignature, notifyUrl: 'https://eps.example.invalid/netopia/ipn',
  publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), clock,
};
const input = {
  externalOrderId: 'attempt-1', amountMinor: 7929, currency: 'RON' as const,
  buyer: { firstName: 'Ana', lastName: 'Popescu', email: 'buyer@example.invalid', phone: '+40700000000' },
  description: 'Bilet EPS', redirectUrl: 'http://localhost:3001/payment-verification/?id=order-1',
};
const identity = { externalOrderId: input.externalOrderId, providerId: '2502464' };
const payment = { ntpID: identity.providerId, amount: 79.29, currency: 'RON', status: 5 };
const order = { orderID: identity.externalOrderId, posSignature };
const responseError = /Invalid NETOPIA Sandbox payment response/u;
const ipnError = /Invalid NETOPIA Sandbox notification/u;

function jwt(raw: Uint8Array, extra: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    iss: 'NETOPIA Payments', aud: [posSignature], iat: clock() / 1000 - 10, exp: clock() / 1000 + 60,
    sub: createHash('sha512').update(raw).digest('base64'), ...extra,
  };
  const details = `${enc({ alg: 'RS512', typ: 'JWT', ...header })}.${enc(claims)}`;
  return `${details}.${sign('RSA-SHA512', Buffer.from(details), keys.privateKey).toString('base64url')}`;
}

test('NETOPIA starts a hosted Sandbox payment with exact identifiers, cents, and no card data', async () => {
  let calls = 0;
  const adapter = createNetopiaSandbox({ ...config, async fetch(url, init) {
    calls++;
    assert.equal(url, `${sandbox}/payment/card/start`);
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('Authorization'), config.apiKey);
    const address = { ...input.buyer, country: 642 };
    assert.deepEqual(JSON.parse(String(init?.body)), {
      config: { notifyUrl: config.notifyUrl, redirectUrl: input.redirectUrl, cancelUrl: input.redirectUrl, language: 'ro' },
      order: { orderID: input.externalOrderId, posSignature, dateTime: new Date(clock()).toISOString(),
        description: input.description, amount: 79.29, currency: 'RON', billing: address, shipping: address },
      payment: { options: { installments: 0 }, instrument: { type: 'card' } },
    });
    return Response.json({ payment: { ntpID: identity.providerId, paymentURL: paymentUrl, status: 1 } });
  } });
  assert.deepEqual(await adapter.start(input), { providerId: identity.providerId, paymentUrl });
  assert.equal(calls, 1);
});

test('NETOPIA never follows a redirect or switches away from the documented hosted Sandbox URL', async () => {
  const invalid = [
    'http://secure-sandbox.netopia-payments.com/ui/card',
    'https://secure.mobilpay.ro/ui/card',
    'https://secure-sandbox.netopia-payments.com.example.invalid/ui/card',
    'https://secure-sandbox.netopia-payments.com:8443/ui/card',
    'https://fixture@secure-sandbox.netopia-payments.com/ui/card',
    `${sandbox}/operation/status`,
  ];
  for (const paymentURL of invalid) {
    const adapter = createNetopiaSandbox({ ...config, fetch: async () => Response.json({ payment: { ...payment, paymentURL } }) });
    await assert.rejects(adapter.start(input), responseError);
  }
  let calls = 0;
  const adapter = createNetopiaSandbox({ ...config, async fetch(_url, init) {
    calls++;
    assert.equal(init?.redirect, 'error');
    return new Response(null, { status: 302, headers: { Location: 'https://example.invalid' } });
  } });
  await assert.rejects(adapter.start(input), /HTTP 302/u);
  assert.equal(calls, 1);
  const unknown = createNetopiaSandbox({ ...config, fetch: async () => Response.json({ payment: { paymentURL: paymentUrl } }) });
  await assert.rejects(unknown.start(input), responseError);
});

test('NETOPIA status uses the same POS, binds returned identity and distinguishes authorized, captured and final refusal', async () => {
  const statuses = new Map([
    [0, 'PENDING'], [1, 'PENDING'], [3, 'AUTHORIZED'], [5, 'CAPTURED'], [8, 'REFUNDED'], [4, 'DECLINED'], [12, 'DECLINED'],
    [23, 'DECLINED'], [11, 'PENDING'], [13, 'PENDING'], [15, 'PENDING'], [98, 'PENDING'],
  ]);
  for (const [status, expected] of statuses) {
    const adapter = createNetopiaSandbox({ ...config, async fetch(url, init) {
      assert.equal(url, `${sandbox}/operation/status`);
      assert.deepEqual(JSON.parse(String(init?.body)), { posID: posSignature, ntpID: identity.providerId, orderID: identity.externalOrderId });
      return Response.json({ order, payment: { ...payment, status }, error: { code: '101' } });
    } });
    const result = await adapter.status(identity);
    assert.equal(result.status, expected);
    assert.equal(result.amountMinor, 7929);
    assert.equal(result.providerId, identity.providerId);
  }
  const incomplete = createNetopiaSandbox({ ...config, fetch: async () => Response.json({ payment }) });
  assert.equal((await incomplete.status(identity)).externalOrderId, identity.externalOrderId);
  const mismatches = [
    { order: { ...order, orderID: 'another-order' }, payment },
    { order: { ...order, orderID: null }, payment },
    { order: { ...order, posSignature: 'WRONG-POS' }, payment },
    { order, payment: { ...payment, ntpID: '999' } },
    { order, payment: { ...payment, currency: 'EUR' } },
    { order, payment: { ...payment, amount: 79.291 } },
    { order, payment: { ...payment, amount: '79.29' } },
  ];
  for (const mismatch of mismatches) {
    const adapter = createNetopiaSandbox({ ...config, fetch: async () => Response.json(mismatch) });
    await assert.rejects(adapter.status(identity), responseError);
  }
});

test('NETOPIA verifies a signed byte-exact IPN and deduplicates equivalent Sandbox polls', async () => {
  const adapter = createNetopiaSandbox({ ...config, fetch: async () => Response.json({ order, payment }) });
  const body = Buffer.from(`${JSON.stringify({ order: { orderID: order.orderID }, payment, sample: 'România' }, null, 2)}\n`);
  const expected = await adapter.status(identity);
  assert.deepEqual(adapter.verifyIpn(body, jwt(body)), expected);
  assert.deepEqual(adapter.verifyIpn(body, jwt(body, { aud: posSignature, iat: clock() - 1000, exp: clock() + 1000 })), expected);
  assert.equal(expected.status, 'CAPTURED');
  assert.equal(expected.amountMinor, 7929);
  assert.match(expected.observationId, /^[0-9a-f]{64}$/u);
});

test('NETOPIA rejects altered bytes, invalid signature, mismatched merchant and invalid JWT claims', () => {
  const adapter = createNetopiaSandbox({ ...config, fetch: async () => { throw new Error('Unexpected transport'); } });
  const body = Buffer.from(`${JSON.stringify({ order, payment })}\n`);
  const token = jwt(body);
  assert.throws(() => adapter.verifyIpn(Buffer.from(body.toString().trim()), token), ipnError);
  const [head, claims, signature] = token.split('.');
  const altered = Buffer.from(signature, 'base64url');
  altered[0] ^= 1;
  assert.throws(() => adapter.verifyIpn(body, `${head}.${claims}.${altered.toString('base64url')}`), ipnError);
  assert.throws(() => adapter.verifyIpn(body, 'invalid-token'), ipnError);
  for (const invalid of [
    { iss: 'Wrong issuer' }, { aud: ['OTHER-POS', posSignature] }, { sub: 'wrong-digest' },
    { iat: clock() / 1000 + 1 }, { nbf: clock() + 1000 }, { exp: clock() / 1000 }, { exp: 'expired' },
  ]) {
    assert.throws(() => adapter.verifyIpn(body, jwt(body, invalid)), ipnError);
  }
  assert.throws(() => adapter.verifyIpn(body, jwt(body, {}, { alg: 'RS256' })), ipnError);
  const wrongPos = Buffer.from(JSON.stringify({ order: { ...order, posSignature: 'WRONG-POS' }, payment }));
  assert.throws(() => adapter.verifyIpn(wrongPos, jwt(wrongPos)), ipnError);
});

test('NETOPIA leaves a failed transmission ambiguous without retry or provider body disclosure', async () => {
  let calls = 0;
  const adapter = createNetopiaSandbox({ ...config, async fetch() {
    calls++;
    return Response.json({ error: { code: 'Private provider diagnostic' } }, { status: 503 });
  } });
  await assert.rejects(adapter.start(input), error => {
    assert.ok(error instanceof NetopiaSandboxError);
    assert.equal(error.message, 'NETOPIA Sandbox returned HTTP 503');
    assert.deepEqual({ ...error }, {
      name: 'NetopiaSandboxError', operation: 'start', kind: 'http', httpStatus: 503, providerCode: undefined,
    });
    return true;
  });
  assert.equal(calls, 1);
  const rejected = createNetopiaSandbox({ ...config, fetch: async () =>
    Response.json({ error: { code: '104', message: 'Private provider diagnostic' } }, { status: 400 }) });
  await assert.rejects(rejected.status(identity), {
    name: 'NetopiaSandboxError', operation: 'status', kind: 'http', httpStatus: 400, providerCode: '104',
  });
  assert.throws(() => createNetopiaSandbox({ ...config, notifyUrl: 'http://localhost:3001/ipn' }), /configuration/u);
  assert.throws(() => createNetopiaSandbox({ ...config, publicKeyPem: 'not a public key' }), /configuration/u);
});
