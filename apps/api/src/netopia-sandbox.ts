import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import type { SandboxGateway, SandboxObservation } from '@eps/core/commerce/application/sandbox-payments';

const sandbox = 'https://secure-sandbox.netopia-payments.com';
const invalidResponse = 'Invalid NETOPIA Sandbox payment response';
const invalidIpn = 'Invalid NETOPIA Sandbox notification';
const maxBodyBytes = 64 * 1024;
const identifier = /^[A-Za-z0-9_-]{1,128}$/u;
const utf8 = new TextDecoder('utf-8', { fatal: true });

type JsonObject = Record<string, unknown>;
type Start = Parameters<SandboxGateway['start']>[0];
type PaymentIdentity = Parameters<NonNullable<SandboxGateway['status']>>[0];
type Operation = 'start' | 'status' | 'credit';
type Failure = 'transport' | 'http' | 'response';

export class NetopiaSandboxError extends Error {
  override readonly name = 'NetopiaSandboxError';
  readonly operation: Operation;
  readonly kind: Failure;
  readonly httpStatus?: number;
  readonly providerCode?: string;

  constructor(operation: Operation, kind: Failure, httpStatus?: number, providerCode?: string) {
    super(kind === 'http' ? `NETOPIA Sandbox returned HTTP ${httpStatus}`
      : kind === 'transport' ? 'NETOPIA Sandbox request failed' : invalidResponse);
    this.operation = operation;
    this.kind = kind;
    this.httpStatus = httpStatus;
    this.providerCode = providerCode;
  }
}

function object(value: unknown, reason = invalidResponse): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(reason);
  return value as JsonObject;
}

function id(value: unknown, reason = invalidResponse): string {
  if (typeof value !== 'string' || !identifier.test(value)) throw new Error(reason);
  return value;
}

function minor(value: unknown, reason = invalidResponse): number {
  if (typeof value !== 'number' || !/^\d+(?:\.\d{1,2})?$/u.test(String(value))) throw new Error(reason);
  const [whole, fraction = ''] = String(value).split('.');
  const result = Number(BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0')));
  if (!Number.isSafeInteger(result) || result <= 0) throw new Error(reason);
  return result;
}

function paymentStatus(code: unknown, reason: string): SandboxObservation['status'] {
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code < 0) throw new Error(reason);
  // The current handbook distinguishes authorization (3) from capture (5).
  switch (code) {
    case 3: return 'AUTHORIZED';
    case 5: return 'CAPTURED';
    case 8: return 'REFUNDED';
    case 4:
    case 12:
    case 23: return 'DECLINED';
    default: return 'PENDING';
  }
}

function readObservation(value: unknown, posSignature: string, reason: string, expected?: PaymentIdentity): SandboxObservation {
  const payload = object(value, reason);
  const payment = object(payload.payment, reason);
  const order = expected && payload.order === undefined ? {} : object(payload.order, reason);
  const externalOrderId = id(order.orderID === undefined ? expected?.externalOrderId : order.orderID, reason);
  const providerId = id(payment.ntpID, reason);
  if ((expected && (externalOrderId !== expected.externalOrderId || providerId !== expected.providerId)) ||
      (order.posSignature !== undefined && order.posSignature !== posSignature) ||
      (order.ntpID !== undefined && order.ntpID !== providerId)) throw new Error(reason);
  const amountMinor = minor(payment.amount, reason);
  if (payment.currency !== 'RON') throw new Error(reason);
  const currency = payment.currency;
  const status = paymentStatus(payment.status, reason);
  const observationId = createHash('sha256').update(JSON.stringify([externalOrderId, providerId, amountMinor, currency, status])).digest('hex');
  return { observationId, externalOrderId, providerId, amountMinor, currency, status };
}

function urlWithPolicy(value: unknown, allowed: (url: URL) => boolean, reason: string): string {
  if (typeof value !== 'string' || value.length > 4096 || /[\\\u0000-\u0020\u007f]/u.test(value) || !URL.canParse(value)) {
    throw new Error(reason);
  }
  const url = new URL(value);
  if (url.username || url.password || url.hash || !allowed(url)) throw new Error(reason);
  return url.href;
}

function segment(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error(invalidIpn);
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error(invalidIpn);
  return bytes;
}

function ipnObject(bytes: Uint8Array): JsonObject {
  try { return object(JSON.parse(utf8.decode(bytes)), invalidIpn); }
  catch { throw new Error(invalidIpn); }
}

function numericDate(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(invalidIpn);
  // The official SDKs show both standard JWT seconds and the legacy millisecond clock.
  return value < 100_000_000_000 ? value : value / 1000;
}

function providerCode(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const root = value as JsonObject;
  const error = root.error;
  const code = error && typeof error === 'object' ? (error as JsonObject).code : root.code;
  if (typeof code !== 'string' && typeof code !== 'number') return undefined;
  return /^\d{1,5}$/u.test(String(code)) ? String(code) : undefined;
}

