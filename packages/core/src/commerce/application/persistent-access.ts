import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AccessMail, AccessPurpose } from '../../communications/domain/access-mail.ts';
import { attendeeSnapshot, changeableTicket, type AttendeeInvitation } from '../../fulfillment/application/attendee.ts';
import { ticketReadyMail } from '../../fulfillment/application/ticket-ready-mail.ts';
import type { Attendee, Ticket } from '../../fulfillment/domain/ticket.ts';
import { conflict, normalizedEmail, notFound, TicketingError, type Actor } from '../domain/ticketing.ts';
import type { PersistentOrder } from './persistent-orders.ts';

export type AccessProof = Pick<AccessMail, 'purpose' | 'resourceId' | 'recipient' | 'expiresAt' | 'invitationId' | 'holderVersion'>;
export type AccessGrant = { scope: string; kind: 'ORDER' | 'TICKET'; resourceId: string; expiresAt: number; holderVersion?: number };
export type GuestRotation = { previousHash: string; nextHash: string; sessionId: string; expiresAt: number };
type AccessIntent = { sessionId: string; proofHash: string; expiresAt: number };
type TicketChange = { current: Ticket; next: Ticket };
export interface PurchaseAccessStore {
  readOrder(id: string): Promise<PersistentOrder | undefined>;
  readTicket(id: string): Promise<Ticket | undefined>;
  readProof(hash: string): Promise<AccessProof | undefined>;
  readGrant(scope: string, kind: AccessGrant['kind'], resourceId: string): Promise<AccessGrant | undefined>;
  listGrants(scope: string, kind: AccessGrant['kind']): Promise<AccessGrant[]>;
  readIntent(id: string): Promise<AccessIntent | undefined>;
  saveIntent(id: string, intent: AccessIntent): Promise<void>;
  enqueue(mail: AccessMail, cooldown: string): Promise<boolean>;
  throttled(cooldown: string, now: number): Promise<boolean>;
  changeTicket(change: TicketChange, mail?: AccessMail): Promise<boolean>;
  redeem(input: { now: number; proofHash?: string; rotation: GuestRotation; grants: AccessGrant[];
    change?: TicketChange; mail?: AccessMail; ticketGuard?: Ticket; attach?: { order: PersistentOrder; customerId: string } }): Promise<boolean>;
}

export const accessHash = (value: string) => createHash('sha256').update(value).digest('hex');
const guestScope = (sessionId: string) => 'GUEST#' + sessionId;
const accountScope = (id: string) => 'ACCOUNT#' + id;
const minute = 60_000;
const linkAge = 30 * minute;
const invitationAge = 2 * 24 * 60 * minute;
const changed = () => conflict('TICKET_CHANGED', 'Biletul a fost deja modificat.');
const accepted = { accepted: true } as const;
const attendeeSignature = (attendee?: Attendee) => attendee
  ? JSON.stringify([attendee.firstName, attendee.lastName, attendee.email, Object.entries(attendee.requiredFields ?? {}).sort()])
  : '';

