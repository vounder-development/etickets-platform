import { routes } from '@eps/contracts/http';
import { conflict, invalid, notFound, type Actor } from '@eps/core/commerce/domain/ticketing';
import type { createSquads, SquadActor } from '@eps/core/squads/application/squad';

type Route = { operation: 'squads' | 'createSquad' | 'joinSquad' | 'squadDemo' | 'fundSquadDemo' } | {
  operation: 'squad' | 'inviteSquad' | 'squadEvent' | 'squadVotes' | 'squadRouteChoice' | 'squadSchedule' | 'squadMeeting' | 'squadExpense' | 'squadTicket';
  squadId: string; ticketId?: string;
} | { operation: 'squadDemoTicket'; squadId: string; ticketId: string };
type SquadAccount = Actor & SquadActor;
type SquadService = ReturnType<typeof createSquads>;
type SquadTicketDelivery = (actor: SquadAccount, ticketId: string, eventId: string, member: {
  email: string; firstName: string; lastName: string;
}, version: number, key: string) => Promise<{ invitationId: string }>;

const id = '[A-Za-z0-9_-]{1,128}';
const path = new RegExp(`^/v1/squads/(${id})(?:/(invitations|event|votes|route|schedule|meeting|expenses)|/tickets/(${id})/invitations|/demo-tickets/(${id}))?$`, 'u');
const actions = new Map([
  ['POST invitations', 'inviteSquad'], ['PATCH event', 'squadEvent'], ['PATCH votes', 'squadVotes'],
  ['PATCH schedule', 'squadSchedule'], ['PATCH meeting', 'squadMeeting'], ['POST expenses', 'squadExpense'],
  ['PATCH route', 'squadRouteChoice'],
] as const satisfies readonly [string, Route['operation']][]);

export function matchSquad(method: string, pathname: string): Route | undefined {
  if (pathname === '/v1/squads') {
    if (method === 'GET') return { operation: 'squads' };
    if (method === 'POST') return { operation: 'createSquad' };
  }
  if (method === 'POST' && pathname === '/v1/squads/join') return { operation: 'joinSquad' };
  if (pathname === '/v1/squads/demo') {
    if (method === 'GET') return { operation: 'squadDemo' };
    if (method === 'PATCH') return { operation: 'fundSquadDemo' };
    return;
  }
  const match = path.exec(pathname);
  if (!match) return;
  const [, squadId, action, ticketId, demoTicketId] = match;
  if (method === 'GET' && !action && !ticketId && !demoTicketId) return { operation: 'squad', squadId };
  if (method === 'POST' && ticketId) return { operation: 'squadTicket', squadId, ticketId };
  if (method === 'PATCH' && demoTicketId) return { operation: 'squadDemoTicket', squadId, ticketId: demoTicketId };
  for (const [key, operation] of actions) {
    if (key === `${method} ${action}`) return { operation, squadId };
  }
}

function parse<T>(body: unknown, schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } }): T {
  const result = schema.safeParse(body);
  if (!result.success) throw invalid('Verifică datele completate.');
  return result.data;
}

export function createSquadHandler(squads: SquadService, distribute: SquadTicketDelivery) {
  const ok = { accepted: true } as const;
  return async (route: Route, actor: SquadAccount, payload?: unknown, key = '') => {
    switch (route.operation) {
      case 'squads': return squads.list(actor);
      case 'createSquad': return squads.create(actor, parse(payload, routes.createSquad.body), key);
      case 'joinSquad': return squads.join(actor, parse(payload, routes.joinSquad.body));
      case 'squadDemo': return squads.demo(actor);
      case 'fundSquadDemo':
        await squads.fundDemo(actor, parse(payload, routes.fundSquadDemo.body), key);
        return ok;
      case 'squadDemoTicket':
        await squads.assignDemoTicket(actor, route.squadId, route.ticketId, parse(payload, routes.squadDemoTicket.body).memberId);
        return ok;
      case 'squad': return squads.detail(actor, route.squadId);
      case 'inviteSquad':
        parse(payload, routes.inviteSquad.body);
        return squads.invite(actor, route.squadId, key);
      case 'squadEvent':
        await squads.chooseEvent(actor, route.squadId, parse(payload, routes.squadEvent.body).eventId);
        return ok;
      case 'squadVotes': {
        const input = parse(payload, routes.squadVotes.body);
        await squads.vote(actor, route.squadId, 'picks' in input ? input.picks : input);
        return ok;
      }
      case 'squadRouteChoice':
        await squads.chooseRouteSet(actor, route.squadId, parse(payload, routes.squadRouteChoice.body));
        return ok;
      case 'squadSchedule': {
        const { artistId, slot } = parse(payload, routes.squadSchedule.body);
        await squads.setTime(actor, route.squadId, artistId, slot);
        return ok;
      }
      case 'squadMeeting':
        await squads.meet(actor, route.squadId, parse(payload, routes.squadMeeting.body));
        return ok;
      case 'squadExpense':
        await squads.expense(actor, route.squadId, parse(payload, routes.squadExpense.body), key);
        return ok;
      case 'squadTicket': {
        const input = parse(payload, routes.squadTicket.body);
        const squad = await squads.owned(actor, route.squadId);
        if (squad.demo) throw notFound();
        if (!squad.eventId) throw conflict('EVENT_REQUIRED', 'Alege mai întâi evenimentul.');
        const member = squad.members.find(member => member.id === input.memberId && member.id !== actor.customerId);
        if (!member?.email) throw notFound();
        return distribute(actor, route.ticketId!, squad.eventId, { ...member, email: member.email }, input.version, key);
      }
    }
  };
}
