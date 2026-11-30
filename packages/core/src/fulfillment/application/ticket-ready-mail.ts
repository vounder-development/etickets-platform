import { createHash } from 'node:crypto';
import type { AccessMail } from '../../communications/domain/access-mail.ts';
import { ticketProgress, type Ticket } from '../domain/ticket.ts';

export function ticketReadyMail(current: Ticket, next: Ticket, now: number): AccessMail | undefined {
  if (!next.holderEmail || ticketProgress(next).admissionStatus !== 'READY') return;
  if (current.holderEmail === next.holderEmail && current.holderVersion === next.holderVersion &&
      ticketProgress(current).admissionStatus === 'READY') return;
  const id = createHash('sha256').update(JSON.stringify(['ticket-ready', next.id, next.holderVersion])).digest('hex');
  return { id, purpose: 'TICKET_ACCESS', resourceId: next.id, recipient: next.holderEmail, reference: next.id,
    createdAt: now, expiresAt: now + 86_400_000, holderVersion: next.holderVersion, ticketReady: true };
}
