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

type Performance = ReturnType<typeof programme>['performances'][number];
type SetWithVotes = Performance & { votes: number };

function canFollow(first: Performance, next: Performance) {
  const transfer = first.stage === next.stage ? 0 : stageTransferMinutes * minute;
  return first.end + transfer <= next.start;
}

export function compatibleSets(a: Performance, b: Performance) {
  return canFollow(a, b) || canFollow(b, a);
}

export function bestTimeline(performances: readonly SetWithVotes[], fixed: ReadonlySet<string> = new Set()) {
  const chosen = performances.filter(set => set.votes > 0 || fixed.has(set.id));
  // Compare paths by fixed choices first, then by votes.
  type Path = { fixed: number; votes: number; sets: SetWithVotes[] };
  const better = (a: Path, b: Path) => a.fixed > b.fixed || a.fixed === b.fixed && a.votes > b.votes;
  const empty: Path = { fixed: 0, votes: 0, sets: [] };
  const paths: Path[] = [];
  let winner = empty;
  for (const [index, set] of chosen.entries()) {
    let best = empty;
    for (let previous = 0; previous < index; previous++) {
      if (canFollow(chosen[previous], set) && better(paths[previous], best)) best = paths[previous];
    }
    const current = { fixed: best.fixed + Number(fixed.has(set.id)), votes: best.votes + set.votes, sets: [...best.sets, set] };
    paths.push(current);
    if (better(current, winner)) winner = current;
  }
  return winner.sets;
}
