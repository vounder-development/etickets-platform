export type AccessPurpose = 'ORDER_ACCESS' | 'TICKET_ACCESS' | 'TICKET_INVITATION';

export type AccessMail = Readonly<{
  id: string;
  purpose: AccessPurpose;
  resourceId: string;
  recipient: string;
  reference: string;
  createdAt: number;
  expiresAt: number;
  invitationId?: string;
  holderVersion?: number;
  confirmation?: true;
  confirmationAction?: 'ASSIGN_ATTENDEE' | 'CHECK_IN' | 'VIEW_TICKETS';
  ticketReady?: true;
}>;

export const accessPaths: Record<AccessPurpose, string> = {
  ORDER_ACCESS: '/order-access/',
  TICKET_ACCESS: '/ticket-access/',
  TICKET_INVITATION: '/ticket-invitation/',
};
