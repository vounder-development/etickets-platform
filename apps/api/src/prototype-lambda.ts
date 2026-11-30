import { randomUUID } from 'node:crypto';
import { routes } from '@eps/contracts/http';
import { createPersistentAdmission } from '@eps/core/admission/application/persistent-admission';
import { createPersistentOrders } from '@eps/core/commerce/application/persistent-orders';
import { createHoldExpiry, createPersistentReservations } from '@eps/core/commerce/application/persistent-reservations';
import { TicketingError, invalid } from '@eps/core/commerce/domain/ticketing';
import { createDynamoAdmissionStore } from '@eps/dynamo/admission';
import { createDynamoCatalogReader } from '@eps/dynamo/catalog-reader';
import { createDynamoGuestSessions, type GuestSessions } from '@eps/dynamo/guest-sessions';
import { createDynamoHoldExpiryStore } from '@eps/dynamo/hold-expiry';
import { createDynamoInventoryReader } from '@eps/dynamo/inventory';
import { createDynamoOrderStore } from '@eps/dynamo/orders';
import { createDynamoReservationStore } from '@eps/dynamo/reservations';
import { createProductionCatalog } from '../../../packages/bootstrap/src/aws-catalog.ts';
import { purchaseDemoTenantId } from '../../../packages/bootstrap/src/purchase-demo-catalog.ts';
import { ticketPDF, ticketQR } from './documents.ts';
import { apiHeaders, missingResource, respondWithCatalog, type PublicCatalog } from './public-catalog.ts';
import { cookie, cookieProof, hash, randomProof, sameProof } from './session-proof.ts';

type FunctionEvent = Readonly<{
  rawPath: string;
  rawQueryString?: string;
  requestContext: { http: { method: string } };
  cookies?: string[];
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}>;
type Invocation = FunctionEvent | Readonly<{ operation: 'tick'; scheduledAt?: string }>;
const sessionCookie = '__Host-eps_prototype';
const sessionSeconds = 7 * 86_400;
const queuePath = /^\/v1\/events\/([A-Za-z0-9_-]{1,128})\/queue$/u;
const reservationPath = /^\/v1\/reservations\/([A-Za-z0-9_-]{1,128})$/u;
const orderPath = /^\/v1\/orders\/([A-Za-z0-9_-]{1,128})(\/tickets)?$/u;
const ticketPath = /^\/v1\/tickets\/([A-Za-z0-9_-]{1,128})(\/document)?$/u;
const csrf = (credential: string) => hash(`eps/prototype/csrf/v1:${credential}`);

async function parseBody(request: Request) {
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new TicketingError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Cererea trebuie să conțină JSON.');
  }
  const body = await request.text();
  if (Buffer.byteLength(body) > 4096) throw new TicketingError(413, 'INVALID_INPUT', 'Cererea este prea mare.');
  try { return JSON.parse(body) as unknown; }
  catch { throw invalid('Cererea trebuie să conțină JSON valid.'); }
}

