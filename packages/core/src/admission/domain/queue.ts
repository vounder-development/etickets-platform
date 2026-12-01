export type QueueState = 'WAITING' | 'ADMITTED' | 'SOLD_OUT' | 'CLOSED' | 'PAUSED' | 'EXPIRED';

export type QueueEntry = Readonly<{
  eventId: string;
  saleId: string;
  sessionId: string;
  joinedAt: number;
  ordinal: number;
  permitExpiresAt?: number;
  consumed: boolean;
  reservationId?: string;
}>;

export type QueueStatus = Readonly<{
  state: QueueState;
  saleId: string;
  nextPollMs: number;
  positionEstimate?: number;
  etaRange?: { minSeconds: number; maxSeconds: number };
  permitExpiresAt?: string;
  reservationId?: string;
}>;

export type AdmissionBatch = Readonly<{ issuedAt: number; permits: number }>;
export const admissionTickWindowMs = 60_000;
export const batchAdmissionWindowMs = 5000;
export const admissionActivityWindowMs = 5 * admissionTickWindowMs;
