export type Actor = Readonly<{ sessionId: string; customerId?: string; verifiedEmail?: string; orderGrant?: string;
  ticketGrant?: Readonly<{ ticketId: string; holderVersion: number }> }>;

export type SaleOffer = Readonly<{
  offerId: string;
  version: number;
  capacity: number;
  unitPriceMinor: number;
  minQuantity?: number;
  maxQuantity: number;
  accessType: string;
}>;

export type TicketPolicy = Readonly<{
  assignmentRequired: boolean;
  onlineCheckInRequired: boolean;
  requiredFields?: readonly string[];
}>;

export type Sale = Readonly<{
  eventId: string;
  tenantId: string;
  saleId: string;
  state: 'OPEN' | 'CLOSED' | 'PAUSED' | 'QUEUED' | 'SOLD_OUT';
  title: string;
  policy: TicketPolicy;
  offers: readonly SaleOffer[];
}>;

export type Stock = Readonly<{
  capacity: number;
  held: number;
  sold: number;
}>;

export class TicketingError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = 'TicketingError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export const conflict = (code: string, message: string, retryable = false) =>
  new TicketingError(409, code, message, retryable);
export const notFound = () => new TicketingError(404, 'NOT_FOUND', 'Resursa nu este disponibilă.');
export const invalid = (message: string) => new TicketingError(400, 'INVALID_INPUT', message);

export function available(stock: Stock): number {
  return stock.capacity - stock.held - stock.sold;
}

export function selectedOffer(sale: Sale, offerId: string, version: number, quantity: number): SaleOffer {
  const offer = sale.offers.find(item => item.offerId === offerId);
  if (offer?.version !== version) {
    throw conflict('OFFER_CHANGED', 'Oferta s-a schimbat. Verifică din nou prețul și disponibilitatea.');
  }
  if (!Number.isSafeInteger(quantity) || quantity < (offer.minQuantity ?? 1) || quantity > offer.maxQuantity) {
    throw invalid('Cantitatea nu respectă limitele ofertei.');
  }
  return offer;
}

export function normalizedEmail(value: string): string {
  if (typeof value !== 'string') throw invalid('Adresa de e-mail este invalidă.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
    throw invalid('Adresa de e-mail este invalidă.');
  }
  return email;
}

export function normalizedName(value: string): string {
  if (typeof value !== 'string') throw invalid('Completează numele și prenumele.');
  const name = value.trim().normalize('NFC');
  if (name.length === 0 || name.length > 100) throw invalid('Completează numele și prenumele.');
  return name;
}

export function normalizedPhone(value: string): string {
  const phone = value.replace(/[\s().-]/gu, '')
    .replace(/^00/u, '+')
    .replace(/^0([1-9]\d{8})$/u, '+40$1');
  if (value.length > 32 || !/^\+[1-9]\d{7,14}$/u.test(phone)) throw invalid('Introdu un număr de telefon valid.');
  return phone;
}