export function createNetopiaSandbox({ apiKey, posSignature, notifyUrl, publicKeyPem, fetch: transport = globalThis.fetch, clock = Date.now }: {
  apiKey: string;
  posSignature: string;
  notifyUrl: string;
  publicKeyPem: string;
  fetch?: typeof globalThis.fetch;
  clock?: () => number;
}): SandboxGateway & {
  status(input: PaymentIdentity): Promise<SandboxObservation>;
  credit(input: { providerId: string; amountMinor: number }): Promise<void>;
  verifyIpn(rawBody: Uint8Array, verificationToken: string): SandboxObservation;
} {
  const invalidConfig = 'Invalid NETOPIA Sandbox configuration';
  if (!apiKey || apiKey !== apiKey.trim() || /[\r\n]/u.test(apiKey) || !identifier.test(posSignature) ||
      !/^-----BEGIN (?:RSA )?PUBLIC KEY-----/u.test(publicKeyPem.trim())) throw new Error(invalidConfig);
  const notify = urlWithPolicy(notifyUrl, url => url.protocol === 'https:', invalidConfig);
  let publicKey: ReturnType<typeof createPublicKey>;
  try { publicKey = createPublicKey(publicKeyPem); }
  catch { throw new Error(invalidConfig); }
  if (publicKey.asymmetricKeyType !== 'rsa' || (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error(invalidConfig);

  async function post(path: '/payment/card/start' | '/operation/status' | '/operation/credit', body: JsonObject) {
    let response: Response;
    const operation: Operation = path === '/payment/card/start' ? 'start' : path === '/operation/status' ? 'status' : 'credit';
    try {
      response = await transport(`${sandbox}${path}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Authorization: apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch { throw new NetopiaSandboxError(operation, 'transport'); }
    const data: unknown = await response.json().catch(() => undefined);
    const code = providerCode(data);
    if (!response.ok) throw new NetopiaSandboxError(operation, 'http', response.status, code);
    try { return { value: object(data), httpStatus: response.status, code }; }
    catch { throw new NetopiaSandboxError(operation, 'response', response.status, code); }
  }

  return {
    async start({ externalOrderId, amountMinor, currency, buyer, description, redirectUrl }: Start) {
      const invalidStart = 'Invalid NETOPIA Sandbox payment request';
      const orderID = id(externalOrderId, invalidStart);
      const amount = amountMinor / 100;
      if (!Number.isSafeInteger(amountMinor) || minor(amount, invalidStart) !== amountMinor || currency !== 'RON') {
        throw new Error(invalidStart);
      }
      const redirect = urlWithPolicy(redirectUrl,
        url => url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'), invalidStart);
      const address = { email: buyer.email, firstName: buyer.firstName, lastName: buyer.lastName, country: 642,
        ...(buyer.phone ? { phone: buyer.phone } : {}) };
      const result = await post('/payment/card/start', {
        config: { notifyUrl: notify, redirectUrl: redirect, cancelUrl: redirect, language: 'ro' },
        order: { orderID, posSignature, dateTime: new Date(clock()).toISOString(), description, amount, currency,
          billing: address, shipping: address },
        payment: { options: { installments: 0 }, instrument: { type: 'card' } },
      });
      try {
        const payment = object(result.value.payment);
        const order = result.value.order === undefined ? {} : object(result.value.order);
        const providerId = id(payment.ntpID);
        if ((payment.amount !== undefined && minor(payment.amount) !== amountMinor) ||
            (payment.currency !== undefined && payment.currency !== currency) ||
            (order.orderID !== undefined && order.orderID !== orderID) ||
            (order.posSignature !== undefined && order.posSignature !== posSignature) ||
            (order.ntpID !== undefined && order.ntpID !== providerId)) throw new Error(invalidResponse);
        const paymentUrl = urlWithPolicy(payment.paymentURL, url => url.origin === sandbox && url.pathname === '/ui/card', invalidResponse);
        return { providerId, paymentUrl };
      } catch { throw new NetopiaSandboxError('start', 'response', result.httpStatus, result.code); }
    },
    async status(input: PaymentIdentity) {
      const orderID = id(input.externalOrderId);
      const ntpID = id(input.providerId);
      const result = await post('/operation/status', { posID: posSignature, ntpID, orderID });
      try { return readObservation(result.value, posSignature, invalidResponse, input); }
      catch { throw new NetopiaSandboxError('status', 'response', result.httpStatus, result.code); }
    },
    async credit({ providerId, amountMinor }) {
      const amount = amountMinor / 100;
      if (!Number.isSafeInteger(amountMinor) || minor(amount) !== amountMinor) throw new Error('Invalid NETOPIA credit amount');
      await post('/operation/credit', { ntpID: id(providerId), amount });
    },
    verifyIpn(rawBody: Uint8Array, verificationToken: string) {
      if (!rawBody.byteLength || rawBody.byteLength > maxBodyBytes || verificationToken.length > 8192) throw new Error(invalidIpn);
      const parts = verificationToken.split('.');
      if (parts.length !== 3) throw new Error(invalidIpn);
      const [header, claims, signature] = parts;
      const jwtHeader = ipnObject(segment(header));
      if (jwtHeader.alg !== 'RS512' || (jwtHeader.typ !== undefined && jwtHeader.typ !== 'JWT') || jwtHeader.crit !== undefined ||
          jwtHeader.b64 !== undefined ||
          !verify('RSA-SHA512', Buffer.from(`${header}.${claims}`, 'ascii'), publicKey, segment(signature))) throw new Error(invalidIpn);
      const jwt = ipnObject(segment(claims));
      const audience: unknown = Array.isArray(jwt.aud) ? jwt.aud[0] : jwt.aud;
      if (jwt.iss !== 'NETOPIA Payments' || audience !== posSignature || typeof jwt.sub !== 'string') throw new Error(invalidIpn);
      const now = clock() / 1000;
      const issued = numericDate(jwt.iat);
      const notBefore = numericDate(jwt.nbf);
      const expires = numericDate(jwt.exp);
      if ((issued !== undefined && issued > now) || (notBefore !== undefined && notBefore > now) ||
          (expires !== undefined && expires <= now)) throw new Error(invalidIpn);
      const given = Buffer.from(jwt.sub);
      const expected = Buffer.from(createHash('sha512').update(rawBody).digest('base64'));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error(invalidIpn);
      return readObservation(ipnObject(rawBody), posSignature, invalidIpn);
    },
  };
}
