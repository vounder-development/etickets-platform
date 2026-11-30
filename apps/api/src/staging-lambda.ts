import { randomUUID } from 'node:crypto';
import { routes } from '@eps/contracts/http';
import { createPersistentAdmission } from '@eps/core/admission/application/persistent-admission';
import { createPersistentOrders } from '@eps/core/commerce/application/persistent-orders';
import { createSandboxPayments } from '@eps/core/commerce/application/sandbox-payments';
import { createHoldExpiry, createPersistentReservations } from '@eps/core/commerce/application/persistent-reservations';
import { TicketingError, invalid } from '@eps/core/commerce/domain/ticketing';
import { createDynamoAdmissionStore } from '@eps/dynamo/admission';
import { createDynamoCatalogReader } from '@eps/dynamo/catalog-reader';
import { createDynamoGuestSessions, type GuestSessions } from '@eps/dynamo/guest-sessions';
import { createDynamoHoldExpiryStore } from '@eps/dynamo/hold-expiry';
import { createDynamoInventoryReader } from '@eps/dynamo/inventory';
import { createDynamoOrderStore } from '@eps/dynamo/orders';
import { createDynamoReservationStore } from '@eps/dynamo/reservations';
import { createDynamoSandboxPaymentStore } from '@eps/dynamo/sandbox-payments';
import { createProductionCatalog } from '../../../packages/bootstrap/src/aws-catalog.ts';
import { ticketPDF, ticketQR } from './documents.ts';
import { netopiaCallback, type SandboxCallbackEvent } from './netopia-callback.ts';
import { createNetopiaSandbox, NetopiaSandboxError } from './netopia-sandbox.ts';
import { readSandboxConfig } from './netopia-sandbox-config.ts';
import { apiHeaders, missingResource, respondWithCatalog, type PublicCatalog } from './public-catalog.ts';
import { cookieProof, hash, randomProof, sameProof } from './session-proof.ts';

export type StagingHttp = Readonly<{
  operation: 'http'; method: string; path: string; headers: Record<string, string>; body?: string;
}>;
type StagingInvocation = StagingHttp | Readonly<{ operation: 'tick'; scheduledAt?: string }>;
export type StagingReply = { status: number; headers: Record<string, string>; cookies: string[]; body: string; isBase64Encoded?: true };

const sessionCookie = 'eps_staging_session';
const sessionSeconds = 8 * 60 * 60;
const queuePath = /^\/v1\/events\/([A-Za-z0-9_-]{1,128})\/queue$/u;
const reservationPath = /^\/v1\/reservations\/([A-Za-z0-9_-]{1,128})$/u;
const orderPath = /^\/v1\/orders\/([A-Za-z0-9_-]{1,128})(\/tickets)?$/u;
const ticketPath = /^\/v1\/tickets\/([A-Za-z0-9_-]{1,128})(\/document)?$/u;
const csrf = (credential: string) => hash(`eps/staging/csrf/v1:${credential}`);

function reportSandboxFailure(error: unknown): never {
  if (error instanceof NetopiaSandboxError) console.warn('NETOPIA Sandbox request failed', {
    operation: error.operation, kind: error.kind, status: error.httpStatus, code: error.providerCode,
  });
  throw error;
}

function parseBody(request: StagingHttp, headers: Headers): unknown {
  if (headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new TicketingError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Cererea trebuie să conțină JSON.');
  }
  if (Buffer.byteLength(request.body ?? '') > 4096) throw new TicketingError(413, 'INVALID_INPUT', 'Cererea este prea mare.');
  try { return JSON.parse(request.body ?? ''); }
  catch { throw invalid('Cererea trebuie să conțină JSON valid.'); }
}

