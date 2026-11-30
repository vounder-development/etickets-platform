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

export interface ProgrammeTicketAllocation {
  offerId: string;
  version: number;
  name: string;
  description: string;
  capacity: number;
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
  schedule: { artist: string; stage: string; startsAt: string; endsAt?: string; unannounced?: true }[];
  access: string[];
  description: string;
  offers: Offer[];
  ticketAllocations?: ProgrammeTicketAllocation[];
}

export interface PublicOffer extends Omit<Offer, 'capacity'> {
  availability: number;
  currency: 'RON';
}

export interface PublicEvent extends Omit<EventDetails, 'tenantId' | 'officialUrl' | 'offers' | 'ticketAllocations'> {
  programmeOnly?: true;
  offers: PublicOffer[];
}

export interface PublicEventDetail extends PublicEvent {
  ticketOptions?: { name: string; description: string; capacity?: number }[];
  archive?: { dates: string; programmeUrl: string; editionUrl: string;
    photo?: { author: string; url: string; licenseUrl: string } };
}

function allocationText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 250 && value === value.trim();
}

export function validProgrammeTicketAllocations(allocations: readonly ProgrammeTicketAllocation[]): boolean {
  return Array.isArray(allocations) && allocations.length >= 1 && allocations.length <= 25 && allocations.every(item =>
    item && typeof item === 'object' && Object.keys(item).length === 5 && typeof item.offerId === 'string' &&
    item.offerId === item.offerId.trim() && /^[A-Za-z0-9_-]{1,128}$/u.test(item.offerId) &&
    Number.isSafeInteger(item.version) && item.version > 0 && Number.isSafeInteger(item.capacity) && item.capacity >= 0 &&
    allocationText(item.name) && allocationText(item.description)) &&
    new Set(allocations.map(item => item.offerId)).size === allocations.length &&
    new Set(allocations.map(item => item.name.normalize('NFC').toLocaleLowerCase('ro'))).size === allocations.length;
}

export function isPublishable(event: EventDetails): boolean {
  if (!(Date.parse(event.startAt) < Date.parse(event.endAt))) return false;

  if (event.officialUrl !== undefined) {
    try {
      const source = new URL(event.officialUrl);
      return source.protocol === 'https:' && !source.username && !source.password &&
        event.saleState === 'CLOSED' && event.saleOpensAt === undefined && event.offers.length === 0 &&
        (event.ticketAllocations === undefined || validProgrammeTicketAllocations(event.ticketAllocations));
    } catch {
      return false;
    }
  }

  return event.ticketAllocations === undefined && event.image.length > 0 && event.offers.length > 0 &&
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
