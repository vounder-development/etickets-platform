import announcedTicketOptions from '../../../catalog/ticket-options.json' with { type: 'json' };
import { publicEvent } from '../../core/src/catalog/application/catalog.ts';
import type { EventFacets, EventQuery } from '../../core/src/catalog/application/catalog.ts';
import type { EventDetails, PublicEventDetail } from '../../core/src/catalog/domain/event.ts';
import { programmeGenres, recommend, recommendProgramme } from '../../core/src/discovery/application/recommend.ts';
import type { Preferences } from '../../core/src/discovery/application/recommend.ts';
import { queueConfiguredSale } from '../../core/src/admission/application/queue-control.ts';

interface PublishedCatalog {
  listPublished(query?: EventQuery): Promise<{ items: EventDetails[]; nextCursor?: string }>;
  getFacets(type?: EventQuery['type']): Promise<EventFacets>;
  findPublished(id: string): Promise<EventDetails | undefined>;
}

type Availability = (eventId: string, offerId: string, offerVersion: number) => number | undefined;

interface InventoryReader {
  getAvailability(events: readonly EventDetails[]): Promise<Availability>;
  getProgrammeTicketCapacities?(event: EventDetails): Promise<ReadonlyMap<string, number>>;
}

const ticketOptions = new Map(announcedTicketOptions.flatMap(({ eventIds, options }) =>
  eventIds.map(eventId => [eventId, options] as const)));

export function createProductionCatalog(repository: PublishedCatalog, clock = Date.now, inventory?: InventoryReader, {
  checkoutMode,
  salesEnabled = false,
  queuedEventIds,
}: { checkoutMode?: 'HOLD_ONLY' | 'ORDER_PREVIEW'; salesEnabled?: boolean; queuedEventIds?: ReadonlySet<string> } = {}) {
  async function project(events: readonly EventDetails[], now = clock()) {
    const eventsWithOffers = events.filter(event => event.offers.length);
    let availability: Availability | undefined;
    if (inventory && eventsWithOffers.length) {
      try {
        availability = await inventory.getAvailability(eventsWithOffers);
      } catch (error) {
        console.error(JSON.stringify({ event: 'catalog.inventory_error', type: error instanceof Error ? error.name : 'unknown' }));
      }
    }
    return events.map(event => {
      const view = publicEvent(queuedEventIds ? queueConfiguredSale(event, queuedEventIds) : event, () => 0, now);
      for (const offer of view.offers) {
        const stock = availability?.(event.eventId, offer.offerId, offer.version);
        if (typeof stock === 'number' && Number.isSafeInteger(stock) && stock >= 0) offer.availability = stock;
      }
      // Sales open only when the production purchase flow is available.
      if (!salesEnabled && !checkoutMode && (view.saleState === 'OPEN' || view.saleState === 'QUEUED')) view.saleState = 'PAUSED';
      return view;
    });
  }

  return {
    getFacets: (type?: EventQuery['type']) => repository.getFacets(type),
    async listEvents(query: EventQuery) {
      const page = await repository.listPublished(query);
      return { ...page, items: await project(page.items) };
    },
    async getEvent(id: string): Promise<PublicEventDetail | undefined> {
      const event = await repository.findPublished(id);
      if (!event) return undefined;
      const [detail] = await project([event]);
      if (!detail.programmeOnly) return detail;
      const options = event.ticketAllocations ?? ticketOptions.get(event.eventId);
      if (!options?.length) return detail;
      let capacities: ReadonlyMap<string, number> | undefined;
      if (event.ticketAllocations && inventory?.getProgrammeTicketCapacities) {
        try {
          capacities = await inventory.getProgrammeTicketCapacities(event);
        } catch (error) {
          console.error(JSON.stringify({ event: 'catalog.ticket_allocation_error', type: error instanceof Error ? error.name : 'unknown' }));
        }
      }
      return { ...detail, ticketOptions: options.map(({ offerId, name, description }) => {
        const capacity = capacities?.get(offerId);
        return capacity === undefined ? { name, description } : { name, description, capacity };
      }) };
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
      const candidates = await project(Array.from(events.values()), now);
      const priced = recommend(candidates, preferences);
      return [
        ...priced.map(item => checkoutMode ? { ...item, checkoutMode } : item),
        ...recommendProgramme(candidates, preferences.genres, now),
      ];
    }
  };
}
