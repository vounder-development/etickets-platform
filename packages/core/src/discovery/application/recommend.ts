import { normalizeGenre } from '../../catalog/domain/event.ts';
import type { PublicEvent } from '../../catalog/domain/event.ts';

const budgetRules = {
  SARAC: { cap: 35_000, tiers: ['STANDARD', 'DAY'] },
  BOGAT: { cap: 65_000, tiers: ['GOLDEN', 'STANDARD', 'DAY'] },
  UNLIMITED: { cap: Infinity, tiers: ['VIP', 'GOLDEN', 'STANDARD', 'DAY'] }
} as const;

export interface Preferences {
  genres: string[];
  party: 'SOLO' | 'DUO' | 'CREW';
  quantity: number;
  budget: keyof typeof budgetRules;
}

export interface ProgrammeRecommendation {
  kind: 'PROGRAMME';
  eventId: string;
  eventSlug: string;
  name: string;
  image: string;
  venue: string;
  city: string;
  startAt: string;
  endAt: string;
  timeZone: string;
  datePrecision?: 'DAY';
  lineup: string[];
  reason: string;
}

const relatedProgrammeGenres = new Map<string, readonly string[]>([
  ['el', ['house', 'techno']],
  ['pop', ['eurodance', 'k-pop']],
]);

const programmeGenreLabels = new Map([
  ['el', 'muzică electronică'], ['hh', 'hip-hop'], ['k-pop', 'K-pop'],
]);

export function programmeGenres(genres: readonly string[]) {
  return [...new Set(genres.map(normalizeGenre).flatMap(genre => [genre, ...(relatedProgrammeGenres.get(genre) ?? [])]))];
}

export function recommendProgramme(events: readonly PublicEvent[], genres: readonly string[], now: number): ProgrammeRecommendation[] {
  const selectedGenres = new Set(genres.map(normalizeGenre));
  const acceptedGenres = new Set(programmeGenres(genres));
  return events.flatMap(event => {
    const startsAt = Date.parse(event.startAt);
    if (event.type !== 'FESTIVAL' || !event.programmeOnly || !(startsAt >= now)) return [];
    const matched = [...new Set(event.genres.map(normalizeGenre))].filter(genre => acceptedGenres.has(genre));
    if (!matched.length) return [];
    const directMatches = matched.filter(genre => selectedGenres.has(genre)).length;
    const labels = matched.map(genre => programmeGenreLabels.get(genre) ?? genre);
    const recommendation: ProgrammeRecommendation = {
      kind: 'PROGRAMME',
      eventId: event.eventId,
      eventSlug: event.slug,
      name: event.name,
      image: event.image,
      venue: event.venue,
      city: event.city,
      startAt: event.startAt,
      endAt: event.endAt,
      timeZone: event.timeZone,
      ...(event.datePrecision ? { datePrecision: event.datePrecision } : {}),
      lineup: [...event.lineup],
      reason: `Programul festivalului include ${labels.join(', ')}.`,
    };
    return [{ recommendation, directMatches, startsAt }];
  }).sort((a, b) => b.directMatches - a.directMatches || a.startsAt - b.startsAt ||
    a.recommendation.eventId.localeCompare(b.recommendation.eventId))
    .map(({ recommendation }) => recommendation);
}

export function recommend(events: readonly PublicEvent[], preferences: Preferences) {
  const { quantity, budget } = preferences;
  const genres = new Set(preferences.genres.map(normalizeGenre));
  const { cap, tiers } = budgetRules[budget];
  return events.flatMap(event => {
    const matches = new Set(event.genres.map(normalizeGenre).filter(genre => genres.has(genre))).size;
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