export function prototypeHandler({ origin, guestSessions, catalog, admission, reservations, orders, expiry, clock = Date.now }: {
  origin: string;
  guestSessions: GuestSessions;
  catalog: PublicCatalog;
  admission: Pick<ReturnType<typeof createPersistentAdmission>, 'joinQueue' | 'getQueue'>;
  reservations: ReturnType<typeof createPersistentReservations>;
  orders: ReturnType<typeof createPersistentOrders>;
  expiry: Pick<ReturnType<typeof createHoldExpiry>, 'expireDue'>;
  clock?: () => number;
}) {
  const site = new URL(origin);
  if (site.origin !== origin || site.protocol !== 'https:') throw new Error('Prototype checkout requires an HTTPS origin');

  async function http(event: FunctionEvent): Promise<Response> {
    const correlationId = randomUUID();
    const headers = apiHeaders(correlationId);
    const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
    const failure = (error: TicketingError) => json({ code: error.code, message: error.message, retryable: error.retryable, correlationId }, error.status);
    try {
      const method = event.requestContext.http.method;
      const path = event.rawPath;
      if (!path.startsWith('/v1/') || !['GET', 'HEAD', 'POST', 'PATCH'].includes(method)) return missingResource(correlationId);
      const url = new URL(path, site);
      if (url.origin !== origin || url.pathname !== path) return missingResource(correlationId);
      url.search = event.rawQueryString ?? '';
      const requestHeaders = new Headers(Object.entries(event.headers ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const raw = method === 'POST' || method === 'PATCH' ? event.body ?? undefined : undefined;
      const body = raw && event.isBase64Encoded ? new Uint8Array(Buffer.from(raw, 'base64')) : raw;
      const request = new Request(url, { method: method === 'HEAD' ? 'GET' : method, headers: requestHeaders, body });
      const publicResult = await respondWithCatalog(request, catalog);
      if (publicResult) return publicResult;

      const get = method === 'GET';
      const post = method === 'POST';
      const sessionPath = get && path === '/v1/checkout/session';
      const eventId = get || post ? queuePath.exec(path)?.[1] : undefined;
      const reservationId = get || method === 'PATCH' ? reservationPath.exec(path)?.[1] : undefined;
      const order = get ? orderPath.exec(path) : null;
      const ticket = get ? ticketPath.exec(path) : null;
      const reserve = post && path === '/v1/reservations';
      const startOrder = post && path === '/v1/orders';
      if (!sessionPath && !eventId && !reservationId && !order && !ticket && !reserve && !startOrder) return missingResource(correlationId);
      if (requestHeaders.get('Sec-Fetch-Site') === 'cross-site') throw new TicketingError(403, 'FORBIDDEN', 'Acțiunea nu este permisă.');
      const suppliedCookies = event.cookies?.join('; ') ?? requestHeaders.get('Cookie') ?? '';
      let credential = cookieProof(suppliedCookies, sessionCookie);
      let session = credential ? await guestSessions.read(hash(credential), clock()) : undefined;
      if (sessionPath) {
        if (!session || !credential) {
          credential = randomProof();
          session = { sessionId: randomUUID(), expiresAt: clock() + sessionSeconds * 1000 };
          await guestSessions.create(hash(credential), session);
          headers.append('Set-Cookie', cookie(sessionCookie, credential, sessionSeconds));
        }
        return json({ csrfToken: csrf(credential) });
      }
      if (!session || !credential) throw new TicketingError(401, 'SESSION_REQUIRED', 'Reîncarcă pagina pentru a continua.');
      const actor = { sessionId: session.sessionId };
      if (get) {
        if (eventId) return json(await admission.getQueue(actor.sessionId, eventId));
        if (reservationId) return json(await reservations.getReservation(actor.sessionId, reservationId));
        if (order) return json(order[2] ? await orders.getOrderTickets(actor, order[1]) : await orders.getOrder(actor, order[1]));
        if (ticket) {
          const { qrCredential, ...details } = await orders.getTicket(actor, ticket[1]);
          if (ticket[2]) {
            if (!qrCredential) throw new TicketingError(409, 'TICKET_NOT_READY', 'Biletul nu este pregătit pentru intrare.');
            headers.set('Content-Type', 'application/pdf');
            headers.set('Content-Disposition', `attachment; filename="eps-${details.ticketId}.pdf"`);
            return new Response(new Uint8Array(await ticketPDF(details, qrCredential)), { headers });
          }
          return json({ ...details, ...(qrCredential ? { qrImage: await ticketQR(qrCredential) } : {}) });
        }
        return missingResource(correlationId);
      }

      if (requestHeaders.get('Origin') !== origin || !sameProof(requestHeaders.get('X-CSRF-Token'), csrf(credential))) {
        throw new TicketingError(403, 'FORBIDDEN', 'Acțiunea nu este permisă.');
      }
      const key = requestHeaders.get('Idempotency-Key') ?? '';
      if (!/^[A-Za-z0-9_.:-]{8,128}$/u.test(key)) throw invalid('Cheia de idempotență lipsește sau este invalidă.');
      const payload = await parseBody(request);
      if (eventId) {
        if (!routes.joinQueue.body.safeParse(payload).success) throw invalid('Datele cererii sunt invalide.');
        return json(await admission.joinQueue(actor.sessionId, eventId));
      }
      if (reserve) {
        const input = routes.reserve.body.safeParse(payload);
        if (!input.success) throw invalid('Datele cererii sunt invalide.');
        return json(await reservations.reserve(actor.sessionId, input.data, key), 201);
      }
      if (startOrder) {
        const input = routes.startOrder.body.safeParse(payload);
        if (!input.success) throw invalid('Datele cererii sunt invalide.');
        const { buyer, reservationId, reservationVersion } = input.data;
        if (reservationVersion === undefined) throw invalid('Versiunea rezervării este necesară.');
        return json(await orders.startOrder(actor, { buyer, reservationId, reservationVersion }, key), 201);
      }
      const input = routes.replace.body.safeParse(payload);
      if (!reservationId || !input.success) throw invalid('Datele cererii sunt invalide.');
      return json(await reservations.replaceReservation(actor.sessionId, reservationId, input.data, key));
    } catch (error) {
      if (error instanceof TicketingError) return failure(error);
      console.error('Prototype checkout request failed', { correlationId, type: error instanceof Error ? error.name : 'unknown' });
      return failure(new TicketingError(503, 'UNAVAILABLE', 'Serviciul este momentan indisponibil.', true));
    }
  }

  return async (event: Invocation) => {
    if ('operation' in event) {
      if (event.operation !== 'tick') throw new Error('Unknown prototype operation');
      return expiry.expireDue();
    }
    const response = await http(event);
    const cookies = response.headers.getSetCookie();
    response.headers.delete('Set-Cookie');
    const binary = response.headers.get('Content-Type') === 'application/pdf';
    return {
      statusCode: response.status, headers: Object.fromEntries(response.headers), cookies,
      isBase64Encoded: binary,
      body: event.requestContext.http.method === 'HEAD' ? ''
        : binary ? Buffer.from(await response.arrayBuffer()).toString('base64') : await response.text(),
    };
  };
}

let deployed: ReturnType<typeof prototypeHandler> | undefined;
export function handler(event: Invocation) {
  if (!deployed) {
    const { EPS_PROFILE, PROTOTYPE_ORIGIN, CATALOG_TABLE, COMMERCE_TABLE, ACCOUNTS_TABLE, WAITING_INDEX, HOLD_DUE_INDEX } = process.env;
    if (EPS_PROFILE !== 'aws-prototype' || !PROTOTYPE_ORIGIN || CATALOG_TABLE !== 'eps-prototype-catalog' ||
      COMMERCE_TABLE !== 'eps-prototype-commerce' || ACCOUNTS_TABLE !== 'eps-prototype-accounts' ||
      WAITING_INDEX !== 'waiting' || HOLD_DUE_INDEX !== 'hold-due') throw new Error('The isolated prototype AWS tables are required');
    const tables = { catalogTableName: CATALOG_TABLE, commerceTableName: COMMERCE_TABLE };
    const clock = Date.now;
    const id = randomUUID;
    const prototypeTenantId = purchaseDemoTenantId;
    deployed = prototypeHandler({
      origin: PROTOTYPE_ORIGIN,
      guestSessions: createDynamoGuestSessions({ tableName: ACCOUNTS_TABLE }),
      catalog: createProductionCatalog(createDynamoCatalogReader({ tableName: CATALOG_TABLE }), clock,
        createDynamoInventoryReader({ tableName: COMMERCE_TABLE }), { salesEnabled: true }),
      admission: createPersistentAdmission(createDynamoAdmissionStore({ ...tables, waitingIndexName: WAITING_INDEX }),
        { clock, id, allowRepeatOrders: true }),
      reservations: createPersistentReservations(createDynamoReservationStore(tables), { clock, id, holdMs: 600_000 }),
      orders: createPersistentOrders(createDynamoOrderStore({ ...tables, prototypeTenantId, retentionSeconds: sessionSeconds }),
        { clock, id, prototypeTenantId }),
      expiry: createHoldExpiry(createDynamoHoldExpiryStore({ tableName: COMMERCE_TABLE, indexName: HOLD_DUE_INDEX }), { clock }),
    });
  }
  return deployed(event);
}
