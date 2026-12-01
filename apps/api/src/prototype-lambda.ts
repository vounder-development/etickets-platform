import { randomUUID } from 'node:crypto';
import { routes } from '@eps/contracts/http';
import { createPersistentAdmission } from '@eps/core/admission/application/persistent-admission';
import { createQueueControl, queueConfiguredSale } from '@eps/core/admission/application/queue-control';
import { createPersistentOrders } from '@eps/core/commerce/application/persistent-orders';
import { createPurchaseAccess } from '@eps/core/commerce/application/persistent-access';
import type { createSandboxPayments } from '@eps/core/commerce/application/sandbox-payments';
import { createHoldExpiry, createPersistentReservations } from '@eps/core/commerce/application/persistent-reservations';
import { TicketingError, conflict, invalid, notFound, type Actor } from '@eps/core/commerce/domain/ticketing';
import { createGateScanner } from '@eps/core/fulfillment/application/gate';
import { createPersistentTicketActions } from '@eps/core/fulfillment/application/persistent-tickets';
import { createSquads } from '@eps/core/squads/application/squad';
import { createDynamoAccountStore, type AccountStore } from '@eps/dynamo/accounts';
import { createDynamoAdmissionHealth, createDynamoAdmissionStore } from '@eps/dynamo/admission';
import { createDynamoCatalogReader } from '@eps/dynamo/catalog-reader';
import { createDynamoCatalog, createOrganizerMembershipReader } from '@eps/dynamo/catalog';
import { createDynamoGateStore } from '@eps/dynamo/gate';
import { createDynamoGuestSessions, type GuestSessions } from '@eps/dynamo/guest-sessions';
import { createDynamoHoldExpiryStore } from '@eps/dynamo/hold-expiry';
import { createDynamoInventoryReader } from '@eps/dynamo/inventory';
import { createDynamoOrderStore, listPrototypeBuyerOrderIds } from '@eps/dynamo/orders';
import { createDynamoReservationStore } from '@eps/dynamo/reservations';
import { createDynamoPurchaseAccess } from '@eps/dynamo/purchase-access';
import { createDynamoSquadStore } from '@eps/dynamo/squads';
import { createDynamoTicketMutationStore } from '@eps/dynamo/tickets';
import { createProductionCatalog } from '../../../packages/bootstrap/src/aws-catalog.ts';
import { purchaseDemoTenantId } from '../../../packages/bootstrap/src/purchase-demo-catalog.ts';
import { privateSquadEvents } from '../../../packages/bootstrap/src/squad-demo-event.ts';
import { commerceWake } from './commerce-notifications.ts';
import { ticketPDF, ticketQR } from './documents.ts';
import { gateEvents } from './gate-events.ts';
import type { netopiaCallback, SandboxCallbackEvent } from './netopia-callback.ts';
import { createAwsSandboxCheckout } from './netopia-sandbox-checkout.ts';
import { apiHeaders, missingResource, respondWithCatalog, type PublicCatalog } from './public-catalog.ts';
import { createSquadHandler, matchSquad } from './squads.ts';
import { cookie, cookieProof, hash, randomProof, sameProof } from './session-proof.ts';
import { createLambdaQueueProjection } from './queue-projection.ts';
import { createOrganizerHandler, matchOrganizer } from './organizer.ts';
export { paymentWorker } from './payment-worker.ts';
export { queueProjection } from './queue-projection.ts';

type FunctionEvent = Readonly<{
  rawPath: string;
  rawQueryString?: string;
  requestContext: { http: { method: string } };
  cookies?: string[];
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}>;
type Invocation = FunctionEvent | SandboxCallbackEvent | Readonly<{ operation: 'tick'; scheduledAt?: string }>
  | Readonly<{ operation: 'admission-window'; startedAt: string; offsetSeconds: number }>;
