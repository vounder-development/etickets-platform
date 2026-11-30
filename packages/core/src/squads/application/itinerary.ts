const minute = 60_000;
export const stageTransferMinutes = 10;

type Performance = { id: string; stage: string; start: number; end: number };

function canFollow(first: Performance, next: Performance) {
  const transfer = first.stage === next.stage ? 0 : stageTransferMinutes * minute;
  return first.end + transfer <= next.start;
}

export function compatibleSets(a: Performance, b: Performance) {
  return canFollow(a, b) || canFollow(b, a);
}

export function bestTimeline<SetWithVotes extends Performance & { votes: number }>(performances: readonly SetWithVotes[], fixed: ReadonlySet<string> = new Set()) {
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
