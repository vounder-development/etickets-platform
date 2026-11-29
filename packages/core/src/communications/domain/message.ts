export type MailKind = 'ORDER_CONFIRMATION' | 'ORDER_ACCESS' | 'TICKET_INVITATION'
  | 'TICKETS_AVAILABLE' | 'TICKET_ACCESS' | 'TICKET_READY' | 'REFUND_UPDATE';

export type MailMessage = Readonly<{
  id: string;
  kind: MailKind;
  recipient: string;
  resourceId: string;
  createdAt: string;
  token?: string;
  path?: string;
}>;
