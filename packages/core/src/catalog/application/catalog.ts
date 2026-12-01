import { eventTypes, isPublishable, normalizeGenre } from '../domain/event.ts';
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

type Facet<T extends string> = { value: T; count: number };
type FacetEvent = Pick<EventDetails, 'type' | 'genres'>;

export interface EventFacets {
  types: Facet<EventDetails['type']>[];
  genres: Facet<string>[];
}

export function eventFacets(events: Iterable<FacetEvent>, selectedType?: EventDetails['type']): EventFacets {
  const types = new Map<EventDetails['type'], number>();
  const genres = new Map<string, number>();
  for (const event of events) {
    types.set(event.type, (types.get(event.type) ?? 0) + 1);
    if (!selectedType || event.type === selectedType) {
      for (const genre of new Set(event.genres.map(normalizeGenre).filter(Boolean))) {
        genres.set(genre, (genres.get(genre) ?? 0) + 1);
      }
    }
  }
  return {
    types: eventTypes.flatMap(value => {
      const count = types.get(value);
      return count ? [{ value, count }] : [];
    }),
    genres: Array.from(genres, ([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, 'ro'))
  };
}

export interface CatalogReadRepository {
  listPublished(): readonly EventDetails[];
  findPublished(idOrSlug: string): EventDetails | undefined;
}

export interface OrganizerCatalogRepository {
  listTenant(tenantId: string): readonly EventDetails[];
  inspectEvent(id: string): { event: EventDetails; revision: number; state: 'DRAFT' | 'PUBLISHED' } | undefined;
  saveDraft(event: EventDetails, expectedRevision?: number): boolean;
  publishDraft(tenantId: string, id: string, expectedRevision?: number): EventDetails | undefined;
  changeSaleState(tenantId: string, id: string, state: 'OPEN' | 'PAUSED', expectedRevision?: number): EventDetails | undefined;
  repriceOffers(tenantId: string, id: string, revision: number, prices: readonly { offerId: string; unitPriceMinor: number }[]): EventDetails | undefined;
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
  const { tenantId: _tenantId, officialUrl, offers, ticketAllocations: _ticketAllocations, ...fields } = event;
  const saleState = fields.saleState === 'SCHEDULED' && Date.parse(fields.saleOpensAt ?? '') <= now ? 'OPEN' : fields.saleState;
  return {
    ...fields,
    saleState,
    ...(officialUrl ? { programmeOnly: true as const } : {}),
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
  const revisions = new Map(seed.map(event => [event.eventId, 1]));
  const version = (id: string) => revisions.get(id) ?? 0;
  const advance = (id: string) => revisions.set(id, version(id) + 1);

  return {
    listPublished: () => Array.from(published.values()),
    findPublished: id => published.get(id) ?? Array.from(published.values()).find(event => event.slug === id),
    listTenant: tenantId => [...published.values(), ...drafts.values()].filter(event => event.tenantId === tenantId),
    inspectEvent(id) {
      const live = published.get(id);
      const event = live ?? drafts.get(id);
      return event && { event, revision: version(id), state: live ? 'PUBLISHED' : 'DRAFT' };
    },
    saveDraft(event, expectedRevision) {
      if (expectedRevision !== undefined && expectedRevision !== version(event.eventId)) return false;
      const existing = drafts.get(event.eventId);
      const conflict = [...published.values(), ...drafts.values()].some(other =>
        (other.slug === event.slug || other.eventId === event.eventId) &&
        (other.tenantId !== event.tenantId || other.eventId !== event.eventId));
      if (conflict || published.has(event.eventId) || (existing && existing.tenantId !== event.tenantId)) return false;
      drafts.set(event.eventId, structuredClone(event));
      advance(event.eventId);
      return true;
    },
    publishDraft(tenantId, id, expectedRevision) {
      if (expectedRevision !== undefined && expectedRevision !== version(id)) return undefined;
      const draft = drafts.get(id);
      if (!draft || draft.tenantId !== tenantId || !isPublishable(draft)) return undefined;
      published.set(id, draft);
      drafts.delete(id);
      advance(id);
      return draft;
    },
    changeSaleState(tenantId, id, state, expectedRevision) {
      if (expectedRevision !== undefined && expectedRevision !== version(id)) return undefined;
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
      advance(id);
      return updated;
    },
    repriceOffers(tenantId, id, revision, prices) {
      const event = published.get(id);
      if (!event || event.tenantId !== tenantId || version(id) !== revision) return undefined;
      const priceById = new Map(prices.map(price => [price.offerId, price.unitPriceMinor]));
      if (priceById.size !== prices.length || prices.some(price => !event.offers.some(offer => offer.offerId === price.offerId
        && price.unitPriceMinor * offer.maxQuantity <= 10_000_000))) return undefined;
      const offers = event.offers.map(offer => {
        const price = priceById.get(offer.offerId);
        return price === undefined || price === offer.unitPriceMinor ? offer : { ...offer, unitPriceMinor: price, version: offer.version + 1 };
      });
      if (offers.every((offer, index) => offer === event.offers[index])) return undefined;
      const updated = { ...event, offers };
      published.set(id, updated);
      advance(id);
      return updated;
    },
  };
}
