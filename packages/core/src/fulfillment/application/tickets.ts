import { canReadOrder, ownedOrder } from '../../commerce/application/orders.ts';
import { requireReservation } from '../../commerce/application/reservations.ts';
import { idempotent, tableKey, type TicketingRuntime } from '../../commerce/application/store.ts';
import { conflict, invalid, normalizedName, notFound, type Actor } from '../../commerce/domain/ticketing.ts';
import { sendResourceLink } from '../../communications/application/mail.ts';
import { ticketProgress, ticketView, type Attendee, type ScanResult, type Ticket } from '../domain/ticket.ts';

export function ticketFor(runtime: TicketingRuntime, ticketId: string): Ticket {
  const ticket = runtime.store.tickets.get(ticketId);
  if (!ticket) throw notFound();
  return ticket;
}

function sessionGrant(actor: Actor, ticket: Ticket) {
  return tableKey('SESSION', actor.sessionId, ticket.id);
}

function accountGrant(customerId: string, ticket: Ticket) {
  return tableKey('CUSTOMER', customerId, ticket.id);
}

export function hasTicketGrant(runtime: TicketingRuntime, actor: Actor, ticket: Ticket) {
  return (
    runtime.store.ticketGrants.get(sessionGrant(actor, ticket)) === ticket.holderVersion
    || (actor.customerId && runtime.store.ticketGrants.get(accountGrant(actor.customerId, ticket)) === ticket.holderVersion)
  );
}

export function grantTicket(runtime: TicketingRuntime, actor: Actor, ticket: Ticket, email: string) {
  runtime.store.ticketGrants.set(sessionGrant(actor, ticket), ticket.holderVersion);
  if (actor.customerId && actor.verifiedEmail?.toLowerCase() === email) {
    runtime.store.ticketGrants.set(accountGrant(actor.customerId, ticket), ticket.holderVersion);
  }
}

function isBuyer(runtime: TicketingRuntime, actor: Actor, ticket: Ticket) {
  const order = runtime.store.orders.get(ticket.orderId);
  return order ? canReadOrder(runtime, actor, order) : false;
}

function canReadTicket(runtime: TicketingRuntime, actor: Actor, ticket: Ticket) {
  return hasTicketGrant(runtime, actor, ticket) || isBuyer(runtime, actor, ticket);
}

function ownedTicket(runtime: TicketingRuntime, actor: Actor, ticketId: string) {
  const ticket = ticketFor(runtime, ticketId);
  if (!canReadTicket(runtime, actor, ticket)) throw notFound();
  return ticket;
}

function currentInvitation(runtime: TicketingRuntime, ticket: Ticket) {
  if (!ticket.invitationId) return undefined;
  const invitation = runtime.store.invitations.get(ticket.invitationId);
  return invitation?.status === 'PENDING' && invitation.expiresAt > runtime.now() ? invitation : undefined;
}

export function viewableTicket(runtime: TicketingRuntime, ticket: Ticket): Ticket {
  if (!ticket.invitationId || currentInvitation(runtime, ticket)) return ticket;
  const { invitationId: _expired, ...updated } = ticket;
  return updated;
}

export function changeableTicket(ticket: Ticket, version?: number) {
  if (version !== undefined && ticket.version !== version) {
    throw conflict('TICKET_CHANGED', 'Biletul a fost deja modificat.');
  }
  if (ticket.voided || ticket.scannedAt !== undefined || ticket.checkedInOnline) {
    throw conflict('TICKET_LOCKED', 'Datele biletului nu mai pot fi modificate.');
  }
}

function attendeeFields(ticket: Ticket, fields: Readonly<Record<string, string>> | undefined) {
  const required = ticket.policy.requiredFields ?? [];
  const cleaned = Object.fromEntries(required.map(key => {
    const value = fields?.[key];
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 250) {
      throw invalid('Completează toate câmpurile cerute de eveniment.');
    }
    return [key, value.trim()];
  }));
  return required.length > 0 ? { requiredFields: cleaned } : {};
}

