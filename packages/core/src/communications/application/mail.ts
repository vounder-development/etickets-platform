import type { ResourceProof, TicketingRuntime } from '../../commerce/application/store.ts';
import type { MailKind } from '../domain/message.ts';

export function sendMail(
  runtime: TicketingRuntime,
  kind: MailKind,
  recipient: string,
  resourceId: string,
  details: { token: string; path: string } | undefined = undefined,
): void {
  const id = runtime.id();
  runtime.store.mail.set(id, {
    id,
    kind,
    recipient,
    resourceId,
    createdAt: new Date(runtime.now()).toISOString(),
    ...details,
  });
}

export function duringCooldown(runtime: TicketingRuntime, key: string): boolean {
  const now = runtime.now();
  const previous = runtime.store.cooldowns.get(key);
  if (previous !== undefined && previous > now) return true;
  runtime.store.cooldowns.set(key, now + 60_000);
  return false;
}

export function sendResourceLink(
  runtime: TicketingRuntime,
  input: {
    kind: MailKind;
    purpose: ResourceProof['purpose'];
    recipient: string;
    resourceId: string;
    expiresAt: number;
    holderVersion?: number;
  },
) {
  const path = {
    ORDER_ACCESS: '/order-access/',
    TICKET_INVITATION: '/ticket-invitation/',
    TICKET_ACCESS: '/ticket-access/',
  }[input.purpose];
  const token = runtime.token();
  const tokenHash = runtime.hash(token);
  runtime.store.proofs.set(tokenHash, {
    purpose: input.purpose,
    resourceId: input.resourceId,
    email: input.recipient,
    expiresAt: input.expiresAt,
    ...(input.holderVersion !== undefined ? { holderVersion: input.holderVersion } : {}),
  });
  sendMail(runtime, input.kind, input.recipient, input.resourceId, { token, path });
  return tokenHash;
}
