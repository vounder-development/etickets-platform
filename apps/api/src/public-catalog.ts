import { randomUUID } from 'node:crypto';
import { routes } from '@eps/contracts/http';
import type { EventFacets, EventQuery } from '@eps/core/catalog/application/catalog';
import type { PublicEvent, PublicEventDetail } from '@eps/core/catalog/domain/event';
import type { Preferences, ProgrammeRecommendation, recommend } from '@eps/core/discovery/application/recommend';

type Awaitable<T> = T | Promise<T>;

export interface PublicCatalog {
  listEvents(query: EventQuery): Awaitable<{ items: PublicEvent[]; nextCursor?: string }>;
  getFacets(type?: EventQuery['type']): Awaitable<EventFacets>;
  getEvent(idOrSlug: string): Awaitable<PublicEventDetail | undefined>;
  recommend(preferences: Preferences): Awaitable<Array<ReturnType<typeof recommend>[number] | ProgrammeRecommendation>>;
}

const eventPath = /^\/v1\/events\/([a-zA-Z0-9_-]{1,128})$/;
const maxPreferenceBytes = 8192;

export function apiHeaders(correlationId: string): Headers {
  return new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Correlation-Id': correlationId,
    'X-Content-Type-Options': 'nosniff'
  });
}

export function missingResource(correlationId = randomUUID()): Response {
  return Response.json({
    code: 'NOT_FOUND', message: 'Resursa nu este disponibilă.', retryable: false, correlationId
  }, { status: 404, headers: apiHeaders(correlationId) });
}

export async function respondWithCatalog(request: Request, catalog: PublicCatalog): Promise<Response | undefined> {
  const url = new URL(request.url);
  const list = request.method === 'GET' && url.pathname === '/v1/events';
  const event = request.method === 'GET' ? eventPath.exec(url.pathname)?.[1] : undefined;
  const discovery = request.method === 'POST' && url.pathname === '/v1/discovery/recommendations';
  if (!list && !event && !discovery) return undefined;

  const correlationId = randomUUID();
  const headers = apiHeaders(correlationId);
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
  const error = (status: number, code: string, message: string, retryable = false) =>
    json({ code, message, retryable, correlationId }, status);

  try {
    if (list) {
      const query = routes.events.query.safeParse(Object.fromEntries(url.searchParams));
      if (!query.success) return error(400, 'INVALID_INPUT', 'Parametrii cererii sunt invalizi.');
      const { limit, facets, ...filters } = query.data;
      const [page, metadata] = await Promise.all([
        catalog.listEvents({ ...filters, limit: limit === undefined ? undefined : Number(limit) }),
        facets ? catalog.getFacets(filters.type) : undefined
      ]);
      return json(metadata ? { ...page, facets: metadata } : page);
    }
    if (event) {
      const result = await catalog.getEvent(event);
      return result ? json(result) : missingResource(correlationId);
    }

    if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return error(415, 'UNSUPPORTED_MEDIA_TYPE', 'Cererea trebuie să conțină JSON.');
    }
    const body = await request.text();
    if (Buffer.byteLength(body) > maxPreferenceBytes) return error(413, 'INVALID_INPUT', 'Cererea este prea mare.');
    let input: unknown;
    try {
      input = JSON.parse(body);
    } catch {
      return error(400, 'INVALID_INPUT', 'Cererea trebuie să conțină JSON valid.');
    }
    const preferences = routes.recommend.body.safeParse(input);
    if (!preferences.success) return error(400, 'INVALID_INPUT', 'Preferințele sunt invalide.');
    return json(await catalog.recommend(preferences.data));
  } catch (failure) {
    console.error(JSON.stringify({ event: 'catalog.error', correlationId, type: failure instanceof Error ? failure.name : 'unknown' }));
    return error(503, 'CATALOG_UNAVAILABLE', 'Catalogul este momentan indisponibil.', true);
  }
}
