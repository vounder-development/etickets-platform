import { grantTicket, hasTicketGrant, ticketFor } from '../../fulfillment/application/tickets.ts';
import { attendeeSnapshot, changeableTicket, type AttendeeInvitation } from '../../fulfillment/application/attendee.ts';
import type { Ticket } from '../../fulfillment/domain/ticket.ts';
import { duringCooldown, sendResourceLink } from '../../communications/application/mail.ts';
import { conflict, notFound, normalizedEmail, TicketingError, type Actor } from '../domain/ticketing.ts';
import { ownedOrder } from './orders.ts';
import { idempotent, tableKey, type ResourceProof, type TicketingRuntime } from './store.ts';

const ACCEPTED = { accepted: true } as const;
const ACCESS_LINK_MS = 1_800_000;
const INVITATION_MS = 172_800_000;

type OrderClaim = { mode: 'VIEW'; token: string } | { mode: 'ATTACH'; token?: string; orderId?: string };

function validProof(runtime: TicketingRuntime, purpose: ResourceProof['purpose'], token: string) {
  const hash = runtime.hash(token);
  const proof = runtime.store.proofs.get(hash);
  if (proof?.purpose !== purpose || proof.consumed || proof.expiresAt <= runtime.now()) throw notFound();
  return { hash, proof };
}

function consumeProof(runtime: TicketingRuntime, hash: string, proof: ResourceProof) {
  runtime.store.proofs.set(hash, { ...proof, consumed: true });
}

function invitationOwner(runtime: TicketingRuntime, actor: Actor, ticketId: string) {
  const ticket = ticketFor(runtime, ticketId);
  ownedOrder(runtime, actor, ticket.orderId);
  return ticket;
}

function sendOrderAccess(runtime: TicketingRuntime, orderId: string, email: string) {
  sendResourceLink(runtime, {
    kind: 'ORDER_ACCESS', purpose: 'ORDER_ACCESS', recipient: email, resourceId: orderId,
    expiresAt: runtime.now() + ACCESS_LINK_MS,
  });
}

