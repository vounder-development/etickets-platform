export const eventTypes = ['FESTIVAL', 'CONCERT', 'SHOW', 'SPORT', 'EXPERIENCE'] as const;
export const saleStates = ['OPEN', 'QUEUED', 'CLOSED', 'PAUSED', 'SCHEDULED', 'SOLD_OUT'] as const;
export const accessTypes = ['STANDARD', 'GOLDEN', 'VIP', 'DAY'] as const;

export interface Offer {
  offerId: string;
  name: string;
  version: number;
  accessType: typeof accessTypes[number];
  unitPriceMinor: number;
  capacity: number;
  maxQuantity: number;
  description: string;
}

export interface EventDetails {
  eventId: string;
  slug: string;
  tenantId: string;
  name: string;
  type: typeof eventTypes[number];
  city: string;
  venue: string;
  startAt: string;
  endAt: string;
  timeZone: string;
  datePrecision?: 'DAY';
  image: string;
  officialUrl?: string;
  genres: string[];
  saleId: string;
  saleState: typeof saleStates[number];
  saleOpensAt?: string;
  policy: { assignmentRequired: boolean; onlineCheckInRequired: boolean };
  lineup: string[];
  schedule: { artist: string; stage: string; startsAt: string }[];
  access: string[];
  description: string;
  offers: Offer[];
}

export interface PublicOffer extends Omit<Offer, 'capacity'> {
  availability: number;
  currency: 'RON';
}

export interface PublicEvent extends Omit<EventDetails, 'tenantId' | 'officialUrl' | 'offers'> {
  programmeOnly?: true;
  offers: PublicOffer[];
}

export interface PublicEventDetail extends PublicEvent {
  ticketOptions?: { name: string; description: string }[];
}

export function isPublishable(event: EventDetails): boolean {
  if (!(Date.parse(event.startAt) < Date.parse(event.endAt))) return false;

  if (event.officialUrl !== undefined) {
    try {
      const source = new URL(event.officialUrl);
      return source.protocol === 'https:' && !source.username && !source.password &&
        event.saleState === 'CLOSED' && event.saleOpensAt === undefined && event.offers.length === 0;
    } catch {
      return false;
    }
  }

  return event.image.length > 0 && event.offers.length > 0 &&
    new Set(event.offers.map(offer => offer.offerId)).size === event.offers.length &&
    event.offers.every(offer => Number.isSafeInteger(offer.unitPriceMinor * offer.maxQuantity));
}

const genreAliases = new Map([
  ['electronic', 'el'], ['hiphop', 'hh'], ['hip-hop', 'hh'], ['indie', 'rock'], ['dance', 'pop']
]);

export function normalizeGenre(value: string): string {
  const folded = value.normalize('NFD').replace(/\p{Mark}/gu, '').trim().toLowerCase();
  return genreAliases.get(folded) ?? folded;
}
