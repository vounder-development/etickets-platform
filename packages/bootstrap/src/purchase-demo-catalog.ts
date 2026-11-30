import beachPlease from '../../../catalog/beach-please-2027.json' with { type: 'json' };
import nibiru from '../../../catalog/nibiru-2027.json' with { type: 'json' };
import prototypePrices from '../../../catalog/prototype-prices.json' with { type: 'json' };
import ticketOptions from '../../../catalog/ticket-options.json' with { type: 'json' };
import { routes } from '../../contracts/src/http.ts';
import { isPublishable, type EventDetails, type Offer } from '../../core/src/catalog/domain/event.ts';

const sourceEvents = [...beachPlease, ...nibiru];
export const purchaseDemoTenantId = 'eps-purchase-demo';
export const purchaseDemoPrices: Readonly<Record<string, { source: string; unitPriceMinor: Readonly<Record<string, number>> }>> = prototypePrices.events;
const generalDescription = 'Acces la eveniment.';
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
  if (Object.keys(purchaseDemoPrices).length !== categories.size || Object.keys(purchaseDemoPrices).some(id => !categories.has(id))) {
    throw new Error('The prototype price snapshot must cover every documented category');
  }

  return sourceEvents.map(({ tenantId: _tenant, officialUrl, offers: _offers, ...metadata }) => {
    const options = categories.get(metadata.eventId) ?? [];
    const quote = purchaseDemoPrices[metadata.eventId];
    const priced = options.length > 0;
    const expectedSource = new URL(officialUrl);
    expectedSource.searchParams.set('ticketSelection', 'true');
    const source = metadata.eventId === 'beach-please-2027' ? 'https://beachpleasero.iabilet.ro/' : expectedSource.href;
    if (priced && (!quote || quote.source !== source || Object.keys(quote.unitPriceMinor).length !== options.length)) {
      throw new Error(`Invalid prototype price source for ${metadata.eventId}`);
    }
    const offers: Offer[] = options.map(({ offerId, name, description }) => {
      const unitPriceMinor = quote?.unitPriceMinor[offerId];
      if (typeof unitPriceMinor !== 'number' || !Number.isSafeInteger(unitPriceMinor) || unitPriceMinor <= 0) {
        throw new Error(`Missing prototype price for ${metadata.eventId}/${offerId}`);
      }
      const benefits = description.trim();
      return {
        offerId, name, version: 1, accessType: accessTypes.get(offerId) ?? 'STANDARD',
        capacity: 1000, unitPriceMinor, maxQuantity: 8, description: benefits && benefits.length <= 250 ? benefits : generalDescription,
      };
    });
    const { reason: _reason, ...fields } = routes.draft.body.parse({
      ...metadata, offers, saleState: priced ? 'OPEN' : 'CLOSED', ...(priced ? {} : { officialUrl }),
      reason: 'Catalogul de cumpărare al prototipului',
    });
    const event: EventDetails = { ...fields, tenantId: purchaseDemoTenantId };
    if (!isPublishable(event)) throw new Error(`Invalid purchase demo event ${event.eventId}`);
    return event;
  });
}
