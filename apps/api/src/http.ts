import { randomUUID } from 'node:crypto';
import { routeEntries } from '@eps/contracts/http';
import type { Input, Query, RouteId } from '@eps/contracts/http';
import { TicketingError, conflict, invalid, notFound } from '@eps/core/commerce/domain/ticketing';
import { mayOperate } from '@eps/core/organizers/domain/staff';
import type { LocalPlatform } from '../../../packages/bootstrap/src/local.ts';
import { privateSquadEvents } from '../../../packages/bootstrap/src/squad-demo-event.ts';
import type { LocalSession } from '../../../packages/bootstrap/src/local-sessions.ts';
import { ticketPDF, ticketQR } from './documents.ts';
import { eventFacets, type EventQuery } from '@eps/core/catalog/application/catalog';
import { apiHeaders, respondWithCatalog } from './public-catalog.ts';
import { buyerProfile } from './buyer-profile.ts';
import { gateEventSummary } from './gate-events.ts';
import { createSquads } from '@eps/core/squads/application/squad';
import { createLocalSquadStore } from '../../../packages/adapters/local/src/squads.ts';
import { createSquadHandler, matchSquad } from './squads.ts';
import { createOrganizerHandler, matchOrganizer } from './organizer.ts';
import { DynamoCatalogError, type CatalogMutation } from '@eps/dynamo/catalog';
import type { EventDetails } from '@eps/core/catalog/domain/event';

const paths = routeEntries.map(([id, route]) => ({
  id, route, match: new RegExp(`^/v1${route.path.replace(/\{(\w+)\}/g, '(?<$1>[a-zA-Z0-9_-]{1,128})')}$`)
}));
const forbidden = () => new TicketingError(403, 'FORBIDDEN', 'Acțiunea nu este permisă.');
const unauthorized = () => new TicketingError(401, 'SESSION_REQUIRED', 'Reîncarcă pagina pentru a continua.');
const accepted = { accepted: true };