export function createPurchaseAccess(store: PurchaseAccessStore, {
  clock, ownTicket, ownOrder,
}: { clock: () => number; ownTicket: (actor: Actor, id: string) => Promise<Ticket>;
  ownOrder: (actor: Actor, id: string) => Promise<unknown> }) {
  async function byReference(reference: string) {
    const match = /^EPS-([a-f\d]{8})([a-f\d]{4})([a-f\d]{4})([a-f\d]{4})([a-f\d]{12})$/iu.exec(reference);
    const id = match ? match.slice(1).join('-').toLowerCase() : reference;
    const order = await store.readOrder(id);
    return order && (order.reference.toUpperCase() === reference.toUpperCase() || order.id === reference) ? order : undefined;
  }

  async function enqueue(purpose: 'ORDER_ACCESS' | 'TICKET_ACCESS', resourceId: string, reference: string,
    recipient: string, holderVersion?: number) {
    const now = clock();
    return store.enqueue({ id: randomUUID(), purpose, resourceId, reference, recipient, createdAt: now, expiresAt: now + linkAge,
      ...(holderVersion === undefined ? {} : { holderVersion }) }, accessHash(JSON.stringify([purpose, resourceId, recipient])));
  }

  async function scopeOrder(actor: Actor, orderId: string): Promise<Actor> {
    const guest = await store.readGrant(guestScope(actor.sessionId), 'ORDER', orderId);
    if (guest && guest.expiresAt > clock()) return { ...actor, orderGrant: orderId };
    const account = actor.customerId ? await store.readGrant(accountScope(actor.customerId), 'ORDER', orderId) : undefined;
    return account && account.expiresAt > clock() ? { ...actor, orderGrant: orderId } : actor;
  }

  async function scopeTicket(actor: Actor, ticketId: string, buyerOnly = false): Promise<Actor> {
    const ticket = await store.readTicket(ticketId);
    if (!ticket) return actor;
    const buyer = await scopeOrder(actor, ticket.orderId);
    if (buyerOnly || !ticket.holderEmail) return buyer;
    const matches = (grant: AccessGrant | undefined) => grant?.holderVersion === ticket.holderVersion && grant.expiresAt > clock();
    const guest = await store.readGrant(guestScope(actor.sessionId), 'TICKET', ticketId);
    const account = actor.customerId && actor.verifiedEmail === ticket.holderEmail
      ? await store.readGrant(accountScope(actor.customerId), 'TICKET', ticketId) : undefined;
    return matches(guest) || matches(account) ? { ...buyer, ticketGrant: { ticketId, holderVersion: ticket.holderVersion } } : buyer;
  }

  async function activeProof(actor: Actor, purpose: AccessPurpose, input: { token?: string; intent?: string }) {
    const intent = input.intent ? await store.readIntent(input.intent) : undefined;
    const hash = input.token ? accessHash(input.token)
      : intent?.sessionId === actor.sessionId && intent.expiresAt > clock() ? intent.proofHash : undefined;
    const proof = hash ? await store.readProof(hash) : undefined;
    if (!hash || !proof || proof.purpose !== purpose || proof.expiresAt <= clock()) throw notFound();
    return { hash, proof };
  }

  async function accountResources(actor: Actor, kind: AccessGrant['kind']) {
    if (!actor.customerId) return [];
    return (await store.listGrants(accountScope(actor.customerId), kind)).filter(grant => grant.expiresAt > clock())
      .map(grant => grant.resourceId);
  }

  return {
    scopeOrder, scopeTicket,
    accountTickets: (actor: Actor) => accountResources(actor, 'TICKET'),
    accountOrders: (actor: Actor) => accountResources(actor, 'ORDER'),
    async requestOrder(input: { email: string; orderReference: string }) {
      const order = await byReference(input.orderReference);
      if (order?.buyer.email === input.email) await enqueue('ORDER_ACCESS', order.id, order.reference, order.buyer.email);
      return accepted;
    },
    async resendOrder(actor: Actor, orderId: string) {
      await ownOrder(await scopeOrder(actor, orderId), orderId);
      const order = await store.readOrder(orderId);
      if (!order) throw notFound();
      if (!await enqueue('ORDER_ACCESS', order.id, order.reference, order.buyer.email)) {
        throw new TicketingError(429, 'RATE_LIMITED', 'Poți retrimite mesajul după un minut.', true);
      }
      return accepted;
    },
    async requestTicket(input: { email: string; ticketReference: string }) {
      const ticket = await store.readTicket(input.ticketReference);
      if (ticket?.holderEmail === input.email && !ticket.voided) {
        await enqueue('TICKET_ACCESS', ticket.id, ticket.id, ticket.holderEmail, ticket.holderVersion);
      }
      return accepted;
    },
    async invite(actor: Actor, ticketId: string, input: AttendeeInvitation, key: string) {
      const ticket = await ownTicket(await scopeTicket(actor, ticketId, true), ticketId);
      const id = accessHash(JSON.stringify([actor.sessionId, ticketId, key])).slice(0, 40);
      const email = normalizedEmail(input.email);
      const attendee = input.attendee ? attendeeSnapshot(ticket, { ...input.attendee, email }) : undefined;
      const signature = attendeeSignature(attendee);
      const replayed = (pending?: Ticket['pendingInvitation']) => {
        if (pending?.id !== id) return false;
        if (pending.email !== email || attendeeSignature(pending.attendee) !== signature) {
          throw conflict('IDEMPOTENCY_CONFLICT', 'Cheia a fost folosită cu alte date.');
        }
        return true;
      };
      if (replayed(ticket.pendingInvitation)) return { invitationId: id };
      changeableTicket(ticket, input.version);
      const now = clock();
      if (ticket.attendee || ticket.holderEmail || (ticket.pendingInvitation && ticket.pendingInvitation.expiresAt > now)) {
        throw conflict('TICKET_ASSIGNED', 'Biletul are deja un participant sau o invitație activă.');
      }
      const pendingInvitation = { id, email, createdAt: now, expiresAt: now + invitationAge, ...(attendee ? { attendee } : {}) };
      const mail: AccessMail = { id, purpose: 'TICKET_INVITATION', resourceId: ticketId, reference: ticketId,
        recipient: email, createdAt: now, expiresAt: pendingInvitation.expiresAt, invitationId: id };
      const updated = await store.changeTicket({ current: ticket, next: { ...ticket, pendingInvitation, invitationId: id, version: ticket.version + 1 } }, mail);
      if (!updated && !replayed((await store.readTicket(ticketId))?.pendingInvitation)) {
        if (await store.throttled('INVITE#' + ticketId, now)) {
          throw new TicketingError(429, 'RATE_LIMITED', 'Poți trimite o altă invitație pentru acest bilet după un minut.', true);
        }
        throw changed();
      }
      return { invitationId: id };
    },
    async revoke(actor: Actor, ticketId: string, invitationId: string) {
      const ticket = await ownTicket(await scopeTicket(actor, ticketId, true), ticketId);
      if (ticket.pendingInvitation?.id !== invitationId) throw changed();
      changeableTicket(ticket);
      const { pendingInvitation: _pending, invitationId: _id, ...remaining } = ticket;
      if (!await store.changeTicket({ current: ticket, next: { ...remaining, version: ticket.version + 1 } })) throw changed();
      return accepted;
    },
    async prepare(actor: Actor, purpose: AccessPurpose, token: string) {
      const { hash, proof } = await activeProof(actor, purpose, { token });
      const id = randomUUID();
      await store.saveIntent(id, { sessionId: actor.sessionId, proofHash: hash, expiresAt: Math.min(proof.expiresAt, clock() + 10 * minute) });
      return { intent: id };
    },
    async claimOrder(actor: Actor, input: { mode: 'VIEW' | 'ATTACH'; token?: string; intent?: string; orderId?: string }, rotation: GuestRotation) {
      const claim = input.token || input.intent ? await activeProof(actor, 'ORDER_ACCESS', input) : undefined;
      const id = claim?.proof.resourceId ?? input.orderId;
      if (!id || (input.orderId && input.orderId !== id)) throw notFound();
      if (!claim) {
        if (input.mode !== 'ATTACH') throw notFound();
        await ownOrder(await scopeOrder(actor, id), id);
      }
      const order = await store.readOrder(id);
      if (!order || (claim && order.buyer.email !== claim.proof.recipient)) throw notFound();
      const customerId = input.mode === 'ATTACH' && actor.verifiedEmail === order.buyer.email ? actor.customerId : undefined;
      if (input.mode === 'ATTACH' && !customerId) throw notFound();
      if (customerId && order.customerId && order.customerId !== customerId) {
        throw conflict('ORDER_ALREADY_CLAIMED', 'Comanda este deja asociată unui cont.');
      }
      const grant = { kind: 'ORDER' as const, resourceId: id, expiresAt: rotation.expiresAt };
      if (!await store.redeem({ now: clock(), proofHash: claim?.hash, rotation,
        grants: [{ ...grant, scope: guestScope(actor.sessionId) },
          ...(customerId ? [{ ...grant, scope: accountScope(customerId) }] : [])],
        ...(customerId && order.customerId !== customerId ? { attach: { order, customerId } } : {}) })) throw notFound();
      return { orderId: id };
    },
    async claimTicket(actor: Actor, purpose: 'TICKET_INVITATION' | 'TICKET_ACCESS', input: { token?: string; intent?: string }, rotation: GuestRotation) {
      const { hash, proof } = await activeProof(actor, purpose, input);
      if (actor.customerId && actor.verifiedEmail !== proof.recipient) throw notFound();
      const ticket = await store.readTicket(proof.resourceId);
      if (!ticket || ticket.voided) throw notFound();
      let change: TicketChange | undefined;
      const now = clock();
      if (purpose === 'TICKET_INVITATION') {
        const invitation = ticket.pendingInvitation;
        if (!invitation || invitation.id !== proof.invitationId || invitation.email !== proof.recipient || invitation.expiresAt <= now ||
          ticket.attendee || ticket.holderEmail) throw notFound();
        changeableTicket(ticket);
        const { pendingInvitation: _pending, invitationId: _id, ...remaining } = ticket;
        change = { current: ticket, next: { ...remaining, holderEmail: invitation.email, holderVersion: ticket.holderVersion + 1,
          version: ticket.version + 1, credential: `EPS-${randomBytes(32).toString('base64url')}`,
          ...(invitation.attendee ? { attendee: invitation.attendee } : {}) } };
      } else if (ticket.holderEmail !== proof.recipient || ticket.holderVersion !== proof.holderVersion) throw notFound();
      const grant = { kind: 'TICKET' as const, resourceId: ticket.id, holderVersion: change?.next.holderVersion ?? ticket.holderVersion,
        expiresAt: rotation.expiresAt };
      if (!await store.redeem({ now, proofHash: hash, rotation, change, ...(change ? {} : { ticketGuard: ticket }),
        mail: change ? ticketReadyMail(change.current, change.next, now) : undefined,
        grants: [{ ...grant, scope: guestScope(actor.sessionId) },
          ...(actor.customerId ? [{ ...grant, scope: accountScope(actor.customerId) }] : [])] })) throw notFound();
      return { ticketId: ticket.id };
    },
  };
}
