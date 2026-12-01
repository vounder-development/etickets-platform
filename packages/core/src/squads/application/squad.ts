import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PublicEventDetail } from '../../catalog/domain/event.ts';
import { conflict, invalid, normalizedEmail, normalizedName, notFound, TicketingError } from '../../commerce/domain/ticketing.ts';
import { bestTimeline, compatibleSets, estimatedSetMinutes, programme, stageTransferMinutes, type SquadSet } from './programme.ts';

export type SquadActor = { customerId: string; verifiedEmail: string };
type Person = { firstName: string; lastName: string };
type Member = Person & { id: string; email?: string };
type Meeting = { place: string; at: string; latitude?: number; longitude?: number };
type Expense = { id: string; memberId: string; description: string; amountMinor: number; at?: number;
  funding?: 'wristband' | 'pool'; shares: { memberId: string; amountMinor: number }[] };
type Vote = { memberId: string; picks: string[] };
type DemoSquad = {
  reference: string; balanceMinor: number; poolMinor: number;
  tickets: { id: string; name: string; memberId: string | null }[];
  funding: { key: string; action: 'topUp' | 'contribute'; amountMinor: number; at?: number }[];
};

export type Squad = {
  id: string; name: string; ownerId: string; revision: number; createdAt: number; creationHash: string;
  members: Member[]; eventId?: string; inviteSecret: string;
  invite?: { requestHash: string; expiresAt: number };
  votes: Vote[]; schedule?: SquadSet[]; fixedSetIds?: string[]; meeting?: Meeting; expenses: Expense[];
  demo?: DemoSquad;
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
const expenseFingerprint = (expense: Expense) => JSON.stringify([expense.description, expense.amountMinor, expense.funding,
  expense.shares.map(share => [share.memberId, share.amountMinor])]);
const demoId = (customerId: string) => hash(JSON.stringify(['squad-demo', customerId])).slice(0, 32);
const wristband = ({ reference, balanceMinor, poolMinor }: DemoSquad) => ({ reference, balanceMinor, poolMinor });
const makeMember = (actor: SquadActor, person: Person): Member => ({
  id: actor.customerId, email: normalizedEmail(actor.verifiedEmail),
  firstName: normalizedName(person.firstName), lastName: normalizedName(person.lastName),
});
const inviteCode = (squad: Squad, requestHash: string) => createHmac('sha256', squad.inviteSecret).update(requestHash).digest('base64url');
function demoVotes(event: PublicEventDetail, members: Member[]): Vote[] {
  const artists = [...programme(event).names];
  const favorites = [
    ['YEAT', '21 SAVAGE', 'A$AP ROCKY', 'KEN CARSON'],
    ['SWAE LEE', 'LIL TJAY', 'NAV', 'DENZEL CURRY'],
    ['RAVA', '21 SAVAGE', 'A$AP ROCKY', 'IAN'],
    ['YOUNG THUG', '21 SAVAGE', 'LIL BABY', 'INNA'],
  ];
  return members.map(({ id: memberId }, index) => {
    const picks = artists.filter(([, name]) => favorites[index]?.includes(name)).map(([id]) => id);
    return { memberId, picks: picks.length ? picks : artists.slice(index, index + 3).map(([id]) => id) };
  });
}

function demoMeeting(event: PublicEventDetail): Meeting {
  return event.archive ? { place: 'Punct de întâlnire · Zona Epavă', at: event.startAt }
    : { place: 'Pavilionul de lângă Poarta Est', at: event.startAt, latitude: 44.41365, longitude: 26.10549 };
}

function ownerOnly(squad: Squad, actor: SquadActor) {
  if (squad.ownerId !== actor.customerId) throw new TicketingError(403, 'FORBIDDEN', 'Doar organizatorul grupului poate face această modificare.');
}
const header = (squad: Squad) => ({ id: squad.id, name: squad.name, eventId: squad.eventId, memberCount: squad.members.length });

export function createSquads(store: SquadStore, getEvent: (id: string) => Promise<PublicEventDetail | undefined>,
  clock = Date.now, demoEvents: readonly PublicEventDetail[] = []) {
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
    if (squad.demo) return demoEvents.find(event => event.eventId === squad.eventId);
    return squad.eventId ? getEvent(squad.eventId) : undefined;
  }

  async function memberships(actor: SquadActor) {
    const squads = await Promise.all((await store.listIds(actor.customerId)).map(id => store.read(id)));
    return squads.flatMap(squad => squad && memberFor(squad, actor) ? [squad] : [])
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }

  return {
    owned,
    async demo(actor: SquadActor) {
      const personal = await store.read(demoId(actor.customerId));
      const squad = personal?.demo && personal.ownerId === actor.customerId && memberFor(personal, actor)
        ? personal : (await memberships(actor)).find(group => group.demo);
      return squad?.demo
        ? { demo: { squadId: squad.id, wristband: wristband(squad.demo), eventName: (await currentEvent(squad))?.name } } : {};
    },
    async activateDemo({ customerId }: Pick<SquadActor, 'customerId'>, person: Partial<Person> = {}) {
      const demoEvent = demoEvents[0];
      if (!demoEvent) throw notFound();
      const id = demoId(customerId);
      const previous = await store.read(id);
      if (previous?.demo && previous.ownerId === customerId) return { id };
      const friends: Person[] = [
        { firstName: 'Matei', lastName: 'Dinu' }, { firstName: 'Ioana', lastName: 'Radu' },
        { firstName: 'Alex', lastName: 'Marin' }, { firstName: 'Daria', lastName: 'Pop' },
      ];
      const members: Member[] = [
        { id: customerId, firstName: person.firstName ?? 'Tu', lastName: person.lastName ?? '' },
        ...friends.map((friend, index) => ({ ...friend, id: `demo-friend-${index + 1}` })),
      ];
      const next: Squad = {
        id, name: `${demoEvent.name} · Squad demo`, ownerId: customerId, revision: 1, createdAt: clock(),
        creationHash: id, members, eventId: demoEvent.eventId, inviteSecret: randomBytes(32).toString('base64url'),
        votes: demoVotes(demoEvent, members.slice(1)),
        meeting: demoMeeting(demoEvent),
        expenses: [],
        demo: {
          reference: `${demoEvent.archive ? 'BP25' : 'PULSE'}-${id.slice(0, 8).toUpperCase()}`, balanceMinor: 12000, poolMinor: 30000, funding: [],
          tickets: members.map((member, index) => ({
            id: `pulse-${index + 1}`, name: 'Acces general', memberId: index < 3 ? member.id : null,
          })),
        },
      };
      for (let attempt = 0; attempt < 5; attempt++) {
        if (await store.save(next, undefined, customerId)) return { id };
        const existing = await store.read(id);
        if (existing?.demo && existing.ownerId === customerId) return { id };
        if (existing) break;
      }
      throw conflict('SQUAD_CHANGED', 'Grupul nu a putut fi salvat. Încearcă din nou.', true);
    },
    async moveDemo(actor: SquadActor, from: string, to: string) {
      const event = demoEvents.find(event => event.eventId === to);
      if (!event?.archive) throw notFound();
      const id = demoId(actor.customerId);
      await change(actor, id, squad => {
        ownerOnly(squad, actor);
        if (!squad.demo) throw notFound();
        if (squad.eventId === to) return squad;
        if (squad.eventId !== from) throw conflict('SQUAD_EVENT_SET', 'Evenimentul demo a fost schimbat.');
        const validPicks = programme(event).names;
        return { ...squad, eventId: to, fixedSetIds: [], name: `${event.name} · Squad demo`,
          votes: [...demoVotes(event, squad.members.filter(member => member.id !== actor.customerId)),
            ...squad.votes.filter(vote => vote.memberId === actor.customerId)
              .map(vote => ({ ...vote, picks: vote.picks.filter(pick => validPicks.has(pick)) }))],
          meeting: !squad.meeting || squad.meeting.place === 'Pavilionul de lângă Poarta Est' ? demoMeeting(event) : squad.meeting,
          demo: { ...squad.demo, reference: squad.demo.reference.replace(/^PULSE-/u, 'BP25-') },
        };
      });
      return { id };
    },
    async fundDemo(actor: SquadActor, { squadId, action, amountMinor }: {
      squadId?: string; action: 'topUp' | 'contribute'; amountMinor: number;
    }, key: string) {
      const at = clock();
      await change(actor, squadId ?? demoId(actor.customerId), squad => {
        const demo = squad.demo;
        if (!demo) throw notFound();
        const operation = { action, amountMinor, at, key: hash(squad.ownerId === actor.customerId
          ? key : JSON.stringify([actor.customerId, key])) };
        const existing = demo.funding.find(item => item.key === operation.key);
        if (existing) {
          if (existing.action !== action || existing.amountMinor !== amountMinor) {
            throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
          }
          return squad;
        }
        if (demo.funding.length >= maxExpenses) throw conflict('EXPENSE_LIMIT', 'Limita de operațiuni demo a fost atinsă.');
        const transfer = action === 'contribute';
        if (transfer && demo.balanceMinor < amountMinor) throw conflict('INSUFFICIENT_FUNDS', 'Soldul brățării este insuficient.');
        return { ...squad, demo: { ...demo, funding: [...demo.funding, operation],
          balanceMinor: demo.balanceMinor + (transfer ? -amountMinor : amountMinor),
          poolMinor: demo.poolMinor + (transfer ? amountMinor : 0),
        } };
      });
    },
    async assignDemoTicket(actor: SquadActor, id: string, ticketId: string, memberId: string) {
      await change(actor, id, squad => {
        const ticket = squad.demo?.tickets.find(item => item.id === ticketId);
        if (!squad.demo || !ticket || !squad.members.some(member => member.id === memberId)) throw notFound();
        if (ticket.memberId === memberId) return squad;
        if (ticket.memberId) throw conflict('TICKET_ALREADY_ASSIGNED', 'Biletul demo este deja distribuit.');
        if (squad.demo.tickets.some(item => item.memberId === memberId)) {
          throw conflict('TICKET_ALREADY_ASSIGNED', 'Acest membru are deja un bilet demo.');
        }
        return { ...squad, demo: { ...squad.demo, tickets: squad.demo.tickets.map(item => item.id === ticketId
          ? { ...item, memberId } : item) } };
      });
    },
    async list(actor: SquadActor) {
      const visible = await memberships(actor);
      const events = new Map<string, ReturnType<typeof currentEvent>>();
      return Promise.all(visible.map(async squad => {
        const key = `${Boolean(squad.demo)}:${squad.eventId ?? ''}`;
        if (!events.has(key)) events.set(key, currentEvent(squad).catch(() => undefined));
        const event = await events.get(key);
        return { ...header(squad), role: squad.ownerId === actor.customerId ? 'OWNER' as const : 'MEMBER' as const,
          demo: squad.demo ? true as const : undefined, event: event && {
            name: event.name, venue: event.venue, image: event.image, startAt: event.startAt, timeZone: event.timeZone, dates: event.archive?.dates,
          },
        };
      }));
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
        if (squad.demo) throw notFound();
        return squad.invite?.requestHash === requestHash ? squad
          : { ...squad, invite: { requestHash, expiresAt: clock() + inviteAge } };
      });
      return { token: `${id}.${inviteCode(squad, requestHash)}`, expiresAt: new Date(squad.invite!.expiresAt).toISOString() };
    },
    async join(actor: SquadActor, input: Person & { token: string }) {
      const [id, code] = input.token.split('.');
      for (let attempt = 0; attempt < 5; attempt++) {
        const squad = await store.read(id);
        if (!squad || squad.demo) throw notFound();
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
    async vote(actor: SquadActor, id: string, input: string[] | { artistId: string; voted: boolean }) {
      await change(actor, id, async squad => {
        const event = await currentEvent(squad);
        if (!event) throw conflict('EVENT_REQUIRED', 'Alege mai întâi evenimentul.');
        const { names } = programme(event);
        const previous = squad.votes.find(vote => vote.memberId === actor.customerId)?.picks ?? [];
        const picks = new Set(Array.isArray(input) ? input : previous);
        if (!Array.isArray(input)) {
          if (!names.has(input.artistId) && input.voted) throw invalid('Artistul nu mai apare în program.');
          if (input.voted) picks.add(input.artistId);
          else picks.delete(input.artistId);
        }
        if (picks.size > 60) throw invalid('Poți vota maximum 60 de artiști.');
        if (Array.isArray(input) && [...picks].some(pick => !names.has(pick))) {
          throw invalid('Programul s-a schimbat. Verifică artiștii disponibili.');
        }
        if (previous.length === picks.size && previous.every(pick => picks.has(pick))) return squad;
        return { ...squad, votes: [...squad.votes.filter(vote => vote.memberId !== actor.customerId),
          { memberId: actor.customerId, picks: [...picks] }] };
      });
    },
    async chooseRouteSet(actor: SquadActor, id: string, input: { setId: string; fixed: boolean; replace?: string[] }) {
      await change(actor, id, async squad => {
        ownerOnly(squad, actor);
        const previous = squad.fixedSetIds ?? [];
        if (!input.fixed) return previous.includes(input.setId)
          ? { ...squad, fixedSetIds: previous.filter(setId => setId !== input.setId) } : squad;
        if (previous.includes(input.setId)) return squad;
        const event = await currentEvent(squad);
        if (!event) throw conflict('EVENT_REQUIRED', 'Alege mai întâi evenimentul.');
        const sets = programme(event, squad.schedule).performances;
        const chosen = sets.find(set => set.id === input.setId && !set.unannounced);
        if (!chosen) throw notFound();
        const fixed = sets.filter(set => previous.includes(set.id));
        const replaced = fixed.filter(set => !compatibleSets(chosen, set)).map(set => set.id);
        const expected = new Set(input.replace ?? []);
        if (replaced.length !== expected.size || !replaced.every(setId => expected.has(setId))) {
          throw conflict('SQUAD_ROUTE_CHANGED', 'Alegerile din traseu s-au schimbat. Verifică din nou ce seturi vor fi înlocuite.');
        }
        return { ...squad, fixedSetIds: [...fixed.map(set => set.id).filter(setId => !expected.has(setId)), chosen.id] };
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
    async expense(actor: SquadActor, id: string, input: {
      description: string; amountMinor: number; participants: string[]; funding?: 'wristband' | 'pool';
    }, key: string) {
      const expenseId = hash(JSON.stringify([actor.customerId, key])).slice(0, 32);
      await change(actor, id, squad => {
        const participants = [...new Set(input.participants)].sort();
        if (!participants.length || participants.some(id => !squad.members.some(member => member.id === id))) throw invalid('Alege membrii care împart cheltuiala.');
        const quotient = Math.floor(input.amountMinor / participants.length);
        const funding = squad.demo ? input.funding ?? 'wristband' : undefined;
        if (!squad.demo && input.funding) throw invalid('Alege o cheltuială înregistrată manual.');
        const expense = { id: expenseId, memberId: actor.customerId, description: input.description, amountMinor: input.amountMinor, at: clock(),
          ...(funding ? { funding } : {}),
          shares: participants.map((memberId, i) => ({ memberId, amountMinor: quotient + Number(i < input.amountMinor % participants.length) })) };
        const existing = squad.expenses.find(item => item.id === expenseId);
        if (existing) {
          if (expenseFingerprint(existing) !== expenseFingerprint(expense)) throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
          return squad;
        }
        if (squad.expenses.length >= maxExpenses) throw conflict('EXPENSE_LIMIT', 'Grupul a atins limita de cheltuieli.');
        if (squad.demo) {
          const balance = funding === 'pool' ? 'poolMinor' : 'balanceMinor';
          if (squad.demo[balance] < input.amountMinor) throw conflict('INSUFFICIENT_FUNDS', 'Soldul ales este insuficient.');
          return { ...squad, expenses: [...squad.expenses, expense],
            demo: { ...squad.demo, [balance]: squad.demo[balance] - input.amountMinor } };
        }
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
      const slots = performances.map(set => ({ ...set, votes: set.unannounced ? 0 : counts.get(set.artistId) ?? 0 }));
      const datedSlot = (set: typeof slots[number]) => ({
        id: set.id, artist: set.artist, stage: set.stage, votes: set.votes, artistId: set.unannounced ? undefined : set.artistId,
        startsAt: new Date(set.start).toISOString(), endsAt: new Date(set.end).toISOString(),
      });
      const fixed = new Set(squad.fixedSetIds);
      const timeline = bestTimeline(slots, fixed).map(datedSlot);
      const net = new Map(squad.members.map(member => [member.id, 0]));
      for (const expense of squad.expenses) {
        if (expense.funding === 'pool') continue;
        net.set(expense.memberId, (net.get(expense.memberId) ?? 0) + expense.amountMinor);
        for (const share of expense.shares) net.set(share.memberId, (net.get(share.memberId) ?? 0) - share.amountMinor);
      }
      const gateWaits = squad.demo ? [
        { gate: 'Poarta Est', minutes: 4, reportedAt: clock() },
        { gate: 'Poarta Nord', minutes: 11, reportedAt: clock() },
      ] : event ? (await store.gateWaits(event.eventId)).filter(item => item.reportedAt > clock() - 10 * 60_000)
        .sort((a, b) => a.minutes - b.minutes || b.reportedAt - a.reportedAt) : [];
      return {
        ...header(squad), ownerId: squad.ownerId, viewerId: actor.customerId,
        ...(squad.demo ? { demo: { wristband: wristband(squad.demo), tickets: squad.demo.tickets,
          movements: squad.demo.funding.map(({ key, action, amountMinor, at }) => ({ id: key, action, amountMinor, at })),
        } } : {}),
        event: event && { eventId: event.eventId, slug: event.slug, name: event.name, venue: event.venue, timeZone: event.timeZone,
          image: event.image, description: event.archive ? event.description : undefined, archive: event.archive },
        ...(event?.archive ? { timetable: slots.map(datedSlot) } : {}),
        members: squad.members.map(({ id, firstName, lastName }) => ({ id, firstName, lastName, netMinor: net.get(id) ?? 0 })),
        artists, myPicks: squad.votes.find(vote => vote.memberId === actor.customerId)?.picks ?? [], timeline,
        fixedSetIds: timeline.filter(set => fixed.has(set.id)).map(set => set.id),
        estimatedSetMinutes, stageTransferMinutes, meeting: squad.meeting, expenses: squad.expenses, gateWaits,
        scheduleSource: event?.schedule.length ? 'OFFICIAL' as const : squad.schedule?.length ? 'SQUAD' as const : 'PENDING' as const,
        customSchedule: event?.schedule.length ? [] : squad.schedule ?? [],
      };
    },
  };
}
