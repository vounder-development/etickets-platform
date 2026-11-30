import { publicEvent } from '../../core/src/catalog/application/catalog.ts';
import type { EventDetails, PublicEventDetail } from '../../core/src/catalog/domain/event.ts';
import { beachPlease2025 } from './beach-please-2025.ts';

const schedule = [
  { artist: 'Mara Static', stage: 'Scena Principală', startsAt: '2027-07-24T15:00:00Z' },
  { artist: 'Studio Nori', stage: 'Scena Hangar', startsAt: '2027-07-24T15:25:00Z' },
  { artist: 'Luna Feroviară', stage: 'Scena Principală', startsAt: '2027-07-24T16:05:00Z' },
  { artist: 'Echo faleza', stage: 'Scena Hangar', startsAt: '2027-07-24T17:10:00Z' },
  { artist: 'Radial Club', stage: 'Scena Principală', startsAt: '2027-07-25T15:20:00Z' },
  { artist: 'Atelier 04', stage: 'Scena Hangar', startsAt: '2027-07-25T16:25:00Z' },
];

export const squadDemoEvent: EventDetails = {
  eventId: 'pulse-parc-demo', slug: 'pulse-parc-demo', tenantId: 'eps-demo', saleId: 'pulse-parc-demo-sale',
  name: 'Pulse în Parc', type: 'FESTIVAL', city: 'București', venue: 'Parcul Atelier · locație fictivă',
  timeZone: 'Europe/Bucharest', startAt: '2027-07-24T13:00:00Z', endAt: '2027-07-25T21:00:00Z',
  image: '/assets/534108905e6ff1d62609e347b3504948.webp', saleState: 'OPEN', genres: ['el', 'pop'],
  description: 'Două zile cu muzică electronică și pop alternativ, pe două scene. Festival fictiv pentru demonstrația EPS Squad.',
  access: ['Poarta Nord și Poarta Est se deschid la 16:00.', 'Activarea și plățile cu brățara sunt simulate în acest demo.'],
  policy: { assignmentRequired: true, onlineCheckInRequired: true },
  lineup: schedule.map(({ artist }) => artist), schedule,
  offers: [
    { offerId: 'general', name: 'Acces general', version: 1, accessType: 'STANDARD', unitPriceMinor: 14900, capacity: 1000, maxQuantity: 8,
      description: 'Ambele zile și ambele scene.' },
    { offerId: 'golden', name: 'Golden Circle', version: 1, accessType: 'GOLDEN', unitPriceMinor: 24900, capacity: 1000, maxQuantity: 8,
      description: 'Acces în fața Scenei Principale.' },
    { offerId: 'vip', name: 'VIP', version: 1, accessType: 'VIP', unitPriceMinor: 39900, capacity: 1000, maxQuantity: 8,
      description: 'Acces la terasa de lângă Scena Principală.' },
  ],
};

export function privateSquadDemoEvent(now: number): PublicEventDetail {
  return { ...publicEvent(squadDemoEvent, () => undefined, now), offers: [] };
}

export function privateSquadEvents(now: number): PublicEventDetail[] {
  return [beachPlease2025, privateSquadDemoEvent(now)];
}