export function createAccess(runtime: TicketingRuntime) {
  return {
    requestOrderLink(input: { email: string; orderReference: string }) {
      const email = normalizedEmail(input.email);
      const reference = input.orderReference.trim();
      const orderId = runtime.store.orderReferences.get(reference.toUpperCase()) ?? reference;
      const order = runtime.store.orders.get(orderId);
      if (order?.buyer.email === email) {
        runtime.store.transact(() => {
          if (!duringCooldown(runtime, tableKey('request-order-link', orderId, email))) {
            sendOrderAccess(runtime, orderId, email);
          }
        });
      }
      return ACCEPTED;
    },
    claimOrder(actor: Actor, input: OrderClaim, key: string) {
      const orderId = idempotent(runtime, actor.sessionId, 'claim-order', key, input, () => {
        const credential = input.token ? validProof(runtime, 'ORDER_ACCESS', input.token) : undefined;
        const id = credential?.proof.resourceId ?? (input.mode === 'ATTACH' ? input.orderId : undefined);
        if (!id) throw notFound();
        if (input.mode === 'ATTACH' && input.orderId !== undefined && input.orderId !== id) throw notFound();
        const order = credential ? runtime.store.orders.get(id) : ownedOrder(runtime, actor, id);
        if (!order || (credential && order.buyer.email !== credential.proof.email)) throw notFound();
        if (input.mode === 'ATTACH') {
          if (!actor.customerId || actor.verifiedEmail?.toLowerCase() !== order.buyer.email) throw notFound();
          if (order.customerId && order.customerId !== actor.customerId) {
            throw conflict('ORDER_ALREADY_CLAIMED', 'Comanda este deja asociată unui cont.');
          }
          runtime.store.orders.set(id, { ...order, customerId: actor.customerId });
        }
        runtime.store.orderGrants.set(tableKey(actor.sessionId, id), true);
        if (credential) consumeProof(runtime, credential.hash, credential.proof);
        return id;
      });
      ownedOrder(runtime, actor, orderId);
      return { orderId };
    },
    invite(actor: Actor, ticketId: string, input: AttendeeInvitation, key: string) {
      const owned = invitationOwner(runtime, actor, ticketId);
      const email = normalizedEmail(input.email);
      const attendee = input.attendee ? attendeeSnapshot(owned, { ...input.attendee, email }) : undefined;
      return idempotent(runtime, actor.sessionId, 'invite', key, { ticketId, email, version: input.version, ...(attendee ? { attendee } : {}) }, () => {
        const ticket = invitationOwner(runtime, actor, ticketId);
        changeableTicket(ticket, input.version);
        if (ticket.attendee || ticket.holderEmail) throw conflict('TICKET_ASSIGNED', 'Biletul are deja un participant.');
        const previous = ticket.invitationId ? runtime.store.invitations.get(ticket.invitationId) : undefined;
        if (previous?.status === 'PENDING') {
          runtime.store.invitations.set(previous.id, { ...previous, status: 'REVOKED' });
        }
        const invitationId = runtime.id();
        const createdAt = runtime.now();
        const expiresAt = createdAt + INVITATION_MS;
        const tokenHash = sendResourceLink(runtime, {
          kind: 'TICKET_INVITATION', purpose: 'TICKET_INVITATION', recipient: email,
          resourceId: invitationId, expiresAt,
        });
        runtime.store.invitations.set(invitationId, { id: invitationId, ticketId, tokenHash, email, expiresAt, status: 'PENDING' });
        runtime.store.tickets.set(ticketId, { ...ticket, invitationId, version: ticket.version + 1,
          pendingInvitation: { id: invitationId, email, createdAt, expiresAt, ...(attendee ? { attendee } : {}) } });
        return { invitationId };
      });
    },
    revokeInvitation(actor: Actor, ticketId: string, invitationId: string, key: string) {
      invitationOwner(runtime, actor, ticketId);
      return idempotent(runtime, actor.sessionId, 'revoke-invitation', key, { ticketId, invitationId }, () => {
        const ticket = invitationOwner(runtime, actor, ticketId);
        const invitation = runtime.store.invitations.get(invitationId);
        if (!invitation || invitation.ticketId !== ticketId) throw notFound();
        if (invitation.status === 'REVOKED') return ACCEPTED;
        if (invitation.status !== 'PENDING' || ticket.invitationId !== invitation.id) {
          throw conflict('INVITATION_CHANGED', 'Invitația nu mai este disponibilă pentru revocare.');
        }
        changeableTicket(ticket);
        const { invitationId: _revoked, pendingInvitation: _pendingInvitation, ...remaining } = ticket;
        runtime.store.invitations.set(invitationId, { ...invitation, status: 'REVOKED' });
        runtime.store.tickets.set(ticketId, { ...remaining, version: ticket.version + 1 });
        return ACCEPTED;
      });
    },
    claimInvitation(actor: Actor, token: string, key: string) {
      const ticketId = idempotent(runtime, actor.sessionId, 'claim-invitation', key, token, () => {
        const { hash, proof } = validProof(runtime, 'TICKET_INVITATION', token);
        const invitation = runtime.store.invitations.get(proof.resourceId);
        if (!invitation || invitation.tokenHash !== hash || invitation.status !== 'PENDING'
          || invitation.expiresAt <= runtime.now()) throw notFound();
        const ticket = ticketFor(runtime, invitation.ticketId);
        if (ticket.invitationId !== invitation.id || ticket.attendee || ticket.holderEmail) throw notFound();
        if (actor.customerId && actor.verifiedEmail?.toLowerCase() !== invitation.email) throw notFound();
        changeableTicket(ticket);
        const { invitationId: _claimed, pendingInvitation, ...remaining } = ticket;
        const credential = runtime.token();
        const updated: Ticket = {
          ...remaining,
          version: ticket.version + 1,
          holderVersion: ticket.holderVersion + 1,
          holderEmail: invitation.email,
          credential,
          ...(pendingInvitation?.attendee ? { attendee: pendingInvitation.attendee } : {}),
        };
        runtime.store.scanCredentials.delete(runtime.hash(ticket.credential));
        runtime.store.scanCredentials.set(runtime.hash(credential), ticket.id);
        runtime.store.tickets.set(ticket.id, updated);
        runtime.store.invitations.set(invitation.id, { ...invitation, status: 'ACCEPTED' });
        grantTicket(runtime, actor, updated, invitation.email);
        consumeProof(runtime, hash, proof);
        return ticket.id;
      });
      if (!hasTicketGrant(runtime, actor, ticketFor(runtime, ticketId))) throw notFound();
      return { ticketId };
    },
    requestTicketLink(input: { email: string; ticketReference: string }) {
      const email = normalizedEmail(input.email);
      const ticket = runtime.store.tickets.get(input.ticketReference);
      if (ticket?.holderEmail === email && ticket.attendee && !ticket.voided) {
        runtime.store.transact(() => {
          if (!duringCooldown(runtime, tableKey('request-ticket-link', ticket.id, email))) {
            sendResourceLink(runtime, {
              kind: 'TICKET_ACCESS', purpose: 'TICKET_ACCESS', recipient: email, resourceId: ticket.id,
              expiresAt: runtime.now() + ACCESS_LINK_MS, holderVersion: ticket.holderVersion,
            });
          }
        });
      }
      return ACCEPTED;
    },
    claimTicketAccess(actor: Actor, token: string, key: string) {
      const ticketId = idempotent(runtime, actor.sessionId, 'claim-ticket-access', key, token, () => {
        const { hash, proof } = validProof(runtime, 'TICKET_ACCESS', token);
        const ticket = ticketFor(runtime, proof.resourceId);
        if (ticket.holderVersion !== proof.holderVersion || ticket.holderEmail !== proof.email || ticket.voided) throw notFound();
        if (actor.customerId && actor.verifiedEmail?.toLowerCase() !== proof.email) throw notFound();
        grantTicket(runtime, actor, ticket, proof.email);
        consumeProof(runtime, hash, proof);
        return ticket.id;
      });
      if (!hasTicketGrant(runtime, actor, ticketFor(runtime, ticketId))) throw notFound();
      return { ticketId };
    },
    resendOrder(actor: Actor, orderId: string, key: string) {
      ownedOrder(runtime, actor, orderId);
      return idempotent(runtime, actor.sessionId, 'resend-order', key, { orderId }, () => {
        const order = ownedOrder(runtime, actor, orderId);
        if (duringCooldown(runtime, tableKey('resend-order', orderId))) {
          throw new TicketingError(429, 'RATE_LIMITED', 'Poți retrimite mesajul după un minut.', true);
        }
        sendOrderAccess(runtime, order.id, order.buyer.email);
        return ACCEPTED;
      });
    },
  };
}
