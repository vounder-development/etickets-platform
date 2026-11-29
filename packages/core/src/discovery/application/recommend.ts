import type { PublicEvent } from '../../catalog/domain/event.ts';

const budgetRules = {
  SARAC: { cap: 35_000, tiers: ['STANDARD', 'DAY'] },
  BOGAT: { cap: 65_000, tiers: ['GOLDEN', 'STANDARD', 'DAY'] },
  UNLIMITED: { cap: Infinity, tiers: ['VIP', 'GOLDEN', 'STANDARD', 'DAY'] }
} as const;

const aliases: Record<string, string> = { electronic: 'el', hiphop: 'hh', 'hip-hop': 'hh', indie: 'rock', dance: 'pop' };

export interface Preferences {
  genres: string[];
  party: 'SOLO' | 'DUO' | 'CREW';
  quantity: number;
  budget: keyof typeof budgetRules;
}

export function recommend(events: readonly PublicEvent[], preferences: Preferences) {
  const { quantity, budget } = preferences;
  const genres = new Set(preferences.genres.map(genre => aliases[genre.toLowerCase()] ?? genre.toLowerCase()));
  const { cap, tiers } = budgetRules[budget];
  return events.flatMap(event => {
    const matches = event.genres.filter(genre => genres.has(genre)).length;
    if (event.type !== 'FESTIVAL' || !matches || !['OPEN', 'QUEUED'].includes(event.saleState)) return [];
    const offer = tiers.flatMap(tier => event.offers.filter(candidate =>
      candidate.accessType === tier && candidate.unitPriceMinor <= cap &&
      candidate.maxQuantity >= quantity && candidate.availability >= quantity
    ).sort((a, b) => a.unitPriceMinor - b.unitPriceMinor || a.offerId.localeCompare(b.offerId)))[0];
    if (!offer) return [];
    const tierRank = (tiers as readonly string[]).indexOf(offer.accessType);
    return [{
      matches, tierRank, eventId: event.eventId, eventSlug: event.slug, name: event.name,
      image: event.image, venue: event.venue, city: event.city, startAt: event.startAt, endAt: event.endAt,
      offerId: offer.offerId, offerVersion: offer.version, offerName: offer.name, accessType: offer.accessType,
      quantity, unitPriceMinor: offer.unitPriceMinor, totalMinor: offer.unitPriceMinor * quantity, currency: offer.currency,
      reason: offer.accessType === tiers[0] ? event.description :
        `${event.description} ${offer.name} se încadrează în buget și are locuri pentru tot grupul.`
    }];
  }).sort((a, b) => b.matches - a.matches || a.tierRank - b.tierRank || a.totalMinor - b.totalMinor || a.eventId.localeCompare(b.eventId))
    .map(({ matches: _matches, tierRank: _tierRank, ...recommendation }) => recommendation);
}
