import { createHash } from 'node:crypto';
import type { PublicEventDetail } from '../../catalog/domain/event.ts';

const minute = 60_000;
export const estimatedSetMinutes = 45;
export const stageTransferMinutes = 10;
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

type SetWithVotes = ReturnType<typeof programme>['performances'][number] & { votes: number };

export function bestTimeline(performances: readonly SetWithVotes[]) {
  const chosen = performances.filter(set => set.votes > 0);
  // Best path ending at each performance. Transfers depend on the pair of stages.
  const paths: { score: number; sets: SetWithVotes[] }[] = [];
  let winner = { score: 0, sets: [] as SetWithVotes[] };
  for (const [index, set] of chosen.entries()) {
    let best = { score: 0, sets: [] as SetWithVotes[] };
    for (let previous = 0; previous < index; previous++) {
      const earlier = chosen[previous];
      const transfer = earlier.stage === set.stage ? 0 : stageTransferMinutes * minute;
      if (earlier.end + transfer <= set.start && paths[previous].score > best.score) best = paths[previous];
    }
    const current = { score: best.score + set.votes, sets: [...best.sets, set] };
    paths.push(current);
    if (current.score > winner.score) winner = current;
  }
  return winner.sets;
}
