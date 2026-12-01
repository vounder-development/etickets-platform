import { routes } from '@eps/contracts/http';
import { isPublishable, type EventDetails } from '@eps/core/catalog/domain/event';
import { conflict, invalid, notFound, TicketingError } from '@eps/core/commerce/domain/ticketing';
import { DynamoCatalogError, type createDynamoCatalog } from '@eps/dynamo/catalog';

type Backend = Pick<ReturnType<typeof createDynamoCatalog>, 'inspectEvent' | 'listTenant' | 'saveDraft' | 'publishDraft' | 'changeSaleState' | 'repriceManagedOffers'>;
type OrganizerRoute = { operation: 'list' } | { operation: 'draft' } | { operation: 'publish' | 'sale' | 'offers'; eventId: string };
const root = '/v1/admin/organizer/events';
const action = /^\/v1\/admin\/organizer\/events\/([A-Za-z0-9_-]{1,128})\/(publish|sale|offers)$/u;

export function matchOrganizer(method: string, path: string): OrganizerRoute | undefined {
  if (path === root && method === 'GET') return { operation: 'list' };
  if (path === root && method === 'POST') return { operation: 'draft' };
  const parsed = action.exec(path);
  if (!parsed) return;
  const [, eventId, operation] = parsed;
  if (operation === 'publish' && method === 'POST') return { operation, eventId };
  if ((operation === 'sale' || operation === 'offers') && method === 'PATCH') return { operation, eventId };
}

function parse<T>(schema: { safeParse(raw: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw invalid(result.error.issues[0]?.message ?? 'Datele cererii sunt invalide.');
  return result.data;
}

function view({ state, revision, event }: { state: 'DRAFT' | 'PUBLISHED'; revision: number; event: EventDetails }) {
  const { tenantId: _tenantId, ticketAllocations: _allocations, ...details } = event;
  return { state, revision, event: details };
}

export function createOrganizerHandler(backend: Backend, membership: (customerId: string) => Promise<string | undefined>) {
  return async (route: OrganizerRoute, customerId: string, url: URL, payload?: unknown, idempotencyKey = '') => {
    const tenantId = await membership(customerId);
    if (!tenantId) throw new TicketingError(403, 'FORBIDDEN', 'Contul nu are acces la portalul organizatorului.');
    async function inspect(eventId: string) {
      const current = await backend.inspectEvent(eventId);
      if (current?.event.eventId !== eventId || current.event.tenantId !== tenantId) throw notFound();
      return current;
    }
    const mutation = (reason: string) => ({ actorId: customerId, reason, idempotencyKey });
    try {
      if (route.operation === 'list') {
        const { cursor } = parse(routes.organizerEvents.query, Object.fromEntries(url.searchParams));
        const page = await backend.listTenant(tenantId, { cursor, limit: 25 });
        const items = await Promise.all(page.items.map(({ eventId }) => inspect(eventId).then(view)));
        return { items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
      }
      if (route.operation === 'draft') {
        const { event, reason, revision } = parse(routes.saveOrganizerDraft.body, payload);
        const draft = { ...event, tenantId };
        if (!isPublishable(draft) || event.offers.some(offer => offer.unitPriceMinor < 1 || offer.unitPriceMinor * offer.maxQuantity > 10_000_000)) {
          throw invalid('Verifică datele evenimentului, prețurile și limitele ofertelor.');
        }
        await backend.saveDraft(draft, mutation(reason), { expectedRevision: revision });
        return view(await inspect(event.eventId));
      }
      const eventId = route.eventId;
      if (route.operation === 'publish') {
        const { revision, reason } = parse(routes.publishOrganizerEvent.body, payload);
        await backend.publishDraft(tenantId, eventId, mutation(reason), undefined, revision);
      } else if (route.operation === 'sale') {
        const { state, revision, reason } = parse(routes.changeOrganizerSale.body, payload);
        await backend.changeSaleState(tenantId, eventId, state, mutation(reason), revision);
      } else {
        const { prices, reason, revision } = parse(routes.repriceOrganizerOffers.body, payload);
        const current = await inspect(eventId);
        if (current.state !== 'PUBLISHED' || current.revision !== revision) throw new DynamoCatalogError('EVENT_CONFLICT');
        await backend.repriceManagedOffers(current, prices, mutation(reason));
      }
      return view(await inspect(eventId));
    } catch (error) {
      if (!(error instanceof DynamoCatalogError)) throw error;
      if (error.code === 'NOT_FOUND') throw notFound();
      if (error.code === 'INVENTORY_HELD') throw conflict(error.code, 'Așteaptă finalizarea rezervărilor active înainte de a schimba prețurile.');
      if (error.code === 'INVALID_EVENT' || error.code === 'INVALID_PRICES' || error.code === 'INVALID_SALE_STATE') {
        throw invalid('Această schimbare nu este disponibilă pentru evenimentul sau ofertele curente.');
      }
      if (error.code === 'INVENTORY_NOT_CONFIGURED') throw error;
      throw conflict(error.code, 'Evenimentul s-a modificat sau referința este deja folosită. Reîncarcă datele.');
    }
  };
}
