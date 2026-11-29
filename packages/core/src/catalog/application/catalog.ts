import { isPublishable, normalizeGenre } from '../domain/event.ts';
import type { EventDetails, PublicEvent } from '../domain/event.ts';

export interface EventQuery {
  type?: EventDetails['type'];
  city?: string;
  genre?: string;
  q?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}

export interface CatalogReadRepository {
  listPublished(): readonly EventDetails[];
  findPublished(idOrSlug: string): EventDetails | undefined;
}

export interface OrganizerCatalogRepository {
  listTenant(tenantId: string): readonly EventDetails[];
  saveDraft(event: EventDetails): boolean;
  publishDraft(tenantId: string, id: string): EventDetails | undefined;
  changeSaleState(tenantId: string, id: string, state: 'OPEN' | 'PAUSED'): EventDetails | undefined;
}

export interface AuditEntry {
  actorId: string;
  tenantId: string;
  objectId: string;
  operation: string;
  reason: string;
  at: string;
}

export function searchText(input: string): string {
  return input.normalize('NFD').replace(/\p{Mark}/gu, '').toLocaleLowerCase('ro');
}

export function publicEvent(event: EventDetails, availability: (eventId: string, offerId: string) => number | undefined, now: number): PublicEvent {
  const { tenantId: _tenantId, offers, ...fields } = event;
  const saleState = fields.saleState === 'SCHEDULED' && Date.parse(fields.saleOpensAt ?? '') <= now ? 'OPEN' : fields.saleState;
  return {
    ...fields,
    saleState,
    offers: offers.map(({ capacity, ...offer }) => ({
      ...offer,
      availability: availability(event.eventId, offer.offerId) ?? capacity,
      currency: 'RON'
    }))
  };
}

export function listEvents(repository: CatalogReadRepository, query: EventQuery): { items: EventDetails[]; nextCursor?: string } {
  const upperBound = query.to && Date.parse(query.to) + (query.to.length === 10 ? 86_399_999 : 0);
  const matches = repository.listPublished().filter(event =>
    (!query.type || event.type === query.type) &&
    (!query.city || searchText(event.city) === searchText(query.city)) &&
    (!query.genre || event.genres.some(genre => normalizeGenre(genre) === normalizeGenre(query.genre ?? ''))) &&
    (!query.q || searchText([event.name, event.city, event.venue, ...event.lineup].join(' ')).includes(searchText(query.q))) &&
    (!query.from || Date.parse(event.endAt) >= Date.parse(query.from)) &&
    (!upperBound || Date.parse(event.startAt) <= upperBound)
  ).sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt) || a.eventId.localeCompare(b.eventId));
  const cursorIndex = query.cursor ? matches.findIndex(event => event.eventId === query.cursor) : -1;
  const limit = query.limit ?? 50;
  const items = query.cursor && cursorIndex < 0 ? [] : matches.slice(cursorIndex + 1, cursorIndex + 1 + limit);
  return { items, nextCursor: cursorIndex + 1 + items.length < matches.length ? items.at(-1)?.eventId : undefined };
}

export function createLocalCatalog(seed: readonly EventDetails[]): CatalogReadRepository & OrganizerCatalogRepository {
  const published = new Map(seed.map(event => [event.eventId, event]));
  const drafts = new Map<string, EventDetails>();
  const pausedSales = new Map<string, 'OPEN' | 'QUEUED'>();

  return {
    listPublished: () => Array.from(published.values()),
    findPublished: id => published.get(id) ?? Array.from(published.values()).find(event => event.slug === id),
    listTenant: tenantId => [...published.values(), ...drafts.values()].filter(event => event.tenantId === tenantId),
    saveDraft(event) {
      const existing = drafts.get(event.eventId);
      const conflict = [...published.values(), ...drafts.values()].some(other =>
        (other.slug === event.slug || other.eventId === event.eventId) &&
        (other.tenantId !== event.tenantId || other.eventId !== event.eventId));
      if (conflict || published.has(event.eventId) || (existing && existing.tenantId !== event.tenantId)) return false;
      drafts.set(event.eventId, structuredClone(event));
      return true;
    },
    publishDraft(tenantId, id) {
      const draft = drafts.get(id);
      if (!draft || draft.tenantId !== tenantId || !isPublishable(draft)) return undefined;
      published.set(id, draft);
      drafts.delete(id);
      return draft;
    },
    changeSaleState(tenantId, id, state) {
      const event = published.get(id);
      if (!event || event.tenantId !== tenantId) return undefined;
      if (!['OPEN', 'QUEUED', 'PAUSED'].includes(event.saleState)) return undefined;
      let saleState: typeof event.saleState = state;
      if (state === 'PAUSED' && (event.saleState === 'OPEN' || event.saleState === 'QUEUED')) {
        pausedSales.set(id, event.saleState);
      }
      if (state === 'OPEN') {
        saleState = pausedSales.get(id) ?? (event.saleState === 'QUEUED' ? 'QUEUED' : 'OPEN');
        pausedSales.delete(id);
      }
      const updated = { ...event, saleState };
      published.set(id, updated);
      return updated;
    }
  };
}
