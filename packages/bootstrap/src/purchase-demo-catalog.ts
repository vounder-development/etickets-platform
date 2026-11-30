import beachPlease from '../../../catalog/beach-please-2027.json' with { type: 'json' };
import nibiru from '../../../catalog/nibiru-2027.json' with { type: 'json' };
import ticketOptions from '../../../catalog/ticket-options.json' with { type: 'json' };
import { routes } from '../../contracts/src/http.ts';
import { isPublishable, type EventDetails, type Offer } from '../../core/src/catalog/domain/event.ts';

const sourceEvents = [...beachPlease, ...nibiru];
export const purchaseDemoTenantId = 'eps-purchase-demo';
const generalDescription = 'Acces la eveniment.';
const fallback = [{ offerId: 'general', name: 'Acces general', description: generalDescription }];
const accessTypes = new Map<string, Offer['accessType']>([
  ['golden-circle', 'GOLDEN'], ['vip', 'VIP'], ['ultra-vip', 'VIP'], ['ultra-vip-golden-circle', 'VIP'],
]);

export function purchaseDemoEvents(): EventDetails[] {
  const known = new Set(sourceEvents.map(({ eventId }) => eventId));
  const categories = new Map<string, Pick<Offer, 'offerId' | 'name' | 'description'>[]>();
  for (const { eventIds, options } of ticketOptions) {
    for (const eventId of eventIds) {
      if (!known.has(eventId) || categories.has(eventId)) throw new Error(`Invalid purchase demo category mapping for ${eventId}`);
      categories.set(eventId, options);
    }
  }

  return sourceEvents.map(({ tenantId: _tenant, officialUrl: _source, offers: _offers, ...metadata }) => {
    const offers: Offer[] = (categories.get(metadata.eventId) ?? fallback).map(({ offerId, name, description }) => {
      const benefits = description.trim();
      return {
        offerId, name, version: 1, accessType: accessTypes.get(offerId) ?? 'STANDARD',
        capacity: 1000, unitPriceMinor: 100, maxQuantity: 8, description: benefits && benefits.length <= 250 ? benefits : generalDescription,
      };
    });
    const { reason: _reason, ...fields } = routes.draft.body.parse({
      ...metadata, offers, saleState: 'OPEN', reason: 'Catalog pentru simulatorul local de cumpărare',
    });
    const event: EventDetails = { ...fields, tenantId: purchaseDemoTenantId };
    if (!isPublishable(event)) throw new Error(`Invalid purchase demo event ${event.eventId}`);
    return event;
  });
}
