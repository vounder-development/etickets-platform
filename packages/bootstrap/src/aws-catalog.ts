import { publicEvent } from '../../core/src/catalog/application/catalog.ts';
import type { EventFacets, EventQuery } from '../../core/src/catalog/application/catalog.ts';
import type { EventDetails } from '../../core/src/catalog/domain/event.ts';
import { programmeGenres, recommend, recommendProgramme } from '../../core/src/discovery/application/recommend.ts';
import type { Preferences } from '../../core/src/discovery/application/recommend.ts';

interface PublishedCatalog {
  listPublished(query?: EventQuery): Promise<{ items: EventDetails[]; nextCursor?: string }>;
  getFacets(type?: EventQuery['type']): Promise<EventFacets>;
  findPublished(id: string): Promise<EventDetails | undefined>;
}

export function createProductionCatalog(repository: PublishedCatalog, clock = Date.now) {
  function projection(event: EventDetails) {
    const view = publicEvent(event, () => 0, clock());
    // Commerce has no production stock writer yet. Keep the published event useful for discovery.
    if (view.saleState === 'OPEN' || view.saleState === 'QUEUED') return { ...view, saleState: 'PAUSED' as const };
    return view;
  }

  return {
    getFacets: (type?: EventQuery['type']) => repository.getFacets(type),
    async listEvents(query: EventQuery) {
      const page = await repository.listPublished(query);
      return { ...page, items: page.items.map(projection) };
    },
    async getEvent(id: string) {
      const event = await repository.findPublished(id);
      return event ? projection(event) : undefined;
    },
    async recommend(preferences: Preferences) {
      const now = clock();
      const from = new Date(now).toISOString();
      const events = new Map<string, EventDetails>();
      for (const genre of programmeGenres(preferences.genres)) {
        let cursor: string | undefined;
        do {
          const page = await repository.listPublished({ type: 'FESTIVAL', genre, from, cursor, limit: 50 });
          for (const event of page.items) events.set(event.eventId, event);
          cursor = page.nextCursor;
        } while (cursor);
      }
      const candidates = Array.from(events.values(), projection);
      return [...recommend(candidates, preferences), ...recommendProgramme(candidates, preferences.genres, now)];
    }
  };
}