export function stagingHandler({ origin, guestSessions, catalog, admission, reservations, orders, sandbox, expiry, queueEvents, clock = Date.now }: {
  origin: string;
  guestSessions: GuestSessions;
  catalog: PublicCatalog;
  admission: ReturnType<typeof createPersistentAdmission>;
  reservations: ReturnType<typeof createPersistentReservations>;
  orders?: ReturnType<typeof createPersistentOrders>;
  sandbox?: ReturnType<typeof createSandboxPayments>;
  expiry: ReturnType<typeof createHoldExpiry>;
  queueEvents: readonly string[];
  clock?: () => number;
}) {
  const local = new URL(origin);
  if (origin !== local.origin || local.protocol !== 'http:' || local.hostname !== 'localhost') {
    throw new Error('Staging requires an HTTP localhost origin');
  }
  const orderService = sandbox ?? orders;
  const checkoutMode = sandbox ? 'NETOPIA_SANDBOX' : orders ? 'ORDER_PREVIEW' : 'HOLD_ONLY';

  async function http(event: StagingHttp): Promise<Response> {
    const correlationId = randomUUID();
    const responseHeaders = apiHeaders(correlationId);
    const json = (data: unknown, status = 200) => Response.json(data, { status, headers: responseHeaders });
    const failure = (error: TicketingError) => json({ code: error.code, message: error.message, retryable: error.retryable, correlationId }, error.status);
    try {
      const method = event.method;
      const url = new URL(event.path, origin);
      if (url.origin !== origin || !event.path.startsWith('/') || event.path.startsWith('//') ||
        !url.pathname.startsWith('/v1/') || !['GET', 'POST', 'PATCH'].includes(method)) return missingResource(correlationId);
      const headers = new Headers(event.headers);
      const publicResult = await respondWithCatalog(new Request(url, {
        method, headers, body: method === 'POST' ? event.body : undefined,
      }), catalog);
      if (publicResult) return publicResult;

      const path = url.pathname;
      const sessionPath = method === 'GET' && (path === '/v1/session' || path === '/v1/checkout/session');
      const eventId = queuePath.exec(path)?.[1];
      const reservationId = reservationPath.exec(path)?.[1];
      const queue = eventId && (method === 'GET' || method === 'POST');
      const reserve = method === 'POST' && path === '/v1/reservations';
      const held = reservationId && (method === 'GET' || method === 'PATCH');
      const startOrder = orderService && method === 'POST' && path === '/v1/orders';
      const order = orderService && method === 'GET' ? orderPath.exec(path) : null;
      const ticket = sandbox && method === 'GET' ? ticketPath.exec(path) : null;
      if (!sessionPath && !queue && !reserve && !held && !startOrder && (!order || (order[2] && !sandbox)) && !ticket) {
        return missingResource(correlationId);
      }
      let credential = cookieProof(headers.get('Cookie') ?? '', sessionCookie);
      let session = credential ? await guestSessions.read(hash(credential), clock()) : undefined;
      if (sessionPath) {
        if (!session || !credential) {
          credential = randomProof();
          session = { sessionId: randomUUID(), expiresAt: clock() + sessionSeconds * 1000 };
          await guestSessions.create(hash(credential), session);
          // WebKit rejects Secure cookies over HTTP localhost. This cookie only authorizes the isolated test tables.
          responseHeaders.append('Set-Cookie', `${sessionCookie}=${credential}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionSeconds}`);
        }
        return json({ csrfToken: csrf(credential) });
      }
      if (!session || !credential) throw new TicketingError(401, 'SESSION_REQUIRED', 'Reîncarcă pagina pentru a continua.');
      const actor = { sessionId: session.sessionId };
      if (method === 'GET') {
        if (queue && eventId) return json(await admission.getQueue(actor.sessionId, eventId));
        if (order && orderService) {
          if (!order[2]) return json({ ...await orderService.getOrder(actor, order[1]), checkoutMode });
          if (sandbox) return json(await sandbox.getOrderTickets(actor, order[1]));
        }
        if (ticket && sandbox) {
          const { qrCredential, ...details } = await sandbox.getTicket(actor, ticket[1]);
          if (!ticket[2]) return json({ ...details, ...(qrCredential ? { qrImage: await ticketQR(qrCredential) } : {}) });
          if (!qrCredential) throw new TicketingError(409, 'TICKET_NOT_READY', 'Biletul nu este pregătit pentru intrare.');
          responseHeaders.set('Content-Type', 'application/pdf');
          responseHeaders.set('Content-Disposition', `attachment; filename="eps-${details.ticketId}.pdf"`);
          return new Response(new Uint8Array(await ticketPDF(details, qrCredential)), { headers: responseHeaders });
        }
        return json({ ...await reservations.getReservation(actor.sessionId, reservationId!), checkoutMode });
      }

      if (headers.get('Origin') !== origin || !sameProof(headers.get('X-CSRF-Token'), csrf(credential))) {
        throw new TicketingError(403, 'FORBIDDEN', 'Acțiunea nu este permisă.');
      }
      const key = headers.get('Idempotency-Key') ?? '';
      if (!/^[A-Za-z0-9_.:-]{8,128}$/u.test(key)) throw invalid('Cheia de idempotență lipsește sau este invalidă.');
      const payload = parseBody(event, headers);
      if (queue && eventId) {
        if (!routes.joinQueue.body.safeParse(payload).success) throw invalid('Datele cererii sunt invalide.');
        return json(await admission.joinQueue(session.sessionId, eventId));
      }
      if (reserve) {
        const input = routes.reserve.body.safeParse(payload);
        if (!input.success) throw invalid('Datele cererii sunt invalide.');
        return json({ ...await reservations.reserve(session.sessionId, input.data, key), checkoutMode }, 201);
      }
      if (orderService && startOrder) {
        const input = routes.startOrder.body.safeParse(payload);
        if (!input.success) throw invalid('Datele cererii sunt invalide.');
        if (input.data.reservationVersion === undefined) throw invalid('Versiunea rezervării este necesară.');
        const { buyer, reservationId, reservationVersion } = input.data;
        return json({ ...await orderService.startOrder(actor, { buyer, reservationId, reservationVersion }, key), checkoutMode }, 201);
      }
      const input = routes.replace.body.safeParse(payload);
      if (!input.success) throw invalid('Datele cererii sunt invalide.');
      return json({ ...await reservations.replaceReservation(session.sessionId, reservationId!, input.data, key), checkoutMode });
    } catch (error) {
      if (error instanceof TicketingError) return failure(error);
      console.error('Staging commerce request failed', { correlationId, type: error instanceof Error ? error.name : 'unknown' });
      return failure(new TicketingError(503, 'UNAVAILABLE', 'Serviciul este momentan indisponibil.', true));
    }
  }

  async function tick(scheduledAt: string | undefined) {
    const time = scheduledAt === undefined ? clock() : Date.parse(scheduledAt);
    if (!Number.isFinite(time)) throw new Error('Invalid staging scheduler time');
    const { examined, released } = await expiry.expireDue();
    let admitted = 0;
    for (const id of queueEvents) {
      try { admitted += await admission.tick(id, time); }
      catch (error) {
        // The staging schedule can start before the operator seeds the event.
        if (!(error instanceof TicketingError) || error.code !== 'NOT_FOUND') throw error;
      }
    }
    const result = { examined, released, admitted };
    console.info('commerce.staging_tick', result);
    return result;
  }

  return async (event: StagingInvocation): Promise<StagingReply | Awaited<ReturnType<typeof tick>>> => {
    if (event.operation === 'tick') return tick(event.scheduledAt);
    if (event.operation !== 'http') throw new Error('Unknown staging operation');
    const response = await http(event);
    const cookies = response.headers.getSetCookie();
    response.headers.delete('Set-Cookie');
    const binary = response.headers.get('Content-Type') === 'application/pdf';
    return { status: response.status, headers: Object.fromEntries(response.headers), cookies,
      ...(binary ? { isBase64Encoded: true, body: Buffer.from(await response.arrayBuffer()).toString('base64') } : { body: await response.text() }) };
  };
}