export function createApi(platform: LocalPlatform, origin: string, demo?: {
  store: ReturnType<typeof createLocalSquadStore>;
  myWristband(customerId: string): { reference: string; balanceMinor: number } | undefined;
}) {
  const { catalog, sessions, ticketing } = platform;
  function record(event: EventDetails | undefined, metadata: CatalogMutation, operation: string) {
    if (!event) throw new DynamoCatalogError('EVENT_CONFLICT');
    platform.audit.push({ actorId: metadata.actorId, tenantId: event.tenantId, objectId: event.eventId,
      operation, reason: metadata.reason, at: new Date(platform.clock()).toISOString() });
    return event;
  }
  const organizer = createOrganizerHandler({
    async inspectEvent(id) { return catalog.inspectEvent(id); },
    async listTenant(tenantId, { cursor, limit = 25 } = {}) {
      const source = catalog.listTenant(tenantId).slice().sort((left, right) => left.eventId.localeCompare(right.eventId));
      const start = cursor ? source.findIndex(event => event.eventId === cursor) + 1 : 0;
      if (cursor && !start) return { items: [] };
      const items = source.slice(start, start + limit);
      return { items, ...(source.length > start + items.length ? { nextCursor: items.at(-1)?.eventId } : {}) };
    },
    async saveDraft(event, mutation, { expectedRevision } = {}) {
      if (!catalog.saveDraft(event, expectedRevision)) throw new DynamoCatalogError('EVENT_CONFLICT');
      return record(event, mutation, 'SAVE_DRAFT');
    },
    async publishDraft(tenantId, eventId, mutation, _expected, revision) {
      if (catalog.inspectEvent(eventId)?.event.tenantId !== tenantId) throw new DynamoCatalogError('NOT_FOUND');
      return record(catalog.publishDraft(tenantId, eventId, revision), mutation, 'PUBLISH');
    },
    async changeSaleState(tenantId, eventId, state, mutation, revision) {
      if (catalog.inspectEvent(eventId)?.event.tenantId !== tenantId) throw new DynamoCatalogError('NOT_FOUND');
      return record(catalog.changeSaleState(tenantId, eventId, state, revision), mutation, state === 'PAUSED' ? 'PAUSE' : 'RESUME');
    },
    async repriceManagedOffers({ event, revision }, prices, mutation) {
      if (ticketing.hasActiveHold(event.eventId)) throw new DynamoCatalogError('INVENTORY_HELD');
      return record(catalog.repriceOffers(event.tenantId, event.eventId, revision, prices), mutation, 'REPRICE');
    },
  }, async customerId => {
    const membership = sessions.membership(customerId);
    return mayOperate(membership, 'SALES') ? membership?.tenantId : undefined;
  });
  const publicCatalog = {
    listEvents: platform.listEvents,
    recommend: platform.recommend,
    getFacets: (type?: EventQuery['type']) => eventFacets(catalog.listPublished(), type),
    getEvent(id: string) {
      const event = catalog.findPublished(id);
      return event ? platform.publishable(event) : undefined;
    }
  };
  const squadStore = demo?.store ?? createLocalSquadStore();
  const squads = createSquads(squadStore, async id => publicCatalog.getEvent(id), platform.clock, privateSquadEvents(platform.clock()));
  const squadHandler = createSquadHandler(squads,
    async (actor, ticketId, eventId, member, version, key) => {
      const ticket = ticketing.getTicket(actor, ticketId);
      if (ticket.eventId !== eventId || !ticket.orderId) throw notFound();
      const { email, firstName, lastName } = member;
      return ticketing.invite(actor, ticketId, { email, version,
        ...(!ticket.requiredAttendeeFields?.length ? { attendee: { firstName, lastName } } : {}) }, key);
    });
  const checkoutRoutes = new Set<RouteId>(['reserve', 'replace', 'startOrder', 'retryPayment']);
  const recent = new Map<string, { start: number; count: number }>();
  const catalogMutations = new Map<string, { payload: string; result: unknown }>();
  const profiles = new Map<string, ReturnType<typeof buyerProfile>>();
  const accessIntents = new Map<string, { token: string; sessionId: string; purpose: string; expiresAt: number }>();

  function limit(key: string, max: number, window: number) {
    const now = platform.clock();
    const previous = recent.get(key);
    const counter = previous && previous.start + window > now ? previous : { start: now, count: 0 };
    if (counter.count >= max) throw new TicketingError(429, 'RATE_LIMITED', 'Reîncearcă mai târziu.', true);
    ++counter.count;
    recent.set(key, counter);
  }

  return async (request: Request): Promise<Response> => {
    const catalogResponse = await respondWithCatalog(request, publicCatalog);
    if (catalogResponse) return catalogResponse;
    const correlationId = randomUUID();
    const url = new URL(request.url);
    const headers = apiHeaders(correlationId);
    const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
    const redirect = (location: string) => {
      headers.set('Location', location);
      return new Response(null, { status: 303, headers });
    };

    const start = performance.now();
    let checkout = false;
    let failed = false;
    try {
      const found = paths.find(item => item.route.method === request.method && item.match.test(url.pathname));
      if (!found) throw notFound();
      const { route, id } = found;
      checkout = checkoutRoutes.has(id);
      const params = found.match.exec(url.pathname)?.groups ?? {};
      const query = route.query?.safeParse(Object.fromEntries(url.searchParams));
      if (query && !query.success) throw invalid('Parametrii cererii sunt invalizi.');
      const getQuery = <K extends RouteId>() => (query?.data as Query<K>);

      let current = sessions.read(request);
      if (!current && (id === 'session' || id === 'checkoutSession' || id === 'login')) {
        const created = sessions.newSession();
        current = created.session;
        headers.set('Set-Cookie', created.cookie);
      }
      const session = (): LocalSession => {
        if (!current) throw unauthorized();
        return current;
      };
      let idempotency = '';
      if (route.session || route.action) session();
      if (route.action) {
        if (!sessions.validCsrf(request, session(), origin)) throw forbidden();
        idempotency = request.headers.get('Idempotency-Key') ?? '';
        if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(idempotency)) throw invalid('Cheia de idempotență lipsește sau este invalidă.');
      }

      const body = route.body?.safeParse(await readJson(request));
      if (body && !body.success) throw invalid(body.error.issues[0]?.message ?? 'Datele cererii sunt invalide.');
      const input = <K extends RouteId>() => body?.data as Input<K>;
      const actor = () => session();
      const staff = () => sessions.membership(actor().customerId);
      const requireRole = (role: 'SALES' | 'GATE', tenantId?: string) => {
        const membership = staff();
        if (!membership || !mayOperate(membership, role, tenantId)) throw forbidden();
        return membership;
      };
      const audit = (tenantId: string, objectId: string, operation: string, reason: string) =>
        platform.audit.push({ actorId: session().customerId!, tenantId, objectId, operation, reason, at: new Date(platform.clock()).toISOString() });
      const once = <T>(tenantId: string, operation: () => T): T => {
        const key = `${tenantId}:${actor().customerId}:${id}:${idempotency}`;
        const payload = JSON.stringify({ params, body: body?.data });
        const previous = catalogMutations.get(key);
        if (previous) {
          if (previous.payload !== payload) throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
          return previous.result as T;
        }
        const result = operation();
        catalogMutations.set(key, { payload, result });
        return result;
      };
      const eventById = () => {
        const event = catalog.findPublished(params.eventId);
        if (!event) throw notFound();
        return event;
      };
      const rotate = () => headers.set('Set-Cookie', sessions.rotate(session()));
      const intentToken = (id: string, purpose: string) => {
        const intent = accessIntents.get(id);
        if (intent?.sessionId !== session().sessionId || intent.expiresAt <= platform.clock() || intent.purpose !== purpose) throw notFound();
        return intent.token;
      };
      const squadRoute = matchSquad(request.method, url.pathname);
      if (squadRoute) {
        const { customerId, verifiedEmail, sessionId } = actor();
        if (!customerId || !verifiedEmail) throw unauthorized();
        return json(await squadHandler(squadRoute, { customerId, verifiedEmail, sessionId }, body?.data, idempotency), route.status);
      }
      const organizerRoute = matchOrganizer(request.method, url.pathname);
      if (organizerRoute) {
        const { customerId } = actor();
        if (!customerId) throw unauthorized();
        return json(await organizer(organizerRoute, customerId, url, body?.data, idempotency), route.status);
      }
      let result: unknown;
      switch (id) {
        case 'session':
        case 'checkoutSession': result = { csrfToken: session().csrfToken }; break;
        case 'joinQueue': {
          limit(`join:${session().sessionId}`, 40, 60_000);
          result = ticketing.joinQueue(session().sessionId, eventById().eventId);
          break;
        }
        case 'queue': result = ticketing.getQueue(session().sessionId, eventById().eventId); break;
        case 'queueControlEvents': {
          const { customerId } = actor();
          if (!customerId) throw unauthorized();
          result = await platform.queueControl.list(customerId);
          break;
        }
        case 'updateQueueControl': {
          const { customerId } = actor();
          if (!customerId) throw unauthorized();
          result = await platform.queueControl.update(customerId, params.eventId, input<'updateQueueControl'>(), idempotency);
          break;
        }
        case 'reserve': result = ticketing.reserve(session().sessionId, input<'reserve'>(), idempotency); break;
        case 'reservation': result = ticketing.getReservation(session().sessionId, params.reservationId); break;
        case 'replace': result = ticketing.replaceReservation(session().sessionId, params.reservationId, input<'replace'>(), idempotency); break;
        case 'startOrder': result = ticketing.startOrder(actor(), input<'startOrder'>(), idempotency); break;
        case 'order': result = ticketing.getOrder(actor(), params.orderId); break;
        case 'retryPayment': result = ticketing.retryPayment(actor(), params.orderId, idempotency); break;
        case 'login': return redirect(`/__local/sign-in/?state=${sessions.startSignIn(session(), getQuery<'login'>().returnTo, origin)}`);
        case 'callback': {
          const { state, code } = getQuery<'callback'>();
          const verified = sessions.verifyChallenge(session(), state, code);
          if (!verified) throw forbidden();
          headers.set('Set-Cookie', verified.cookie);
          return redirect(verified.returnTo);
        }
        case 'logout': {
          headers.set('Set-Cookie', sessions.revoke(session()));
          result = accepted;
          break;
        }
        case 'me': {
          const { customerId, verifiedEmail } = session();
          result = { customerId, email: verifiedEmail, orderRecoveryAvailable: true, profile: customerId ? profiles.get(customerId) : undefined,
            demoWristband: customerId ? demo?.myWristband(customerId) : undefined };
          break;
        }
        case 'saveProfile': {
          const { customerId } = session();
          if (!customerId) throw unauthorized();
          const profile = buyerProfile(input<'saveProfile'>());
          profiles.set(customerId, profile);
          result = profile;
          break;
        }
        case 'myOrders': result = ticketing.listOrders(actor()); break;
        case 'myTickets': result = ticketing.listTickets(actor()); break;
        case 'requestOrderLink': {
          limit(`order-link:${session().sessionId}`, 5, 60_000);
          ticketing.requestOrderLink(input<'requestOrderLink'>());
          result = accepted;
          break;
        }
        case 'claimOrder': {
          const claim = input<'claimOrder'>();
          const token = claim.intent ? intentToken(claim.intent, 'ORDER_ACCESS') : claim.token;
          if (claim.mode === 'VIEW' && !token) throw notFound();
          result = ticketing.claimOrder(actor(), claim.mode === 'VIEW' ? { mode: 'VIEW', token: token! }
            : { mode: 'ATTACH', token, orderId: claim.orderId }, idempotency);
          rotate();
          break;
        }
        case 'prepareAccess': {
          const { token, purpose } = input<'prepareAccess'>();
          const now = platform.clock();
          for (const [key, existing] of accessIntents) if (existing.expiresAt <= now) accessIntents.delete(key);
          const intent = randomUUID();
          accessIntents.set(intent, { token, purpose, sessionId: session().sessionId, expiresAt: now + 600_000 });
          result = { intent };
          break;
        }
        case 'orderTickets': result = ticketing.getOrderTickets(actor(), params.orderId); break;
        case 'ticket': {
          const { qrCredential, ...ticket } = ticketing.getTicket(actor(), params.ticketId);
          result = qrCredential && getQuery<'ticket'>().view !== 'status' ? { ...ticket, qrImage: await ticketQR(qrCredential) } : ticket;
          break;
        }
        case 'assign': result = ticketing.assignAttendee(actor(), params.ticketId, input<'assign'>(), idempotency); break;
        case 'invite': result = ticketing.invite(actor(), params.ticketId, input<'invite'>(), idempotency); break;
        case 'revokeInvite': {
          ticketing.revokeInvitation(actor(), params.ticketId, params.invitationId, idempotency);
          result = accepted;
          break;
        }
        case 'claimInvite': {
          const claim = input<'claimInvite'>();
          result = ticketing.claimInvitation(actor(), 'token' in claim ? claim.token : intentToken(claim.intent, 'TICKET_INVITATION'), idempotency);
          rotate();
          break;
        }
        case 'requestTicketLink': {
          limit(`ticket-link:${session().sessionId}`, 5, 60_000);
          ticketing.requestTicketLink(input<'requestTicketLink'>());
          result = accepted;
          break;
        }
        case 'claimTicket': {
          const claim = input<'claimTicket'>();
          result = ticketing.claimTicketAccess(actor(), 'token' in claim ? claim.token : intentToken(claim.intent, 'TICKET_ACCESS'), idempotency);
          rotate();
          break;
        }
        case 'checkIn': result = ticketing.checkIn(actor(), params.ticketId, input<'checkIn'>(), idempotency); break;
        case 'document': {
          const ticket = ticketing.getTicket(actor(), params.ticketId);
          if (!ticket.qrCredential) throw conflict('TICKET_NOT_READY', 'Biletul nu este pregătit pentru intrare.');
          headers.set('Content-Type', 'application/pdf');
          headers.set('Content-Disposition', `attachment; filename="eps-${ticket.ticketId}.pdf"`);
          return new Response(new Uint8Array(await ticketPDF(ticket, ticket.qrCredential)), { headers });
        }
        case 'resend': {
          ticketing.resendOrder(actor(), params.orderId, idempotency);
          result = accepted;
          break;
        }
        case 'adminEvents': result = catalog.listTenant(requireRole('SALES').tenantId); break;
        case 'draft': {
          const { tenantId } = requireRole('SALES');
          const { reason, ...offer } = input<'draft'>();
          const event = { ...offer, tenantId };
          result = once(tenantId, () => {
            if (!catalog.saveDraft(event)) throw conflict('EVENT_CONFLICT', 'Identificatorul evenimentului este deja folosit.');
            audit(tenantId, event.eventId, 'SAVE_DRAFT', reason);
            return event;
          });
          break;
        }
        case 'publish': {
          const { tenantId } = requireRole('SALES');
          result = once(tenantId, () => {
            const event = catalog.publishDraft(tenantId, params.eventId);
            if (!event) throw notFound();
            audit(tenantId, event.eventId, 'PUBLISH', input<'publish'>().reason);
            return platform.publishable(event);
          });
          break;
        }
        case 'sale': {
          const { tenantId } = requireRole('SALES', eventById().tenantId);
          result = once(tenantId, () => {
            const { state, reason } = input<'sale'>();
            const event = catalog.changeSaleState(tenantId, params.eventId, state);
            if (!event) throw notFound();
            audit(tenantId, event.eventId, state === 'OPEN' ? 'RESUME' : 'PAUSE', reason);
            return platform.publishable(event);
          });
          break;
        }
        case 'reportGateWait': {
          const event = eventById();
          requireRole('GATE', event.tenantId);
          squadStore.reportGate(event.eventId, { ...input<'reportGateWait'>(), reportedAt: platform.clock() });
          result = accepted;
          break;
        }
        case 'gateEvents': {
          if (!actor().customerId) throw unauthorized();
          const membership = staff();
          result = catalog.listPublished().filter(event => mayOperate(membership, 'GATE', event.tenantId)).map(gateEventSummary);
          break;
        }
        case 'scan': {
          const event = eventById();
          const { tenantId } = requireRole('GATE', event.tenantId);
          result = once(tenantId, () => {
            const scanned = ticketing.scan(event.eventId, input<'scan'>());
            audit(tenantId, event.eventId, 'GATE_SCAN', 'Scanare la intrare');
            return scanned;
          });
          break;
        }
      }
      return json(result, route.status);
    } catch (error) {
      if (error instanceof TicketingError) {
        if (error.status === 429) headers.set('Retry-After', '60');
        return json({ code: error.code, message: error.message, retryable: error.retryable, correlationId }, error.status);
      }
      failed = true;
      console.error(JSON.stringify({ event: 'api.error', correlationId, type: error instanceof Error ? error.name : 'unknown' }));
      return json({ code: 'INTERNAL_ERROR', message: 'A apărut o eroare. Încearcă din nou.', retryable: true, correlationId }, 500);
    } finally {
      if (checkout) platform.recordCheckout(performance.now() - start, failed);
    }
  };
}

async function readJson(request: Request): Promise<unknown> {
  const raw = await request.text();
  if (!raw.length) return {};
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json') {
    throw new TicketingError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Cererea trebuie să conțină JSON.');
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw invalid('Cererea trebuie să conțină JSON valid.');
  }
}
