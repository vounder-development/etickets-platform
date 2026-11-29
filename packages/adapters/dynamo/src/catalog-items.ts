import type { EventQuery } from '@eps/core/catalog/application/catalog';
import { searchText } from '@eps/core/catalog/application/catalog';
import { normalizeGenre, type EventDetails } from '@eps/core/catalog/domain/event';

export type Key = { pk: string; sk: string };

export type CatalogHead = Key & Readonly<{
  kind: 'EVENT';
  tenantId: string;
  revision: number;
  publishedVersion?: number;
  event: EventDetails;
  state: 'DRAFT' | 'PUBLISHED';
  saleState?: EventDetails['saleState'];
  resumeState?: 'OPEN' | 'QUEUED';
}>;

export type PublicAlias = Key & Readonly<{ kind: 'PUBLIC_ALIAS'; eventId: string }>;
export type PublishedEvent = Key & Readonly<{ kind: 'PUBLISHED'; revision: number; event: EventDetails }>;
export type CatalogIndex = Key & Readonly<{ kind: 'PUBLIC' | 'TENANT'; eventId: string }>;

export type Repeat = Key & Readonly<{
  kind: 'IDEMPOTENCY';
  fingerprint: string;
  result: EventDetails;
  expiresAt: number;
}>;

export function headKey(eventId: string): Key {
  return { pk: `EVENT#${eventId}`, sk: 'CURRENT' };
}

export function aliasKey(alias: string): Key {
  return { pk: `ALIAS#${alias}`, sk: 'CURRENT' };
}

export function publishedKey(eventId: string): Key {
  return { pk: `PUBLISHED#${eventId}`, sk: 'CURRENT' };
}

export function publishedAliasKey(slug: string): Key {
  return { pk: `PUBLIC_ALIAS#${slug}`, sk: 'CURRENT' };
}

export function tenantKey(tenantId: string, eventId: string): Key {
  return { pk: `TENANT#${tenantId}`, sk: `EVENT#${eventId}` };
}

export function releaseKey(eventId: string, version: number): Key {
  return { pk: `EVENT#${eventId}`, sk: `RELEASE#${String(version).padStart(10, '0')}` };
}

export function publicSort(event: EventDetails) {
  return `START#${new Date(event.startAt).toISOString()}#${event.eventId}`;
}

export function publicScope(query: EventQuery): string {
  if (query.city) return `PUBLIC#CITY#${searchText(query.city)}`;
  if (query.genre) return `PUBLIC#GENRE#${normalizeGenre(query.genre)}`;
  if (query.type) return `PUBLIC#TYPE#${query.type}`;
  return 'PUBLIC#ALL';
}

export function publicProjection(event: EventDetails) {
  const scopes = new Set([
    publicScope({}), publicScope({ type: event.type }), publicScope({ city: event.city }),
    ...event.genres.map(genre => publicScope({ genre })),
  ]);
  const sk = publicSort(event);
  const city = searchText(event.city);
  const genres = [...new Set(event.genres.map(normalizeGenre))];
  const search = searchText([event.name, event.city, event.venue, ...event.lineup].join(' '));
  return [...scopes].map(pk => ({
    pk, sk, kind: 'PUBLIC', eventId: event.eventId, city, genres, search,
    eventType: event.type, endsAt: Date.parse(event.endAt),
  }));
}

export function catalogEvent(head: CatalogHead): EventDetails {
  return head.saleState === undefined ? head.event : { ...head.event, saleState: head.saleState };
}

export function publishedEvent(head: CatalogHead): PublishedEvent {
  return {
    ...publishedKey(head.event.eventId), kind: 'PUBLISHED', revision: head.revision, event: catalogEvent(head),
  };
}
