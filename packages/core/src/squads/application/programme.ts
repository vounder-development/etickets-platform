import { createHash } from 'node:crypto';
import type { PublicEventDetail } from '../../catalog/domain/event.ts';

export { bestTimeline, compatibleSets, stageTransferMinutes } from './itinerary.ts';

const minute = 60_000;
export const estimatedSetMinutes = 45;
const idFor = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);

export type SquadSet = { artistId: string; stage: string; startsAt: string };

export function programme(event: PublicEventDetail, fallback: readonly SquadSet[] = []) {
  const names = new Map<string, string>();
  for (const artist of [...event.lineup, ...event.schedule.filter(set => !set.unannounced).map(set => set.artist)]) {
    const name = artist.trim().normalize('NFC');
    if (name) names.set(idFor(name.toLocaleLowerCase('ro-RO')), name);
  }
  const slots: PublicEventDetail['schedule'] = event.schedule.length ? event.schedule : fallback.flatMap(({ artistId, stage, startsAt }) => {
    const artist = names.get(artistId);
    return artist ? [{ artist, stage, startsAt }] : [];
  });
  const sets = new Map(slots.flatMap(({ artist, stage, startsAt, endsAt, unannounced }) => {
    const start = Date.parse(startsAt);
    if (!Number.isFinite(start)) return [];
    const artistId = idFor(artist.trim().normalize('NFC').toLocaleLowerCase('ro-RO'));
    const id = idFor(JSON.stringify([artistId, stage, start]));
    return [[id, { id, artistId, artist, stage, start, announcedEnd: Date.parse(endsAt ?? ''), unannounced }]] as const;
  }));
  const schedule = [...sets.values()].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const performances = schedule.map((set, index) => {
    const next = schedule.slice(index + 1).find(other => other.stage === set.stage && other.start > set.start);
    const eventEnd = Date.parse(event.endAt);
    const end = set.announcedEnd > set.start ? set.announcedEnd
      : Math.min(set.start + estimatedSetMinutes * minute, next?.start ?? Infinity, eventEnd > set.start ? eventEnd : Infinity);
    return { id: set.id, artist: set.artist, artistId: set.artistId, stage: set.stage, start: set.start, end,
      unannounced: set.unannounced };
  });
  return { names, performances };
}
