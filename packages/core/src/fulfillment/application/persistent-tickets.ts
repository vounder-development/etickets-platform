import { createHash, randomBytes } from 'node:crypto';
import { conflict, type Actor } from '../../commerce/domain/ticketing.ts';
import type { AccessMail } from '../../communications/domain/access-mail.ts';
import { assignTicketAttendee, checkInTicket, type AttendeeUpdate, type OnlineCheckIn } from './attendee.ts';
import { ticketReadyMail } from './ticket-ready-mail.ts';
import { hasCurrentHolderGrant, ticketSummary, type Ticket } from '../domain/ticket.ts';

type MutationKey = { ticketId: string; receiptId: string };
type TicketAction = 'attendee' | 'check-in';
export interface TicketMutationStore {
  readReceipt(key: MutationKey): Promise<string | undefined>;
  update(input: { key: MutationKey; fingerprint: string; current: Ticket; updated: Ticket; now: number;
    action: TicketAction; actorHash: string; mail?: AccessMail }): Promise<boolean>;
}

const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function createPersistentTicketActions(store: TicketMutationStore, {
  ownedTicket, clock, credential = () => `EPS-${randomBytes(32).toString('base64url')}`,
}: { ownedTicket: (actor: Actor, ticketId: string) => Promise<Ticket>; clock: () => number; credential?: () => string }) {
  async function mutate(actor: Actor, ticketId: string, idempotency: string, action: TicketAction, input: OnlineCheckIn,
    apply: (ticket: Ticket) => Ticket, names: string[] = []) {
    const key = { ticketId, receiptId: digest([actor.sessionId, idempotency]) };
    const fingerprint = digest([action, input.version, names, Object.entries(input.requiredFields ?? {}).sort()]);
    for (let attempt = 0; attempt < 3; attempt++) {
      const receipt = await store.readReceipt(key);
      const current = await ownedTicket(actor, ticketId);
      if (receipt !== undefined) {
        if (receipt !== fingerprint) throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
        return ticketSummary(current, clock(), hasCurrentHolderGrant(current, actor.ticketGrant));
      }
      const updated = apply(current);
      const now = clock();
      if (await store.update({ key, fingerprint, current, updated, now, action,
        actorHash: digest([actor.customerId ?? actor.sessionId]), mail: ticketReadyMail(current, updated, now) })) {
        return ticketSummary(updated, clock(), hasCurrentHolderGrant(updated, actor.ticketGrant));
      }
    }
    throw conflict('TICKET_CHANGED', 'Biletul a fost deja modificat.');
  }

  return {
    assignAttendee(actor: Actor, ticketId: string, input: AttendeeUpdate, key: string) {
      return mutate(actor, ticketId, key, 'attendee', input, ticket => assignTicketAttendee(ticket, input, credential,
        hasCurrentHolderGrant(ticket, actor.ticketGrant)),
        [input.firstName, input.lastName, ...(input.email === undefined ? [] : [input.email])]);
    },
    checkIn(actor: Actor, ticketId: string, input: OnlineCheckIn, key: string) {
      return mutate(actor, ticketId, key, 'check-in', input, ticket => checkInTicket(ticket, input,
        hasCurrentHolderGrant(ticket, actor.ticketGrant)));
    },
  };
}
