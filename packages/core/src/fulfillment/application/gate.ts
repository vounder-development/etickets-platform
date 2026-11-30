import { createHash } from 'node:crypto';
import { conflict, notFound, TicketingError } from '../../commerce/domain/ticketing.ts';
import { ticketProgress, type ScanResult, type Ticket } from '../domain/ticket.ts';

export type GateScan = { credential: string; scanId: string };
export type GateScanKey = { eventId: string; scanId: string; operatorId: string; requestKey: string };
export type GateReceipt = { fingerprint: string; scanId: string; result: ScanResult };

export type GateStore = {
  scope(eventId: string, operatorId: string): Promise<string | undefined>;
  readReceipts(key: GateScanKey): Promise<GateReceipt[]>;
  findTicket(fingerprint: string): Promise<Ticket | undefined>;
  record(scan: { key: GateScanKey; scope: string; receipt: GateReceipt; ticket: Ticket; now: number }): Promise<boolean>;
};

export const credentialFingerprint = (credential: string) => createHash('sha256').update(credential).digest('hex');

export function createGateScanner(store: GateStore, clock: () => number) {
  return async (operatorId: string, eventId: string, input: GateScan, requestKey: string): Promise<ScanResult> => {
    const fingerprint = credentialFingerprint(input.credential);
    const key = { eventId, operatorId, scanId: input.scanId, requestKey };
    for (let attempt = 0; attempt < 5; attempt++) {
      const scope = await store.scope(eventId, operatorId);
      if (!scope) {
        throw new TicketingError(403, 'FORBIDDEN', 'Contul nu are acces la scanarea acestui eveniment.');
      }
      const receipts = await store.readReceipts(key);
      if (receipts.some(saved => saved.fingerprint !== fingerprint || saved.scanId !== input.scanId)) {
        throw conflict('IDEMPOTENCY_CONFLICT', 'Scanarea a fost deja folosită cu alte date.');
      }
      if (receipts[0]) return receipts[0].result;
      const ticket = await store.findTicket(fingerprint);
      if (!ticket || ticket.eventId !== eventId || credentialFingerprint(ticket.credential) !== fingerprint) throw notFound();
      const { admissionStatus } = ticketProgress(ticket);
      const accepted = admissionStatus === 'READY';
      const result: ScanResult = { ticketId: ticket.id, accepted, status: accepted ? 'CHECKED_IN' : admissionStatus };
      if (await store.record({ key, scope, receipt: { fingerprint, scanId: input.scanId, result }, ticket, now: clock() })) return result;
    }
    throw conflict('TICKET_CHANGED', 'Biletul s-a modificat. Reîncearcă scanarea.', true);
  };
}