const sessionCookie = '__Host-eps_prototype';
const accountCookie = '__Host-eps_session';
const sessionSeconds = 7 * 86_400;
const queuePath = /^\/v1\/events\/([A-Za-z0-9_-]{1,128})\/queue$/u;
const reservationPath = /^\/v1\/reservations\/([A-Za-z0-9_-]{1,128})$/u;
const orderPath = /^\/v1\/orders\/([A-Za-z0-9_-]{1,128})(\/tickets)?$/u;
const retryPath = /^\/v1\/orders\/([A-Za-z0-9_-]{1,128})\/payment-attempts$/u;
const ticketPath = /^\/v1\/tickets\/([A-Za-z0-9_-]{1,128})(\/document)?$/u;
const ticketActionPath = /^\/v1\/tickets\/([A-Za-z0-9_-]{1,128})\/(attendee|check-in)$/u;
const gateScanPath = /^\/v1\/admin\/events\/([A-Za-z0-9_-]{1,128})\/scans$/u;
const gateWaitPath = /^\/v1\/admin\/events\/([A-Za-z0-9_-]{1,128})\/gate-wait$/u;
const queueControlPath = /^\/v1\/admin\/events\/([A-Za-z0-9_-]{1,128})\/admission$/u;
const invitePath = /^\/v1\/tickets\/([A-Za-z0-9_-]{1,128})\/invitations(?:\/([A-Za-z0-9_-]{1,128}))?$/u;
const resendPath = /^\/v1\/orders\/([A-Za-z0-9_-]{1,128})\/notifications\/resend$/u;
type AccessRoute = 'requestOrderLink' | 'claimOrder' | 'requestTicketLink' | 'claimTicket' | 'claimInvite' | 'prepareAccess';
const accessRoutes = new Map<string, AccessRoute>([
  ['/v1/session/order-links', 'requestOrderLink'], ['/v1/session/order-claims', 'claimOrder'],
  ['/v1/session/ticket-links', 'requestTicketLink'], ['/v1/session/ticket-access-claims', 'claimTicket'],
  ['/v1/session/ticket-invitation-claims', 'claimInvite'], ['/v1/session/access-intents', 'prepareAccess'],
] as const);
const csrf = (credential: string) => hash(`eps/prototype/csrf/v1:${credential}`);

async function readPurchase<Sandbox, Legacy>(readSandbox: () => Promise<Sandbox> | undefined, readLegacy: () => Promise<Legacy>) {
  try {
    const current = readSandbox();
    if (current) return await current;
  } catch (error) {
    if (!(error instanceof TicketingError) || error.code !== 'NOT_FOUND') throw error;
  }
  return readLegacy();
}

function accessInput<T>(schema: { safeParse(payload: unknown): { success: true; data: T } | { success: false } }, payload: unknown) {
  const input = schema.safeParse(payload);
  if (!input.success) throw invalid('Datele cererii sunt invalide.');
  return input.data;
}

async function parseBody(request: Request, maximum = 4096) {
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new TicketingError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Cererea trebuie să conțină JSON.');
  }
  const body = await request.text();
  if (Buffer.byteLength(body) > maximum) throw new TicketingError(413, 'INVALID_INPUT', 'Cererea este prea mare.');
  try { return JSON.parse(body) as unknown; }
  catch { throw invalid('Cererea trebuie să conțină JSON valid.'); }
}