function sendReadyMail(runtime: TicketingRuntime, current: Ticket, updated: Ticket) {
  if (ticketProgress(updated).admissionStatus !== 'READY' || ticketProgress(current).admissionStatus === 'READY') return;
  const expiresAt = runtime.now() + 86_400_000;
  if (updated.holderEmail) {
    sendResourceLink(runtime, {
      kind: 'TICKET_READY', purpose: 'TICKET_ACCESS', recipient: updated.holderEmail,
      resourceId: updated.id, holderVersion: updated.holderVersion, expiresAt,
    });
    return;
  }
  const order = runtime.store.orders.get(updated.orderId);
  if (order) {
    sendResourceLink(runtime, {
      kind: 'TICKET_READY', purpose: 'ORDER_ACCESS', recipient: order.buyer.email, resourceId: order.id, expiresAt,
    });
  }
}

export function processFulfillment(runtime: TicketingRuntime) {
  let processed = 0;
  for (const event of runtime.store.events.values()) {
    if (event.processed) continue;
    runtime.store.transact(() => {
      const order = runtime.store.orders.get(event.payload.orderId);
      if (!order || order.status !== 'TICKETS_ISSUING') throw new Error('Captured order awaiting fulfillment not found');
      const reservation = requireReservation(runtime, order.reservationId);
      const ticketIds = Array.from({ length: reservation.selection.quantity }, (_, index) => {
        const unit = tableKey(order.id, '1', String(index));
        const existing = runtime.store.ticketUnits.get(unit);
        if (existing) return existing;
        const id = runtime.id();
        const credential = runtime.token();
        runtime.store.tickets.set(id, {
          id,
          orderId: order.id,
          eventId: reservation.eventId,
          eventTitle: reservation.eventTitle,
          index,
          accessType: reservation.accessType,
          policy: reservation.policy,
          version: 1,
          holderVersion: 1,
          checkedInOnline: false,
          voided: false,
          credential,
        });
        runtime.store.ticketUnits.set(unit, id);
        runtime.store.scanCredentials.set(runtime.hash(credential), id);
        return id;
      });
      runtime.store.orders.set(order.id, { ...order, status: 'TICKETS_READY', ticketIds });
      runtime.store.events.set(event.id, { ...event, processed: true });
      sendResourceLink(runtime, {
        kind: 'TICKETS_AVAILABLE', purpose: 'ORDER_ACCESS', recipient: order.buyer.email,
        resourceId: order.id, expiresAt: runtime.now() + 86_400_000,
      });
    });
    processed++;
  }
  return processed;
}

