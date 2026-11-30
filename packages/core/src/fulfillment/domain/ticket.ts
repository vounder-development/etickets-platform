export type Attendee = Readonly<{
  firstName: string;
  lastName: string;
  requiredFields?: Readonly<Record<string, string>>;
}>;

type TicketPolicy = Readonly<{
  assignmentRequired: boolean;
  onlineCheckInRequired: boolean;
  requiredFields?: readonly string[];
}>;

export type Ticket = Readonly<{
  id: string;
  orderId: string;
  index: number;
  eventId: string;
  eventTitle: string;
  accessType: string;
  policy: TicketPolicy;
  version: number;
  holderVersion: number;
  attendee?: Attendee;
  holderEmail?: string;
  invitationId?: string;
  pendingInvitation?: Readonly<{ id: string; email: string; createdAt: number; expiresAt: number }>;
  checkedInOnline: boolean;
  scannedAt?: number;
  voided: boolean;
  credential: string;
}>;

export type Invitation = Readonly<{
  id: string;
  ticketId: string;
  tokenHash: string;
  email: string;
  expiresAt: number;
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED';
}>;

export type ScanResult = Readonly<{ ticketId: string; status: 'CHECKED_IN' | 'VOID' | 'ACTION_REQUIRED'; accepted: boolean }>;

export function isAttendeeEditable(ticket: Ticket) {
  return !ticket.voided && ticket.scannedAt === undefined && !ticket.checkedInOnline;
}

export function ticketProgress(ticket: Ticket) {
  const assignmentStatus = ticket.attendee ? 'ASSIGNED' : ticket.invitationId ? 'INVITED' : 'PENDING';
  const onlineCheckIn = !ticket.policy.onlineCheckInRequired ? 'NOT_REQUIRED'
    : ticket.checkedInOnline ? 'COMPLETED' : 'REQUIRED';
  const needsAttendee = (ticket.policy.assignmentRequired || ticket.policy.onlineCheckInRequired) && !ticket.attendee;
  const admissionStatus = ticket.voided ? 'VOID' : ticket.scannedAt !== undefined ? 'CHECKED_IN'
    : needsAttendee || onlineCheckIn === 'REQUIRED' ? 'ACTION_REQUIRED' : 'READY';
  const nextAction = admissionStatus === 'READY' ? 'VIEW_TICKET' : admissionStatus !== 'ACTION_REQUIRED' ? 'NONE'
    : needsAttendee ? 'ASSIGN_ATTENDEE' : 'CHECK_IN';
  return {
    ticketId: ticket.id,
    ticketReference: ticket.id,
    eventId: ticket.eventId,
    eventTitle: ticket.eventTitle,
    accessType: ticket.accessType,
    version: ticket.version,
    assignmentStatus,
    onlineCheckIn,
    admissionStatus,
    nextAction,
  } as const;
}

export function ticketSummary(ticket: Ticket, now = Date.now()) {
  const invitation = ticket.pendingInvitation;
  const pending = invitation && invitation.expiresAt > now ? invitation : undefined;
  const visible = invitation && !pending ? { ...ticket, invitationId: undefined } : ticket;
  return {
    ...ticketProgress(visible),
    attendeeEditable: isAttendeeEditable(ticket),
    inviteAllowed: isAttendeeEditable(ticket) && !ticket.attendee && !ticket.holderEmail && !visible.invitationId,
    ...(ticket.holderEmail ? { invitationClaimed: true as const } : {}),
    ...(pending ? {
      invitationId: pending.id,
      invitationEmail: pending.email.replace(/^(.).*(@.*)$/u, '$1•••$2'),
      invitationExpiresAt: new Date(pending.expiresAt).toISOString(),
    } : {}),
    ...(ticket.policy.requiredFields?.length ? { requiredAttendeeFields: ticket.policy.requiredFields } : {}),
    ...(ticket.attendee ? { attendee: ticket.attendee } : {}),
  };
}

export function ticketView(ticket: Ticket, now?: number) {
  const summary = ticketSummary(ticket, now);
  return {
    ...summary,
    ...(summary.admissionStatus === 'READY' ? { qrCredential: ticket.credential } : {}),
  };
}