export function prototypeHandler({ origin, guestSessions, catalog, admission, reservations, orders, sandbox, callback, account, ticketActions, gateScan, listGateEventIds, squadHandler, reportGateWait, queueControl, organizer, admissionTick, adaptiveAdmission, access, expiry, clock = Date.now }: {
  origin: string;
  guestSessions: GuestSessions;
  catalog: PublicCatalog;
  admission: Pick<ReturnType<typeof createPersistentAdmission>, 'joinQueue' | 'getQueue'>;
  reservations: ReturnType<typeof createPersistentReservations>;
  orders: Pick<ReturnType<typeof createPersistentOrders>, 'startOrder' | 'getOrder' | 'getOrderTickets' | 'getTicket'>;
  ticketActions?: ReturnType<typeof createPersistentTicketActions>;
  gateScan?: ReturnType<typeof createGateScanner>;
  listGateEventIds?: (operatorId: string) => Promise<string[]>;
  squadHandler?: ReturnType<typeof createSquadHandler>;
  reportGateWait?: (operatorId: string, eventId: string, input: { gate: string; minutes: number }) => Promise<unknown>;
  queueControl?: ReturnType<typeof createQueueControl>;
  organizer?: ReturnType<typeof createOrganizerHandler>;
  admissionTick?: { run: ReturnType<typeof createPersistentAdmission>['tick']; eventIds: readonly string[] };
  adaptiveAdmission?: { run: ReturnType<typeof createPersistentAdmission>['tickBatch']; eventIds: readonly string[];
    health: ReturnType<typeof createDynamoAdmissionHealth>; operatorRatePerSecond: number; merchantRatePerSecond: number };
  access?: ReturnType<typeof createPurchaseAccess>;
  sandbox?: Pick<ReturnType<typeof createSandboxPayments>, 'startOrder' | 'retryPayment' | 'getOrder' | 'getOrderTickets' | 'getTicket'>;
  callback?: ReturnType<typeof netopiaCallback>;
  account?: Pick<AccountStore, 'readSession'> & { listOrderIds(email: string): Promise<string[]> };
  expiry: Pick<ReturnType<typeof createHoldExpiry>, 'expireDue'>;
  clock?: () => number;
}) {
  const site = new URL(origin);
  if (site.origin !== origin || site.protocol !== 'https:') throw new Error('Prototype checkout requires an HTTPS origin');
  const sandboxMode = { checkoutMode: 'NETOPIA_SANDBOX' as const };
  const reservationMode = sandbox ? sandboxMode : {};

  function getPurchase(actor: Actor, orderId: string, tickets: boolean) {
    if (tickets) return readPurchase(() => sandbox?.getOrderTickets(actor, orderId), () => orders.getOrderTickets(actor, orderId));
    return readPurchase(() => sandbox?.getOrder(actor, orderId).then(value => ({ ...value, ...sandboxMode })),
      () => orders.getOrder(actor, orderId));
  }

  async function http(event: FunctionEvent): Promise<Response> {
    const correlationId = randomUUID();
    const latencyStarted = performance.now();
    const method = event.requestContext.http.method;
    const path = event.rawPath;
    const isCheckout = (method === 'POST' && (path === '/v1/orders' || path === '/v1/reservations' || retryPath.test(path)))
      || (method === 'PATCH' && reservationPath.test(path));
    let checkoutFailed = false;
    const headers = apiHeaders(correlationId);
    const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
    const failure = (error: TicketingError) => json({ code: error.code, message: error.message, retryable: error.retryable, correlationId }, error.status);
    try {
      if (!path.startsWith('/v1/') || !['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].includes(method)) return missingResource(correlationId);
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
      const retryOrder = sandbox && post ? retryPath.exec(path)?.[1] : undefined;
      const ticket = get ? ticketPath.exec(path) : null;
      const action = ticketActions && (post || method === 'PATCH') ? ticketActionPath.exec(path) : null;
      const gateEvent = gateScan && post ? gateScanPath.exec(path)?.[1] : undefined;
      const gateWait = reportGateWait && method === 'PATCH' ? gateWaitPath.exec(path)?.[1] : undefined;
      const squadRoute = squadHandler && matchSquad(method, path);
      const gateList = listGateEventIds && get && path === '/v1/admin/gate/events';
      const organizerRoute = organizer && matchOrganizer(method, path);
      const queueControlList = queueControl && get && path === '/v1/admin/admission/events';
      const queueControlEvent = queueControl && method === 'PATCH' ? queueControlPath.exec(path)?.[1] : undefined;
      const invitation = access && (post || method === 'DELETE') ? invitePath.exec(path) : null;
      const resend = access && post ? resendPath.exec(path) : null;
      const accessRoute = access && post ? accessRoutes.get(path) : undefined;
      const accountList = account && get && (path === '/v1/me/orders' || path === '/v1/me/tickets');
      const reserve = post && path === '/v1/reservations';
      const startOrder = post && path === '/v1/orders';
      if (!sessionPath && !eventId && !reservationId && !order && !ticket && !action && !invitation && !resend && !accessRoute &&
        !reserve && !startOrder && !retryOrder && !accountList && !gateEvent && !gateList && !squadRoute && !gateWait && !queueControlList && !queueControlEvent && !organizerRoute) {
        return missingResource(correlationId);
      }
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
      const operatorRoute = gateList || gateEvent || gateWait || queueControlList || queueControlEvent || organizerRoute;
      const accountProof = account && (accountList || order || retryOrder || ticket || action || invitation || resend || accessRoute || operatorRoute || squadRoute)
        ? cookieProof(suppliedCookies, accountCookie) : undefined;
      const accountSession = accountProof ? await account?.readSession(hash(accountProof), clock()) : undefined;
      const accountActor = accountSession && {
        sessionId: accountSession.sessionId, customerId: accountSession.customerId, verifiedEmail: accountSession.email,
      };
      if (operatorRoute && !accountActor) {
        throw new TicketingError(401, 'SESSION_REQUIRED', 'Conectează-te cu un cont de operator.');
      }
      if (gateList && listGateEventIds) return json(await gateEvents(catalog, await listGateEventIds(accountActor!.customerId)));
      if (queueControlList && accountActor) return json(await queueControl.list(accountActor.customerId));
      if (organizer && organizerRoute?.operation === 'list' && accountActor) return json(await organizer(organizerRoute, accountActor.customerId, url));
      if (squadRoute && !accountActor) throw new TicketingError(401, 'SESSION_REQUIRED', 'Conectează-te pentru a folosi Squad.');
      if (squadRoute && get && accountActor && squadHandler) return json(await squadHandler(squadRoute, accountActor));
      if (account && accountList) {
        if (!accountActor) throw new TicketingError(401, 'SESSION_REQUIRED', 'Conectează-te pentru a continua.');
        const orderIds = new Set([...(await account.listOrderIds(accountActor.verifiedEmail)),
          ...(access ? await access.accountOrders(accountActor) : [])]);
        const purchases = await Promise.all([...orderIds].map(async orderId => {
          try {
            const buyer = await (access?.scopeOrder(accountActor, orderId) ?? accountActor);
            return await getPurchase(buyer, orderId, path === '/v1/me/tickets');
          }
          catch (error) {
            if (!(error instanceof TicketingError) || error.code !== 'NOT_FOUND') throw error;
            return [];
          }
        }));
        if (path !== '/v1/me/tickets' || !access) return json(purchases.flat());
        const invited = await Promise.all((await access.accountTickets(accountActor)).map(async id => {
          try {
            const actor = await access.scopeTicket(accountActor, id);
            if (!actor.ticketGrant) return [];
            const { qrCredential: _qr, orderId: _orderId, ...summary } = await readPurchase(
              () => sandbox?.getTicket(actor, id), () => orders.getTicket(actor, id));
            return [summary];
          } catch (error) {
            if (!(error instanceof TicketingError) || error.code !== 'NOT_FOUND') throw error;
            return [];
          }
        }));
        const own = purchases.flat();
        const ticketIds = new Set(own.flatMap(item => 'ticketId' in item ? [item.ticketId] : []));
        return json([...own, ...invited.flat().filter(item => !ticketIds.has(item.ticketId))]);
      }
      const actor = session ? { ...accountActor, sessionId: session.sessionId } : accountActor;
      if (!actor) throw new TicketingError(401, 'SESSION_REQUIRED', 'Reîncarcă pagina pentru a continua.');
      if (get) {
        if (eventId && session) return json(await admission.getQueue(session.sessionId, eventId));
        if (reservationId && session) return json({ ...await reservations.getReservation(session.sessionId, reservationId), ...reservationMode });
        if (order) {
          const visitor = await (access?.scopeOrder(actor, order[1]) ?? actor);
          const result = await getPurchase(visitor, order[1], Boolean(order[2]));
          return json(access && Array.isArray(result) ? result.map(ticket => ({ ...ticket, invitationsAvailable: true })) : result);
        }
        if (ticket) {
          const ticketId = ticket[1];
          const visitor = await (access?.scopeTicket(actor, ticketId) ?? actor);
          const { qrCredential, ...details } = await readPurchase(() => sandbox?.getTicket(visitor, ticketId), () => orders.getTicket(visitor, ticketId));
          if (ticket[2]) {
            if (!qrCredential) throw new TicketingError(409, 'TICKET_NOT_READY', 'Biletul nu este pregătit pentru intrare.');
            headers.set('Content-Type', 'application/pdf');
            headers.set('Content-Disposition', `attachment; filename="eps-${details.ticketId}.pdf"`);
            return new Response(new Uint8Array(await ticketPDF(details, qrCredential)), { headers });
          }
          if (!qrCredential || url.searchParams.get('view') === 'status') return json(details);
          return json({ ...details, qrImage: await ticketQR(qrCredential) });
        }
        return missingResource(correlationId);
      }

      if (!session || !credential || requestHeaders.get('Origin') !== origin || !sameProof(requestHeaders.get('X-CSRF-Token'), csrf(credential))) {
        throw new TicketingError(403, 'FORBIDDEN', 'Acțiunea nu este permisă.');
      }
      const key = requestHeaders.get('Idempotency-Key') ?? '';
      if (!/^[A-Za-z0-9_.:-]{8,128}$/u.test(key)) throw invalid('Cheia de idempotență lipsește sau este invalidă.');
      if (method === 'DELETE') {
        if (access && invitation?.[2]) return json(await access.revoke(actor, invitation[1], invitation[2]));
        return missingResource(correlationId);
      }
      const payload = await parseBody(request, organizerRoute?.operation === 'draft' ? 60_000 : 4096);
      if (organizer && organizerRoute && accountActor) return json(await organizer(organizerRoute, accountActor.customerId, url, payload, key));
      if (queueControlEvent && queueControl && accountActor) {
        const input = accessInput(routes.updateQueueControl.body, payload);
        return json(await queueControl.update(accountActor.customerId, queueControlEvent, input, key));
      }
      if (squadRoute && accountActor && squadHandler) {
        const status = squadRoute.operation === 'createSquad' || squadRoute.operation === 'squadTicket' ? 201 : 200;
        return json(await squadHandler(squadRoute, { ...accountActor, sessionId: actor.sessionId }, payload, key), status);
      }
      if (gateWait && reportGateWait && accountActor) {
        return json(await reportGateWait(accountActor.customerId, gateWait, accessInput(routes.reportGateWait.body, payload)));
      }
      if (gateEvent && gateScan) {
        return json(await gateScan(accountActor!.customerId, gateEvent, accessInput(routes.scan.body, payload), key));
      }
      if (access && accessRoute) {
        if (accessRoute === 'requestOrderLink') return json(await access.requestOrder(accessInput(routes.requestOrderLink.body, payload)), 202);
        if (accessRoute === 'requestTicketLink') return json(await access.requestTicket(accessInput(routes.requestTicketLink.body, payload)), 202);
        if (accessRoute === 'prepareAccess') {
          const input = accessInput(routes.prepareAccess.body, payload);
          return json(await access.prepare(actor, input.purpose, input.token));
        }
        const newCredential = randomProof();
        const rotation = { previousHash: hash(credential), nextHash: hash(newCredential), sessionId: session.sessionId,
          expiresAt: clock() + sessionSeconds * 1000 };
        const claim = accessRoute === 'claimOrder' ? await access.claimOrder(actor, accessInput(routes.claimOrder.body, payload), rotation)
          : await access.claimTicket(actor, accessRoute === 'claimInvite' ? 'TICKET_INVITATION' : 'TICKET_ACCESS',
            accessInput(routes[accessRoute].body, payload), rotation);
        headers.append('Set-Cookie', cookie(sessionCookie, newCredential, sessionSeconds));
        return json(claim);
      }
      if (access && invitation && !invitation[2]) {
        return json(await access.invite(actor, invitation[1], accessInput(routes.invite.body, payload), key), 201);
      }
      if (access && resend) {
        accessInput(routes.resend.body, payload);
        return json(await access.resendOrder(actor, resend[1]), 202);
      }
      if (action && ticketActions) {
        const [, ticketId, operation] = action;
        const visitor = await (access?.scopeTicket(actor, ticketId) ?? actor);
        if (method === 'PATCH' && operation === 'attendee') {
          const input = routes.assign.body.safeParse(payload);
          if (!input.success) throw invalid('Datele participantului sunt invalide.');
          return json(await ticketActions.assignAttendee(visitor, ticketId, input.data, key));
        }
        if (post && operation === 'check-in') {
          const input = routes.checkIn.body.safeParse(payload);
          if (!input.success) throw invalid('Datele de check-in sunt invalide.');
          return json(await ticketActions.checkIn(visitor, ticketId, input.data, key));
        }
        return missingResource(correlationId);
      }
      if (eventId) {
        if (!routes.joinQueue.body.safeParse(payload).success) throw invalid('Datele cererii sunt invalide.');
        return json(await admission.joinQueue(actor.sessionId, eventId));
      }
      if (reserve) {
        const input = routes.reserve.body.safeParse(payload);
        if (!input.success) throw invalid('Datele cererii sunt invalide.');
        return json({ ...await reservations.reserve(actor.sessionId, input.data, key), ...reservationMode }, 201);
      }
      if (retryOrder && sandbox) {
        const { previousAttemptId } = accessInput(routes.retryPayment.body, payload);
        const buyer = await (access?.scopeOrder(actor, retryOrder) ?? actor);
        return json({ ...await sandbox.retryPayment(buyer, retryOrder, previousAttemptId, key), ...sandboxMode });
      }
      if (startOrder) {
        const input = routes.startOrder.body.safeParse(payload);
        if (!input.success) throw invalid('Datele cererii sunt invalide.');
        const { buyer, reservationId, reservationVersion } = input.data;
        if (reservationVersion === undefined) throw invalid('Versiunea rezervării este necesară.');
        const orderInput = { buyer, reservationId, reservationVersion };
        return json(sandbox ? { ...await sandbox.startOrder(actor, orderInput, key), ...sandboxMode }
          : await orders.startOrder(actor, orderInput, key), 201);
      }
      const input = routes.replace.body.safeParse(payload);
      if (!reservationId || !input.success) throw invalid('Datele cererii sunt invalide.');
      return json({ ...await reservations.replaceReservation(actor.sessionId, reservationId, input.data, key), ...reservationMode });
    } catch (error) {
      checkoutFailed = !(error instanceof TicketingError) || error.status >= 500 || error.status === 429;
      if (error instanceof TicketingError) return failure(error);
      console.error('Prototype checkout request failed', { correlationId, type: error instanceof Error ? error.name : 'unknown' });
      return failure(new TicketingError(503, 'UNAVAILABLE', 'Serviciul este momentan indisponibil.', true));
    } finally {
      if (isCheckout && adaptiveAdmission?.eventIds.length) {
        await adaptiveAdmission.health.record({ correlationId, at: clock(), latencyMs: performance.now() - latencyStarted,
          failed: checkoutFailed }).catch(() => console.warn('commerce.checkout_health_write_failed', { correlationId }));
      }
    }
  }

  return async (event: Invocation) => {
    if ('operation' in event) {
      if (event.operation === 'admission-window') {
        if (!adaptiveAdmission) return { admitted: 0 };
        const scheduled = Date.parse(event.startedAt) + event.offsetSeconds * 1000;
        if (!Number.isSafeInteger(event.offsetSeconds) || event.offsetSeconds < 0 || event.offsetSeconds > 55
          || !Number.isSafeInteger(scheduled) || scheduled > clock() || clock() - scheduled >= 10_000) return { admitted: 0 };
        const health = await adaptiveAdmission.health.read(clock()).catch(() => undefined);
        const now = clock();
        const outcomes = await Promise.allSettled(adaptiveAdmission.eventIds.map(eventId => adaptiveAdmission.run(eventId, now, {
          operatorRatePerSecond: adaptiveAdmission.operatorRatePerSecond,
          merchantRatePerSecond: adaptiveAdmission.merchantRatePerSecond / Math.max(1, adaptiveAdmission.eventIds.length), health,
        })));
        const failures = outcomes.flatMap(result => result.status === 'rejected' &&
          (!(result.reason instanceof TicketingError) || result.reason.code !== 'NOT_FOUND') ? [result.reason] : []);
        const admitted = outcomes.reduce((total, result) => total + (result.status === 'fulfilled' ? result.value : 0), 0);
        console.info('commerce.admission_window', { admitted, healthAvailable: Boolean(health), failures: failures.length });
        if (failures.length) throw new AggregateError(failures, 'One or more admission batches failed');
        return { admitted };
      }
      if (event.operation !== 'tick') throw new Error('Unknown prototype operation');
      const scheduledAt = event.scheduledAt === undefined ? clock() : Date.parse(event.scheduledAt);
      const [expired, ...queues] = await Promise.allSettled([
        expiry.expireDue(),
        ...(admissionTick?.eventIds ?? []).map(async eventId => {
          try { return await admissionTick!.run(eventId, scheduledAt); }
          catch (error) {
            if (error instanceof TicketingError && error.code === 'NOT_FOUND') return 0;
            throw error;
          }
        }),
      ] as const);
      const admitted = queues.reduce((total, result) => total + (result.status === 'fulfilled' ? result.value : 0), 0);
      console.info('commerce.prototype_tick', { admitted, ...(expired.status === 'fulfilled' ? expired.value : {}) });
      const failures = [expired, ...queues].flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, 'One or more prototype scheduled operations failed');
      return { ...(expired.status === 'fulfilled' ? expired.value : {}), admitted };
    }
    if ('routeKey' in event && (event.routeKey === 'POST /ipn' || event.routeKey === 'GET /return/{orderId}')) {
      return callback ? callback(event) : { statusCode: 404, body: '' };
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
    const { EPS_PROFILE, PROTOTYPE_ORIGIN, CATALOG_TABLE, COMMERCE_TABLE, ACCOUNTS_TABLE, WAITING_INDEX, HOLD_DUE_INDEX,
      CUSTOMER_ACCOUNTS_TABLE, QUEUE_EVENT_IDS, PROTOTYPE_PAYMENT_MODE, PAYMENT_WORKERS_ENABLED, BATCH_ADMISSION_ENABLED,
      ADMISSION_OPERATOR_RATE, ADMISSION_MERCHANT_RATE, QUEUE_PROJECTION_ARN,
      NETOPIA_SANDBOX_SECRET_ARN, NETOPIA_SANDBOX_IPN_KEY_PARAMETER, NETOPIA_SANDBOX_CALLBACK_ORIGIN,
      PAYMENT_WORK_QUEUE, TICKET_WORK_QUEUE } = process.env;
    if (EPS_PROFILE !== 'aws-prototype' || !PROTOTYPE_ORIGIN || CATALOG_TABLE !== 'eps-prototype-catalog' ||
      COMMERCE_TABLE !== 'eps-prototype-commerce' || ACCOUNTS_TABLE !== 'eps-prototype-accounts' ||
      CUSTOMER_ACCOUNTS_TABLE !== 'eps-prod-accounts' || WAITING_INDEX !== 'waiting' || HOLD_DUE_INDEX !== 'hold-due') {
      throw new Error('The isolated prototype AWS tables and customer account table are required');
    }
    const tables = { catalogTableName: CATALOG_TABLE, commerceTableName: COMMERCE_TABLE };
    const clock = Date.now;
    const id = randomUUID;
    const prototypeTenantId = purchaseDemoTenantId;
    const checkout = PROTOTYPE_PAYMENT_MODE === 'NETOPIA_SANDBOX' ? createAwsSandboxCheckout({
      browserOrigin: PROTOTYPE_ORIGIN, callbackOrigin: NETOPIA_SANDBOX_CALLBACK_ORIGIN,
      secretArn: NETOPIA_SANDBOX_SECRET_ARN, signingKeyParameter: NETOPIA_SANDBOX_IPN_KEY_PARAMETER,
      commerceTableName: COMMERCE_TABLE, retentionSeconds: sessionSeconds, notifyOnCapture: true,
      workIndex: PAYMENT_WORKERS_ENABLED === 'true' ? HOLD_DUE_INDEX : undefined,
      wakeWork: commerceWake(PAYMENT_WORK_QUEUE, TICKET_WORK_QUEUE),
    }) : undefined;
    const payments = checkout && { sandbox: checkout.sandbox, callback: checkout.callback };
    const accountStore = createDynamoAccountStore({ tableName: CUSTOMER_ACCOUNTS_TABLE });
    const expiry = createHoldExpiry(createDynamoHoldExpiryStore({ tableName: COMMERCE_TABLE, indexName: HOLD_DUE_INDEX }), { clock });
    const queuedEventIds = new Set((QUEUE_EVENT_IDS ?? '').split(',').filter(Boolean));
    const adaptiveEvents = BATCH_ADMISSION_ENABLED === 'true' ? queuedEventIds : undefined;
    const dynamoAdmission = createDynamoAdmissionStore({ ...tables, waitingIndexName: WAITING_INDEX });
    const admissionStore = { ...dynamoAdmission, async readSale(eventId: string) {
      const sale = await dynamoAdmission.readSale(eventId);
      return sale && { ...sale, event: queueConfiguredSale(sale.event, queuedEventIds) };
    } };
    const admission = createPersistentAdmission(admissionStore, { clock, id, allowRepeatOrders: true,
      releaseExpiredHold: expiry.releaseExpired, adaptiveEvents,
      projection: QUEUE_PROJECTION_ARN ? createLambdaQueueProjection(QUEUE_PROJECTION_ARN) : undefined });
    const orders = createPersistentOrders(createDynamoOrderStore({ ...tables, prototypeTenantId, retentionSeconds: sessionSeconds }),
      { clock, id, prototypeTenantId });
    const store = createDynamoPurchaseAccess({ ...tables, accountsTableName: ACCOUNTS_TABLE });
    const gateStore = createDynamoGateStore(tables);
    const ownTicket = (actor: Actor, ticketId: string) => readPurchase(
      () => payments?.sandbox.ownedTicket(actor, ticketId), () => orders.ownedTicket(actor, ticketId));
    const access = createPurchaseAccess(store, { clock, ownTicket,
      ownOrder: (actor, orderId) => readPurchase(() => payments?.sandbox.getOrder(actor, orderId), () => orders.getOrder(actor, orderId)),
    });
    const catalog = createProductionCatalog(createDynamoCatalogReader({ tableName: CATALOG_TABLE }), clock,
      createDynamoInventoryReader({ tableName: COMMERCE_TABLE }), { salesEnabled: true, queuedEventIds });
    const squadStore = createDynamoSquadStore(tables);
    const squads = createSquads(squadStore, catalog.getEvent, clock, privateSquadEvents(clock()));
    const squadHandler = createSquadHandler(squads, async (actor, ticketId, eventId, member, version, key) => {
      const ticket = await ownTicket(await access.scopeTicket(actor, ticketId, true), ticketId);
      if (ticket.eventId !== eventId) throw notFound();
      const { email, firstName, lastName } = member;
      return access.invite(actor, ticketId, { email, version,
        ...(!ticket.policy.requiredFields?.length ? { attendee: { firstName, lastName } } : {}) }, key);
    });
    deployed = prototypeHandler({
      origin: PROTOTYPE_ORIGIN,
      ...payments,
      account: { readSession: accountStore.readSession, listOrderIds: email => listPrototypeBuyerOrderIds(COMMERCE_TABLE, email) },
      guestSessions: createDynamoGuestSessions({ tableName: ACCOUNTS_TABLE }),
      catalog,
      admission,
      admissionTick: { run: admission.tick, eventIds: adaptiveEvents ? [] : [...queuedEventIds] },
      adaptiveAdmission: adaptiveEvents && { eventIds: [...adaptiveEvents], run: admission.tickBatch,
        health: createDynamoAdmissionHealth({ tableName: COMMERCE_TABLE, indexName: HOLD_DUE_INDEX }),
        operatorRatePerSecond: Number(ADMISSION_OPERATOR_RATE), merchantRatePerSecond: Number(ADMISSION_MERCHANT_RATE) },
      queueControl: createQueueControl(admissionStore, clock),
      organizer: createOrganizerHandler(createDynamoCatalog({ tableName: CATALOG_TABLE, inventoryTableName: COMMERCE_TABLE }),
        createOrganizerMembershipReader(COMMERCE_TABLE)),
      reservations: createPersistentReservations(createDynamoReservationStore(tables), { clock, id, holdMs: 600_000 }),
      orders,
      access,
      squadHandler,
      async reportGateWait(operatorId, eventId, input) {
        const scope = await gateStore.scope(eventId, operatorId);
        if (!scope) throw new TicketingError(403, 'FORBIDDEN', 'Contul nu are acces la acest eveniment.');
        if ((await catalog.getEvent(eventId))?.eventId !== eventId) throw notFound();
        if (!await squadStore.reportGate(eventId, operatorId, scope, { ...input, reportedAt: clock() })) {
          throw conflict('GATE_WAIT_CHANGED', 'Estimarea s-a modificat. Încearcă din nou.', true);
        }
        return { accepted: true };
      },
      ticketActions: createPersistentTicketActions(createDynamoTicketMutationStore(tables), {
        clock, ownedTicket: ownTicket,
      }),
      gateScan: createGateScanner(gateStore, clock),
      listGateEventIds: gateStore.listEventIds,
      expiry,
    });
  }
  return deployed(event);
}