export function createTickets(runtime: TicketingRuntime) {
  function summary(ticket: Ticket) {
    return ticketProgress(viewableTicket(runtime, ticket));
  }

  return {
    getOrderTickets(actor: Actor, orderId: string) {
      return ownedOrder(runtime, actor, orderId).ticketIds.map(id => {
        const ticket = viewableTicket(runtime, ticketFor(runtime, id));
        return {
          ...ticketProgress(ticket),
          orderId,
          ...(ticket.invitationId ? { invitationId: ticket.invitationId } : {}),
          ...(ticket.attendee ? { attendee: { firstName: ticket.attendee.firstName, lastName: ticket.attendee.lastName } } : {}),
        };
      });
    },
    getTicket(actor: Actor, ticketId: string) {
      const ticket = viewableTicket(runtime, ownedTicket(runtime, actor, ticketId));
      return { ...ticketView(ticket), ...(isBuyer(runtime, actor, ticket) ? { orderId: ticket.orderId } : {}) };
    },
    listTickets(actor: Actor) {
      return Array.from(runtime.store.tickets.values()).filter(ticket => canReadTicket(runtime, actor, ticket)).map(ticket => ({
        ...summary(ticket),
        ...(isBuyer(runtime, actor, ticket) ? { orderId: ticket.orderId } : {}),
      }));
    },
    assignAttendee(actor: Actor, ticketId: string, input: Attendee & { version: number }, key: string) {
      ownedTicket(runtime, actor, ticketId);
      const firstName = normalizedName(input.firstName);
      const lastName = normalizedName(input.lastName);
      idempotent(runtime, actor.sessionId, 'assign-attendee', key, { ticketId, ...input, firstName, lastName }, () => {
        const ticket = ownedTicket(runtime, actor, ticketId);
        changeableTicket(ticket, input.version);
        const participant = hasTicketGrant(runtime, actor, ticket);
        const oldInvitation = currentInvitation(runtime, ticket);
        if (oldInvitation) runtime.store.invitations.set(oldInvitation.id, { ...oldInvitation, status: 'REVOKED' });
        const { invitationId: _revoked, holderEmail, ...base } = ticket;
        const credential = runtime.token();
        const updated: Ticket = {
          ...base,
          version: ticket.version + 1,
          holderVersion: ticket.holderVersion + (participant ? 0 : 1),
          attendee: { firstName, lastName, ...attendeeFields(ticket, input.requiredFields) },
          ...(participant && holderEmail ? { holderEmail } : {}),
          credential,
        };
        runtime.store.scanCredentials.delete(runtime.hash(ticket.credential));
        runtime.store.scanCredentials.set(runtime.hash(credential), ticket.id);
        runtime.store.tickets.set(ticket.id, updated);
        sendReadyMail(runtime, ticket, updated);
        return ticket.id;
      });
      return summary(ownedTicket(runtime, actor, ticketId));
    },
    checkIn(actor: Actor, ticketId: string, input: { version: number; requiredFields?: Readonly<Record<string, string>> }, key: string) {
      ownedTicket(runtime, actor, ticketId);
      idempotent(runtime, actor.sessionId, 'check-in', key, { ticketId, ...input }, () => {
        const ticket = ownedTicket(runtime, actor, ticketId);
        changeableTicket(ticket, input.version);
        if (!ticket.policy.onlineCheckInRequired || !ticket.attendee) {
          throw conflict('CHECK_IN_UNAVAILABLE', 'Check-in-ul online nu este disponibil pentru acest bilet.');
        }
        const updated: Ticket = {
          ...ticket,
          version: ticket.version + 1,
          attendee: { ...ticket.attendee, ...attendeeFields(ticket, input.requiredFields ?? ticket.attendee.requiredFields) },
          checkedInOnline: true,
        };
        runtime.store.tickets.set(ticket.id, updated);
        sendReadyMail(runtime, ticket, updated);
        return ticket.id;
      });
      return summary(ownedTicket(runtime, actor, ticketId));
    },
    scan(eventId: string, input: { credential: string; scanId: string }): ScanResult {
      const key = tableKey(eventId, input.scanId);
      const fingerprint = runtime.hash(input.credential);
      return runtime.store.transact(() => {
        const previous = runtime.store.scans.get(key);
        if (previous) {
          if (previous.fingerprint !== fingerprint) {
            throw conflict('IDEMPOTENCY_CONFLICT', 'Scanarea a fost deja folosită pentru alt bilet.');
          }
          return previous.outcome as ScanResult;
        }
        const ticketId = runtime.store.scanCredentials.get(fingerprint);
        if (!ticketId) throw notFound();
        const ticket = ticketFor(runtime, ticketId);
        if (ticket.eventId !== eventId) throw notFound();
        const progress = ticketProgress(ticket);
        const accepted = progress.admissionStatus === 'READY';
        if (accepted) runtime.store.tickets.set(ticket.id, { ...ticket, scannedAt: runtime.now(), version: ticket.version + 1 });
        const result: ScanResult = {
          ticketId,
          status: progress.admissionStatus === 'READY' ? 'CHECKED_IN' : progress.admissionStatus,
          accepted,
        };
        runtime.store.scans.set(key, { fingerprint, outcome: result });
        return result;
      });
    },
    voidTicket(eventId: string, ticketId: string) {
      return runtime.store.transact(() => {
        const ticket = ticketFor(runtime, ticketId);
        if (ticket.eventId !== eventId) throw notFound();
        if (ticket.voided) return summary(ticket);
        const updated = { ...ticket, version: ticket.version + 1, voided: true };
        runtime.store.tickets.set(ticket.id, updated);
        return summary(updated);
      });
    },
  };
}
