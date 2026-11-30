import type { PublicEvent } from '@eps/core/catalog/domain/event';
import type { PublicCatalog } from './public-catalog.ts';

export function gateEventSummary({ eventId, name, venue, startAt, timeZone, datePrecision }: Pick<PublicEvent,
  'eventId' | 'name' | 'venue' | 'startAt' | 'timeZone' | 'datePrecision'>) {
  return { eventId, name, venue, startAt, timeZone, ...(datePrecision ? { datePrecision } : {}) };
}

export async function gateEvents(catalog: PublicCatalog, eventIds: string[]) {
  if (!eventIds.includes('*')) {
    const events = await Promise.all(eventIds.map(eventId => catalog.getEvent(eventId)));
    return events.flatMap(event => event ? [gateEventSummary(event)] : []);
  }
  const events: ReturnType<typeof gateEventSummary>[] = [];
  let cursor: string | undefined;
  do {
    const page = await catalog.listEvents({ cursor, limit: 50 });
    events.push(...page.items.map(gateEventSummary));
    cursor = page.nextCursor;
  } while (cursor);
  return events;
}
