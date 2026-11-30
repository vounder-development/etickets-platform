import { conflict, invalid, normalizedName } from '../../commerce/domain/ticketing.ts';
import { isAttendeeEditable, type Attendee, type Ticket } from '../domain/ticket.ts';

export type AttendeeUpdate = Attendee & { version: number };
export type OnlineCheckIn = { version: number; requiredFields?: Readonly<Record<string, string>> };

export function changeableTicket(ticket: Ticket, version?: number) {
  if (version !== undefined && ticket.version !== version) {
    throw conflict('TICKET_CHANGED', 'Biletul a fost deja modificat.');
  }
  if (!isAttendeeEditable(ticket)) throw conflict('TICKET_LOCKED', 'Datele biletului nu mai pot fi modificate.');
}

function attendeeFields(ticket: Ticket, fields: Attendee['requiredFields']) {
  const required = ticket.policy.requiredFields ?? [];
  const cleaned = Object.fromEntries(required.map(key => {
    const value = fields && Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 250) {
      throw invalid('Completează toate câmpurile cerute de eveniment.');
    }
    return [key, value.trim()];
  }));
  return required.length > 0 ? { requiredFields: cleaned } : {};
}

export function assignTicketAttendee(ticket: Ticket, input: AttendeeUpdate, credential: () => string, keepHolder = false): Ticket {
  changeableTicket(ticket, input.version);
  const { invitationId: _invitationId, pendingInvitation: _pendingInvitation, holderEmail, ...base } = ticket;
  return {
    ...base,
    version: ticket.version + 1,
    holderVersion: ticket.holderVersion + (keepHolder ? 0 : 1),
    attendee: { firstName: normalizedName(input.firstName), lastName: normalizedName(input.lastName), ...attendeeFields(ticket, input.requiredFields) },
    ...(keepHolder && holderEmail ? { holderEmail } : {}),
    credential: credential(),
  };
}

export function checkInTicket(ticket: Ticket, input: OnlineCheckIn): Ticket {
  changeableTicket(ticket, input.version);
  if (!ticket.policy.onlineCheckInRequired || !ticket.attendee) {
    throw conflict('CHECK_IN_UNAVAILABLE', 'Check-in-ul online nu este disponibil pentru acest bilet.');
  }
  return {
    ...ticket,
    version: ticket.version + 1,
    attendee: { ...ticket.attendee, ...attendeeFields(ticket, input.requiredFields ?? ticket.attendee.requiredFields) },
    checkedInOnline: true,
  };
}