async function configure() {
  const { EPS_PROFILE, CATALOG_TABLE, COMMERCE_TABLE, ACCOUNTS_TABLE, WAITING_INDEX, HOLD_DUE_INDEX,
    QUEUE_EVENT_IDS, STAGING_ORIGIN, STAGING_PAYMENT_MODE, NETOPIA_SANDBOX_SECRET_ARN,
    NETOPIA_SANDBOX_IPN_KEY_PARAMETER, NETOPIA_SANDBOX_CALLBACK_ORIGIN } = process.env;
  if (EPS_PROFILE !== 'aws-staging' || CATALOG_TABLE !== 'eps-staging-catalog' || COMMERCE_TABLE !== 'eps-staging-commerce' ||
    ACCOUNTS_TABLE !== 'eps-staging-accounts' || WAITING_INDEX !== 'waiting' || HOLD_DUE_INDEX !== 'hold-due' || !STAGING_ORIGIN) {
    throw new Error('Stage reservations require the isolated AWS staging tables and indexes');
  }
  const tables = { catalogTableName: CATALOG_TABLE, commerceTableName: COMMERCE_TABLE };
  const checkoutMode = STAGING_PAYMENT_MODE === 'ORDER_PREVIEW' ? 'ORDER_PREVIEW' : 'HOLD_ONLY';
  let sandbox: ReturnType<typeof createSandboxPayments> | undefined;
  let callback: ReturnType<typeof netopiaCallback> | undefined;
  if (STAGING_PAYMENT_MODE === 'NETOPIA_SANDBOX') {
    if (!NETOPIA_SANDBOX_SECRET_ARN || !NETOPIA_SANDBOX_IPN_KEY_PARAMETER || !NETOPIA_SANDBOX_CALLBACK_ORIGIN) {
      throw new Error('The NETOPIA Sandbox references are required');
    }
    const origin = new URL(NETOPIA_SANDBOX_CALLBACK_ORIGIN);
    if (origin.origin !== NETOPIA_SANDBOX_CALLBACK_ORIGIN || origin.protocol !== 'https:' ||
        !/^[a-z0-9]+\.execute-api\.eu-central-1\.amazonaws\.com$/u.test(origin.hostname)) {
      throw new Error('Invalid NETOPIA Sandbox callback origin');
    }
    const config = await readSandboxConfig(NETOPIA_SANDBOX_SECRET_ARN, NETOPIA_SANDBOX_IPN_KEY_PARAMETER);
    const gateway = createNetopiaSandbox({ ...config, notifyUrl: new URL('/ipn', origin).href });
    sandbox = createSandboxPayments({
      orders: createPersistentOrders(createDynamoOrderStore(tables), { clock: Date.now, id: randomUUID, sandbox: true }),
      store: createDynamoSandboxPaymentStore(tables), clock: Date.now, id: randomUUID,
      gateway: {
        start: input => gateway.start(input).catch(reportSandboxFailure),
        status: input => gateway.status(input).catch(reportSandboxFailure),
      },
      redirectUrl: orderId => new URL(`/return/${orderId}`, origin).href,
    });
    callback = netopiaCallback({ browserOrigin: STAGING_ORIGIN, verifyIpn: gateway.verifyIpn, observe: sandbox.observe });
  }
  const stage = stagingHandler({
    origin: STAGING_ORIGIN,
    guestSessions: createDynamoGuestSessions({ tableName: ACCOUNTS_TABLE }),
    catalog: createProductionCatalog(createDynamoCatalogReader({ tableName: CATALOG_TABLE }), Date.now,
      createDynamoInventoryReader({ tableName: COMMERCE_TABLE }), sandbox ? { salesEnabled: true } : { checkoutMode }),
    admission: createPersistentAdmission(createDynamoAdmissionStore({ ...tables, waitingIndexName: WAITING_INDEX }),
      { clock: Date.now, id: randomUUID, permitMs: 180_000 }),
    reservations: createPersistentReservations(createDynamoReservationStore(tables), { clock: Date.now, id: randomUUID, holdMs: sandbox ? 600_000 : 120_000 }),
    sandbox,
    orders: checkoutMode === 'ORDER_PREVIEW'
      ? createPersistentOrders(createDynamoOrderStore({ ...tables, retentionSeconds: 86_400 }), { clock: Date.now, id: randomUUID })
      : undefined,
    expiry: createHoldExpiry(createDynamoHoldExpiryStore({ tableName: COMMERCE_TABLE, indexName: HOLD_DUE_INDEX }), { clock: Date.now }),
    queueEvents: (QUEUE_EVENT_IDS ?? '').split(',').filter(id => /^[A-Za-z0-9_-]{1,128}$/u.test(id)),
  });
  return { stage, callback };
}

let deployed: ReturnType<typeof configure> | undefined;
export async function handler(event: StagingInvocation | SandboxCallbackEvent) {
  if (!deployed) {
    deployed = configure().catch(error => { deployed = undefined; throw error; });
  }
  const { stage, callback } = await deployed;
  if ('version' in event) return callback ? callback(event) : { statusCode: 404, body: '' };
  return stage(event);
}
