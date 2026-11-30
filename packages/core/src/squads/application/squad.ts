import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PublicEventDetail } from '../../catalog/domain/event.ts';
import { conflict, invalid, normalizedEmail, normalizedName, notFound, TicketingError } from '../../commerce/domain/ticketing.ts';
import { bestTimeline, estimatedSetMinutes, programme, stageTransferMinutes, type SquadSet } from './programme.ts';

export type SquadActor = { customerId: string; verifiedEmail: string };
type Person = { firstName: string; lastName: string };
type Member = Person & { id: string; email: string };
type Meeting = { place: string; at: string; latitude?: number; longitude?: number };
type Expense = { id: string; memberId: string; description: string; amountMinor: number; shares: { memberId: string; amountMinor: number }[] };
type Vote = { memberId: string; picks: string[] };

export type Squad = {
  id: string; name: string; ownerId: string; revision: number; createdAt: number; creationHash: string;
  members: Member[]; eventId?: string; inviteSecret: string;
  invite?: { requestHash: string; expiresAt: number };
  votes: Vote[]; schedule?: SquadSet[]; meeting?: Meeting; expenses: Expense[];
};

export type GateWait = { gate: string; minutes: number; reportedAt: number };
export interface SquadStore {
  read(id: string): Promise<Squad | undefined>;
  listIds(customerId: string): Promise<string[]>;
  save(next: Squad, previousRevision?: number, newMemberId?: string): Promise<boolean>;
  gateWaits(eventId: string): Promise<GateWait[]>;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const inviteAge = 7 * 86_400_000;
const maxMembers = 24;
const maxExpenses = 100;
const memberFor = (squad: Squad, actor: SquadActor) => squad.members.find(member => member.id === actor.customerId);
const expenseFingerprint = (expense: Expense) => JSON.stringify([expense.description, expense.amountMinor,
  expense.shares.map(share => [share.memberId, share.amountMinor])]);
const makeMember = (actor: SquadActor, person: Person): Member => ({
  id: actor.customerId, email: normalizedEmail(actor.verifiedEmail),
  firstName: normalizedName(person.firstName), lastName: normalizedName(person.lastName),
});
const inviteCode = (squad: Squad, requestHash: string) => createHmac('sha256', squad.inviteSecret).update(requestHash).digest('base64url');

function ownerOnly(squad: Squad, actor: SquadActor) {
  if (squad.ownerId !== actor.customerId) throw new TicketingError(403, 'FORBIDDEN', 'Doar organizatorul grupului poate face această modificare.');
}
const header = (squad: Squad) => ({ id: squad.id, name: squad.name, eventId: squad.eventId, memberCount: squad.members.length });

export function createSquads(store: SquadStore, getEvent: (id: string) => Promise<PublicEventDetail | undefined>, clock = Date.now) {
  async function owned(actor: SquadActor, id: string) {
    const squad = await store.read(id);
    if (!squad || !memberFor(squad, actor)) throw notFound();
    return squad;
  }

  async function change(actor: SquadActor, id: string, patch: (squad: Squad) => Squad | Promise<Squad>) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const squad = await owned(actor, id);
      const next = await patch(squad);
      if (next === squad || await store.save({ ...next, revision: squad.revision + 1 }, squad.revision)) return next;
    }
    throw conflict('SQUAD_CHANGED', 'Grupul s-a modificat. Încearcă din nou.', true);
  }

  async function currentEvent(squad: Squad) {
    return squad.eventId ? getEvent(squad.eventId) : undefined;
  }

  return {
    owned,
    async list(actor: SquadActor) {
      const squads = await Promise.all((await store.listIds(actor.customerId)).map(id => store.read(id)));
      return squads.flatMap(squad => squad && memberFor(squad, actor) ? [squad] : [])
        .sort((a, b) => b.createdAt - a.createdAt).map(header);
    },
    async create(actor: SquadActor, input: Person & { name: string }, key: string) {
      const initialMember = makeMember(actor, input);
      const id = hash(JSON.stringify([actor.customerId, key])).slice(0, 32);
      const name = normalizedName(input.name);
      const creationHash = hash(JSON.stringify([name, initialMember.firstName, initialMember.lastName]));
      const next: Squad = { id, name, revision: 1, createdAt: clock(), creationHash, ownerId: actor.customerId,
        members: [initialMember], inviteSecret: randomBytes(32).toString('base64url'), votes: [], expenses: [] };
      for (let attempt = 0; attempt < 5; attempt++) {
        if (await store.save(next, undefined, actor.customerId)) return { id };
        const previous = await store.read(id);
        if (!previous) continue;
        if (!memberFor(previous, actor) || previous.creationHash !== creationHash) {
          throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
        }
        return { id };
      }
      throw conflict('SQUAD_CHANGED', 'Grupul nu a putut fi salvat. Încearcă din nou.', true);
    },
    async invite(actor: SquadActor, id: string, key: string) {
      const requestHash = hash(key);
      const squad = await change(actor, id, squad => {
        ownerOnly(squad, actor);
        return squad.invite?.requestHash === requestHash ? squad
          : { ...squad, invite: { requestHash, expiresAt: clock() + inviteAge } };
      });
      return { token: `${id}.${inviteCode(squad, requestHash)}`, expiresAt: new Date(squad.invite!.expiresAt).toISOString() };
    },
    async join(actor: SquadActor, input: Person & { token: string }) {
      const [id, code] = input.token.split('.');
      for (let attempt = 0; attempt < 5; attempt++) {
        const squad = await store.read(id);
        if (!squad) throw notFound();
        if (memberFor(squad, actor)) return { id };
        const invite = squad.invite;
        if (!invite || invite.expiresAt <= clock() || !/^[A-Za-z0-9_-]{43}$/u.test(code ?? '') ||
            !timingSafeEqual(Buffer.from(code), Buffer.from(inviteCode(squad, invite.requestHash)))) throw notFound();
        if (squad.members.length >= maxMembers) throw conflict('SQUAD_FULL', 'Grupul a atins limita de membri.');
        const next = { ...squad, revision: squad.revision + 1, members: [...squad.members, makeMember(actor, input)] };
        if (await store.save(next, squad.revision, actor.customerId)) return { id };
      }
      throw conflict('SQUAD_CHANGED', 'Grupul s-a modificat. Încearcă din nou.', true);
    },
    async chooseEvent(actor: SquadActor, id: string, eventId: string) {
      await change(actor, id, async squad => {
        ownerOnly(squad, actor);
        if (squad.eventId === eventId) return squad;
        if (squad.eventId) throw conflict('SQUAD_EVENT_SET', 'Grupul este deja legat de un eveniment.');
        const event = await getEvent(eventId);
        if (!event || event.eventId !== eventId) throw notFound();
        return { ...squad, eventId };
      });
    },
    async vote(actor: SquadActor, id: string, picks: string[]) {
      await change(actor, id, async squad => {
        const event = await currentEvent(squad);
        if (!event) throw conflict('EVENT_REQUIRED', 'Alege mai întâi evenimentul.');
        const { names } = programme(event);
        if (picks.some(pick => !names.has(pick))) throw invalid('Programul s-a schimbat. Verifică artiștii disponibili.');
        return { ...squad, votes: [...squad.votes.filter(vote => vote.memberId !== actor.customerId),
          { memberId: actor.customerId, picks: [...new Set(picks)] }] };
      });
    },
    async setTime(actor: SquadActor, id: string, artistId: string, slot?: Omit<SquadSet, 'artistId'>) {
      await change(actor, id, async squad => {
        ownerOnly(squad, actor);
        const event = await currentEvent(squad);
        if (!event || event.schedule.length) throw conflict('SCHEDULE_PUBLISHED', 'Folosește programul oficial al evenimentului.');
        if (!programme(event).names.has(artistId)) throw invalid('Alege un artist din lineup.');
        const time = slot && Date.parse(slot.startsAt);
        if (time !== undefined && (time < Date.parse(event.startAt) || time >= Date.parse(event.endAt))) {
          throw invalid('Alege o oră din intervalul evenimentului.');
        }
        const schedule = (squad.schedule ?? []).filter(set => set.artistId !== artistId);
        return { ...squad, schedule: slot ? [...schedule, { ...slot, artistId }] : schedule };
      });
    },
    async meet(actor: SquadActor, id: string, meeting: Meeting) {
      if (Date.parse(meeting.at) <= clock()) throw invalid('Alege o oră viitoare.');
      await change(actor, id, squad => ({ ...squad, meeting }));
    },
    async expense(actor: SquadActor, id: string, input: { description: string; amountMinor: number; participants: string[] }, key: string) {
      const expenseId = hash(JSON.stringify([actor.customerId, key])).slice(0, 32);
      await change(actor, id, squad => {
        const participants = [...new Set(input.participants)].sort();
        if (!participants.length || participants.some(id => !squad.members.some(member => member.id === id))) throw invalid('Alege membrii care împart cheltuiala.');
        const quotient = Math.floor(input.amountMinor / participants.length);
        const expense = { id: expenseId, memberId: actor.customerId, description: input.description, amountMinor: input.amountMinor,
          shares: participants.map((memberId, i) => ({ memberId, amountMinor: quotient + Number(i < input.amountMinor % participants.length) })) };
        const existing = squad.expenses.find(item => item.id === expenseId);
        if (existing) {
          if (expenseFingerprint(existing) !== expenseFingerprint(expense)) throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
          return squad;
        }
        if (squad.expenses.length >= maxExpenses) throw conflict('EXPENSE_LIMIT', 'Grupul a atins limita de cheltuieli.');
        return { ...squad, expenses: [...squad.expenses, expense] };
      });
    },
    async detail(actor: SquadActor, id: string) {
      const squad = await owned(actor, id);
      const event = await currentEvent(squad);
      const { names, performances } = event ? programme(event, squad.schedule) : { names: new Map<string, string>(), performances: [] };
      const counts = new Map<string, number>();
      for (const vote of squad.votes) for (const pick of vote.picks) counts.set(pick, (counts.get(pick) ?? 0) + 1);
      const artists = [...names.entries()].map(([id, name]) => ({ id, name, votes: counts.get(id) ?? 0 }));
      const timeline = bestTimeline(performances.map(set => ({ ...set, votes: counts.get(set.artistId) ?? 0 }))).map(set => ({
        id: set.id, artist: set.artist, stage: set.stage, votes: set.votes,
        startsAt: new Date(set.start).toISOString(), endsAt: new Date(set.end).toISOString(),
      }));
      const net = new Map(squad.members.map(member => [member.id, 0]));
      for (const expense of squad.expenses) {
        net.set(expense.memberId, (net.get(expense.memberId) ?? 0) + expense.amountMinor);
        for (const share of expense.shares) net.set(share.memberId, (net.get(share.memberId) ?? 0) - share.amountMinor);
      }
      const gateWaits = event ? (await store.gateWaits(event.eventId)).filter(item => item.reportedAt > clock() - 10 * 60_000)
        .sort((a, b) => a.minutes - b.minutes || b.reportedAt - a.reportedAt) : [];
      return {
        ...header(squad), ownerId: squad.ownerId, viewerId: actor.customerId,
        event: event && { eventId: event.eventId, slug: event.slug, name: event.name, venue: event.venue, timeZone: event.timeZone },
        members: squad.members.map(({ id, firstName, lastName }) => ({ id, firstName, lastName, netMinor: net.get(id) ?? 0 })),
        artists, myPicks: squad.votes.find(vote => vote.memberId === actor.customerId)?.picks ?? [], timeline,
        estimatedSetMinutes, stageTransferMinutes, meeting: squad.meeting, expenses: squad.expenses, gateWaits,
        scheduleSource: event?.schedule.length ? 'OFFICIAL' as const : squad.schedule?.length ? 'SQUAD' as const : 'PENDING' as const,
        customSchedule: event?.schedule.length ? [] : squad.schedule ?? [],
      };
    },
  };
}
