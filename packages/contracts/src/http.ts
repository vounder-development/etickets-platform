import * as z from 'zod';

const text = z.string().trim().min(1).max(250);
const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const instant = z.iso.datetime({ offset: true });
const date = z.union([z.iso.date(), instant]);
const emailAddress = z.email().max(254);
const email = emailAddress.transform(value => value.toLowerCase());
const version = z.number().int().positive();
const quantity = z.number().int().min(1).max(8);
const discoveryQuantity = z.number().int().min(1).max(12);
const money = z.number().int().nonnegative().max(10_000_000);
const type = z.enum(['FESTIVAL', 'CONCERT', 'SHOW', 'SPORT', 'EXPERIENCE']);
const accessType = z.enum(['STANDARD', 'GOLDEN', 'VIP', 'DAY']);
const saleState = z.enum(['OPEN', 'QUEUED', 'CLOSED', 'PAUSED', 'SCHEDULED', 'SOLD_OUT']);
const policy = z.strictObject({ assignmentRequired: z.boolean(), onlineCheckInRequired: z.boolean(), requiredFields: z.array(id).optional() });
const offer = z.strictObject({
  offerId: id, version, name: text, accessType, unitPriceMinor: money, maxQuantity: quantity,
  description: z.string().max(1500)
});
const event = z.strictObject({
  eventId: id, slug: id, name: text, type, city: text, venue: text, startAt: instant, endAt: instant,
  timeZone: text, datePrecision: z.literal('DAY').optional(), image: z.string().max(500).regex(/^(?:\/assets\/[\w.-]+)?$/),
  officialUrl: z.url({ protocol: /^https$/ }).max(2048).optional(), genres: z.array(text).max(20),
  saleId: id, saleState, saleOpensAt: instant.optional(), policy,
  lineup: z.array(text).max(150), schedule: z.array(z.strictObject({ artist: text, stage: text, startsAt: instant,
    endsAt: instant.optional(), unannounced: z.literal(true).optional() })).max(150),
  access: z.array(text).max(30), description: z.string().max(3000)
});
const publicEvent = event.omit({ officialUrl: true }).extend({
  programmeOnly: z.literal(true).optional(),
  offers: z.array(offer.extend({ currency: z.literal('RON'), availability: money }))
});
const publicEventDetail = publicEvent.extend({
  ticketOptions: z.array(z.strictObject({ name: text, description: text, capacity: z.number().int().nonnegative().optional() })).min(1).optional(),
});
const eventWithOffers = event.extend({ offers: z.array(offer.extend({ capacity: money })).max(25) });
const validDraft = (value: z.infer<typeof eventWithOffers>) => value.officialUrl
  ? value.offers.length === 0 && value.saleState === 'CLOSED' && value.saleOpensAt === undefined
  : value.offers.length > 0 && value.image.length > 0;
const draftMessage = 'Evenimentele cu bilete EPS au nevoie de imagine și ofertă. Listele informative folosesc sursa oficială.';
const organizerDraft = eventWithOffers.refine(validDraft, { message: draftMessage });
const organizerEvent = z.object({ state: z.enum(['DRAFT', 'PUBLISHED']), revision: version, event: eventWithOffers });
const organizerVersion = z.strictObject({ reason: text, revision: version });
const publicFacets = z.object({
  types: z.array(z.object({ value: type, count: z.number().int().positive() })),
  genres: z.array(z.object({ value: text, count: z.number().int().positive() }))
});
const eventList = z.object({ items: z.array(publicEvent), nextCursor: id.optional(), facets: publicFacets.optional() });
const eventQuery = z.object({ type: type.optional(), from: date.optional(), to: date.optional(), city: text.optional(),
  genre: text.optional(), q: text.optional(), cursor: id.optional(), facets: z.literal('1').optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).optional()
});
const preferences = z.strictObject({
  genres: z.array(text).min(1).max(8), party: z.enum(['SOLO', 'DUO', 'CREW']), quantity: discoveryQuantity, budget: z.enum(['SARAC', 'BOGAT', 'UNLIMITED'])
}).refine(({ party, quantity }) => party === 'CREW' ? quantity >= 3 : quantity === (party === 'SOLO' ? 1 : 2),
  { path: ['quantity'], message: 'Cantitatea trebuie să corespundă grupului.' });
const recommendationEvent = z.object({
  eventId: id, eventSlug: id, name: text, image: z.string(), venue: text, city: text, startAt: instant, endAt: instant,
  reason: z.string()
});
const stagingCheckoutMode = z.enum(['HOLD_ONLY', 'ORDER_PREVIEW']);
const recommendations = z.array(z.union([
  recommendationEvent.extend({
    offerId: id, offerVersion: version, offerName: text, accessType, quantity, unitPriceMinor: money,
    totalMinor: money, currency: z.literal('RON'), checkoutMode: stagingCheckoutMode.optional(),
  }),
  recommendationEvent.extend({
    kind: z.literal('PROGRAMME'), timeZone: text, datePrecision: z.literal('DAY').optional(),
    lineup: z.array(text)
  })
]));
const queue = z.object({ state: z.enum(['WAITING', 'ADMITTED', 'SOLD_OUT', 'CLOSED', 'PAUSED', 'EXPIRED']), saleId: id,
  nextPollMs: z.number().int().positive(), positionEstimate: z.number().int().positive().optional(),
  etaRange: z.object({ minSeconds: z.number(), maxSeconds: z.number() }).optional(), permitExpiresAt: instant.optional(),
  reservationId: id.optional()
});
const queueControlVersion = z.number().int().nonnegative();
const queueControlReason = z.string().trim().min(1).max(240);
const queueControlEvent = z.object({ eventId: id, saleId: id, name: text, paused: z.boolean(), version: queueControlVersion,
  updatedAt: instant.optional(), reason: queueControlReason.optional(),
});
const queueControlOverview = queueControlEvent.extend({ activity: z.object({
  permitsIssued: z.number().int().nonnegative(), windowSeconds: z.number().int().positive(), lastPermitAt: instant.optional(),
}) });
const offerSelection = z.strictObject({ offerId: id, offerVersion: version, quantity });
const reserve = offerSelection.extend({ eventId: id });
const reservation = z.object({ reservationId: id, expiresAt: instant, unitPriceMinor: money,
  totalMinor: money, currency: z.literal('RON'), version, eventId: id, offerId: id, offerVersion: version, quantity, accessType: z.string(),
  checkoutMode: stagingCheckoutMode.or(z.literal('NETOPIA_SANDBOX')).optional(), orderId: id.optional(),
});
const buyer = z.strictObject({ email, firstName: text, lastName: text, phone: z.string().trim().min(1).max(32).optional() });
const profileName = z.string().trim().min(1).max(100);
const profilePhone = z.string().trim().min(1).max(32);
const profile = z.object({ firstName: profileName.optional(), lastName: profileName.optional(), phone: profilePhone.optional() });
const order = z.object({
  orderId: id, status: z.enum(['PAYMENT_STARTING', 'PAYMENT_READY', 'PAYMENT_VERIFYING', 'PAYMENT_FAILED',
    'TICKETS_ISSUING', 'TICKETS_READY', 'EXPIRED', 'REFUND_PENDING', 'REFUNDED', 'SUPPORT_REVIEW']),
  paymentStatus: z.string(), nextAction: z.enum(['WAIT', 'REDIRECT', 'RETRY_PAYMENT', 'VIEW_TICKETS', 'CONTACT_SUPPORT', 'NONE']),
  totalMinor: money, currency: z.literal('RON'), eventId: id, quantity,
  orderReference: id, eventTitle: z.string(), accessType: z.string(), createdAt: instant,
  paymentRedirectUrl: z.string().optional(), nextPollMs: z.number().optional(),
  retryAttemptId: id.optional(), reservationExpiresAt: instant.optional(),
  checkoutMode: z.enum(['ORDER_PREVIEW', 'NETOPIA_SANDBOX']).optional(),
});
const ticket = z.object({
  ticketId: id, ticketReference: id, orderId: id.optional(), accessType: z.string(), eventTitle: z.string(), eventId: id, version, assignmentStatus: z.enum(['PENDING', 'INVITED', 'ASSIGNED']),
  onlineCheckIn: z.enum(['NOT_REQUIRED', 'REQUIRED', 'COMPLETED']),
  admissionStatus: z.enum(['ACTION_REQUIRED', 'READY', 'CHECKED_IN', 'VOID']), nextAction: z.string(),
  invitationId: id.optional(), invitationsAvailable: z.boolean().optional(), invitationEmail: z.string().optional(),
  invitationExpiresAt: instant.optional(), invitationClaimed: z.literal(true).optional(), inviteAllowed: z.boolean().optional(), qrImage: z.string().optional(),
  scannedAt: instant.optional(),
  invitationAttendee: z.object({ firstName: text, lastName: text }).optional(),
  attendeeEditable: z.boolean().optional(), requiredAttendeeFields: z.array(z.string()).optional(),
  attendee: z.object({ firstName: text, lastName: text, email: emailAddress.optional(), requiredFields: z.record(z.string(), text).optional() }).optional()
});
const token = z.string().min(32).max(200).regex(/^[A-Za-z0-9_-]+$/);
const attendeeDetails = z.strictObject({ firstName: text, lastName: text, requiredFields: z.record(z.string(), text).optional() });
const attendee = attendeeDetails.extend({ email: email.optional(), version });
const confirm = z.union([z.strictObject({ token }), z.strictObject({ intent: id })]);
const ok = z.object({ accepted: z.literal(true) });
const anyObject = z.record(z.string(), z.unknown());
const empty = z.strictObject({});

export const error = z.object({
  code: z.string(), message: z.string(), retryable: z.boolean(), correlationId: z.string()
});

type Schema = z.ZodType;
interface Route {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  response?: Schema;
  body?: Schema;
  query?: z.ZodObject;
  status?: number;
  action?: boolean;
  session?: boolean;
}

const squadPerson = z.strictObject({ firstName: profileName, lastName: profileName });
const squadHeader = z.object({ id, name: profileName, eventId: id.optional(), memberCount: z.number().int() });
const squadDirectoryEntry = squadHeader.extend({ role: z.enum(['OWNER', 'MEMBER']).optional(), demo: z.literal(true).optional(),
  event: event.pick({ name: true, venue: true, image: true, startAt: true, timeZone: true }).extend({ dates: text.optional() }).optional(),
});
const squadToken = z.string().regex(/^[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/u);
const squadWristband = z.object({ reference: id, balanceMinor: z.number().int().nonnegative(), poolMinor: z.number().int().nonnegative() });
const squadFunding = z.enum(['wristband', 'pool']);
const squadArchive = z.object({ dates: text, programmeUrl: z.url(), editionUrl: z.url(),
  photo: z.object({ author: text, url: z.url(), licenseUrl: z.url() }).optional() });
const squadSlot = z.object({ id, artistId: id.optional(), artist: text, stage: text,
  startsAt: instant, endsAt: instant, votes: z.number().int() });
const squadMeeting = z.strictObject({ place: text, at: instant,
  latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional(),
}).refine(value => (value.latitude === undefined) === (value.longitude === undefined));
const squadDetail = squadHeader.extend({
  ownerId: id, viewerId: id, event: event.pick({ eventId: true, slug: true, name: true, venue: true, timeZone: true }).extend({
    image: event.shape.image.optional(), description: event.shape.description.optional(), archive: squadArchive.optional(),
  }).optional(),
  members: z.array(squadPerson.extend({ id, lastName: z.string().max(100), netMinor: z.number().int() })),
  demo: z.object({ wristband: squadWristband, tickets: z.array(z.object({ id, name: text, memberId: id.nullable() })),
    movements: z.array(z.object({ id, action: z.enum(['topUp', 'contribute']), amountMinor: money, at: z.number().int().optional() })).optional(),
  }).optional(),
  artists: z.array(z.object({ id, name: text, votes: z.number().int() })),
  myPicks: z.array(id),
  timeline: z.array(squadSlot),
  fixedSetIds: z.array(id).optional(),
  timetable: z.array(squadSlot).optional(),
  estimatedSetMinutes: z.number().int(), stageTransferMinutes: z.number().int(),
  scheduleSource: z.enum(['OFFICIAL', 'SQUAD', 'PENDING']),
  customSchedule: z.array(z.object({ artistId: id, stage: text, startsAt: instant })),
  meeting: squadMeeting.optional(),
  expenses: z.array(z.object({ id, memberId: id, description: text, amountMinor: money, funding: squadFunding.optional(), at: z.number().int().optional(),
    shares: z.array(z.object({ memberId: id, amountMinor: money })) })),
  gateWaits: z.array(z.object({ gate: text, minutes: z.number().int(), reportedAt: z.number().int() })),
});
export const routes = {
  events: { method: 'GET', path: '/events', query: eventQuery, response: eventList },
  event: { method: 'GET', path: '/events/{eventId}', response: publicEventDetail },
  recommend: { method: 'POST', path: '/discovery/recommendations', body: preferences, response: recommendations },
  session: { method: 'GET', path: '/session', session: true, response: z.object({ csrfToken: z.string() }) },
  checkoutSession: { method: 'GET', path: '/checkout/session', response: z.object({ csrfToken: z.string() }) },
  queue: { method: 'GET', path: '/events/{eventId}/queue', session: true, response: queue },
  joinQueue: { method: 'POST', path: '/events/{eventId}/queue', action: true, body: empty, response: queue },
  queueControlEvents: { method: 'GET', path: '/admin/admission/events', session: true, response: z.array(queueControlOverview) },
  updateQueueControl: { method: 'PATCH', path: '/admin/events/{eventId}/admission', action: true,
    body: z.strictObject({ saleId: id, paused: z.boolean(), version: queueControlVersion, reason: queueControlReason }), response: queueControlEvent },
  reserve: { method: 'POST', path: '/reservations', action: true, status: 201, body: reserve, response: reservation },
  reservation: { method: 'GET', path: '/reservations/{reservationId}', session: true, response: reservation },
  replace: { method: 'PATCH', path: '/reservations/{reservationId}', action: true,
    body: offerSelection.extend({ version }), response: reservation },
  startOrder: { method: 'POST', path: '/orders', status: 201, action: true,
    body: z.strictObject({ reservationId: id, reservationVersion: version.optional(), buyer }), response: order },
  order: { method: 'GET', path: '/orders/{orderId}', session: true, response: order },
  retryPayment: { method: 'POST', path: '/orders/{orderId}/payment-attempts', action: true,
    body: z.strictObject({ previousAttemptId: id.optional() }), response: order },
  login: { method: 'GET', path: '/auth/login', query: z.object({ returnTo: z.string().max(250).optional(), mode: z.literal('signup').optional() }), status: 303 },
  callback: { method: 'GET', path: '/auth/callback', query: z.object({ code: token, state: token }), status: 303 },
  logout: { method: 'POST', path: '/auth/logout', action: true, body: empty,
    response: ok.extend({ redirectUrl: z.url({ protocol: /^https$/ }).max(2048).optional() }) },
  me: { method: 'GET', path: '/me', session: true, response: z.object({
    customerId: id.optional(), email: z.string().optional(), orderRecoveryAvailable: z.literal(true).optional(), profile: profile.optional(),
    demoWristband: z.object({ reference: id, balanceMinor: z.number().int().nonnegative() }).optional(),
  }) },
  saveProfile: { method: 'POST', path: '/me/profile', action: true,
    body: z.strictObject({ firstName: profileName.nullable(), lastName: profileName.nullable(), phone: profilePhone.nullable() }),
    response: profile },
  myOrders: { method: 'GET', path: '/me/orders', session: true, response: z.array(order) },
  myTickets: { method: 'GET', path: '/me/tickets', session: true, response: z.array(ticket) },
  requestOrderLink: { method: 'POST', path: '/session/order-links', action: true, status: 202,
    body: z.strictObject({ email, orderReference: id }), response: ok },
  claimOrder: { method: 'POST', path: '/session/order-claims', action: true, body: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('VIEW'), token: token.optional(), intent: id.optional() }).refine(value => !!value.token !== !!value.intent),
    z.strictObject({ mode: z.literal('ATTACH'), token: token.optional(), intent: id.optional(), orderId: id.optional() })
      .refine(value => !(value.token && value.intent) && !!(value.token || value.intent || value.orderId))
  ]), response: z.object({ orderId: id }) },
  prepareAccess: { method: 'POST', path: '/session/access-intents', action: true,
    body: z.strictObject({ token, purpose: z.enum(['ORDER_ACCESS', 'TICKET_ACCESS', 'TICKET_INVITATION']) }),
    response: z.object({ intent: id }) },
  orderTickets: { method: 'GET', path: '/orders/{orderId}/tickets', session: true, response: z.array(ticket) },
  ticket: { method: 'GET', path: '/tickets/{ticketId}', session: true,
    query: z.object({ view: z.literal('status').optional() }), response: ticket },
  assign: { method: 'PATCH', path: '/tickets/{ticketId}/attendee', action: true, body: attendee, response: ticket },
  invite: { method: 'POST', path: '/tickets/{ticketId}/invitations', status: 201, action: true,
    body: z.strictObject({ email, version, attendee: attendeeDetails.optional() }), response: z.object({ invitationId: id }) },
  revokeInvite: { method: 'DELETE', path: '/tickets/{ticketId}/invitations/{invitationId}', action: true, response: ok },
  claimInvite: { method: 'POST', path: '/session/ticket-invitation-claims', action: true, body: confirm, response: z.object({ ticketId: id }) },
  requestTicketLink: { method: 'POST', path: '/session/ticket-links', action: true, status: 202,
    body: z.strictObject({ email, ticketReference: id }), response: ok },
  claimTicket: { method: 'POST', path: '/session/ticket-access-claims', action: true, body: confirm, response: z.object({ ticketId: id }) },
  checkIn: { method: 'POST', path: '/tickets/{ticketId}/check-in', action: true,
    body: z.strictObject({ version, requiredFields: z.record(z.string(), text).optional() }), response: ticket },
  document: { method: 'GET', path: '/tickets/{ticketId}/document', session: true, status: 200 },
  resend: { method: 'POST', path: '/orders/{orderId}/notifications/resend', action: true, status: 202, body: empty, response: ok },
  adminEvents: { method: 'GET', path: '/admin/events', session: true, response: z.array(anyObject) },
  draft: { method: 'POST', path: '/admin/events', action: true, status: 201,
    body: eventWithOffers.extend({ reason: text }).refine(validDraft, { message: draftMessage }), response: anyObject },
  publish: { method: 'POST', path: '/admin/events/{eventId}/publish', action: true,
    body: z.strictObject({ reason: text }), response: publicEvent },
  sale: { method: 'PATCH', path: '/admin/sales/{eventId}', action: true,
    body: z.strictObject({ state: z.enum(['OPEN', 'PAUSED']), reason: text }), response: publicEvent },
  organizerEvents: { method: 'GET', path: '/admin/organizer/events', session: true,
    query: z.object({ cursor: id.optional() }), response: z.object({ items: z.array(organizerEvent), nextCursor: id.optional() }) },
  saveOrganizerDraft: { method: 'POST', path: '/admin/organizer/events', action: true,
    body: z.strictObject({ event: organizerDraft, reason: text, revision: z.number().int().nonnegative() }), response: organizerEvent },
  publishOrganizerEvent: { method: 'POST', path: '/admin/organizer/events/{eventId}/publish', action: true,
    body: organizerVersion, response: organizerEvent },
  changeOrganizerSale: { method: 'PATCH', path: '/admin/organizer/events/{eventId}/sale', action: true,
    body: organizerVersion.extend({ state: z.enum(['OPEN', 'PAUSED']) }), response: organizerEvent },
  repriceOrganizerOffers: { method: 'PATCH', path: '/admin/organizer/events/{eventId}/offers', action: true,
    body: organizerVersion.extend({ prices: z.array(z.strictObject({ offerId: id, unitPriceMinor: money.min(1) })).min(1).max(25) }), response: organizerEvent },
  squads: { method: 'GET', path: '/squads', session: true, response: z.array(squadDirectoryEntry) },
  createSquad: { method: 'POST', path: '/squads', action: true, status: 201,
    body: squadPerson.extend({ name: profileName }), response: z.object({ id }) },
  joinSquad: { method: 'POST', path: '/squads/join', action: true,
    body: squadPerson.extend({ token: squadToken }), response: z.object({ id }) },
  squadDemo: { method: 'GET', path: '/squads/demo', session: true,
    response: z.object({ demo: z.object({ squadId: id, wristband: squadWristband, eventName: text.optional() }).optional() }) },
  fundSquadDemo: { method: 'PATCH', path: '/squads/demo', action: true,
    body: z.strictObject({ squadId: id.optional(), action: z.enum(['topUp', 'contribute']), amountMinor: money.min(1).max(100_000) }), response: ok },
  squad: { method: 'GET', path: '/squads/{squadId}', session: true, response: squadDetail },
  inviteSquad: { method: 'POST', path: '/squads/{squadId}/invitations', action: true, body: empty,
    response: z.object({ token: squadToken, expiresAt: instant }) },
  squadEvent: { method: 'PATCH', path: '/squads/{squadId}/event', action: true,
    body: z.strictObject({ eventId: id }), response: ok },
  squadVotes: { method: 'PATCH', path: '/squads/{squadId}/votes', action: true,
    body: z.union([z.strictObject({ picks: z.array(id).max(60) }), z.strictObject({ artistId: id, voted: z.boolean() })]), response: ok },
  squadRouteChoice: { method: 'PATCH', path: '/squads/{squadId}/route', action: true,
    body: z.strictObject({ setId: id, fixed: z.boolean(), replace: z.array(id).max(60).optional() }), response: ok },
  squadSchedule: { method: 'PATCH', path: '/squads/{squadId}/schedule', action: true,
    body: z.strictObject({ artistId: id, slot: z.strictObject({ stage: text, startsAt: instant }).optional() }), response: ok },
  squadMeeting: { method: 'PATCH', path: '/squads/{squadId}/meeting', action: true, body: squadMeeting, response: ok },
  squadExpense: { method: 'POST', path: '/squads/{squadId}/expenses', action: true,
    body: z.strictObject({ description: text, amountMinor: money.min(1), participants: z.array(id).min(1).max(24), funding: squadFunding.optional() }), response: ok },
  squadDemoTicket: { method: 'PATCH', path: '/squads/{squadId}/demo-tickets/{ticketId}', action: true,
    body: z.strictObject({ memberId: id }), response: ok },
  squadTicket: { method: 'POST', path: '/squads/{squadId}/tickets/{ticketId}/invitations', action: true, status: 201,
    body: z.strictObject({ memberId: id, version }), response: z.object({ invitationId: id }) },
  reportGateWait: { method: 'PATCH', path: '/admin/events/{eventId}/gate-wait', action: true,
    body: z.strictObject({ gate: z.string().trim().min(1).max(60), minutes: z.number().int().min(0).max(180) }), response: ok },
  gateEvents: { method: 'GET', path: '/admin/gate/events', session: true,
    response: z.array(event.pick({ eventId: true, name: true, venue: true, startAt: true, timeZone: true, datePrecision: true })) },
  scan: { method: 'POST', path: '/admin/events/{eventId}/scans', action: true,
    body: z.strictObject({ credential: token, scanId: id }),
    response: z.object({ ticketId: id, accepted: z.boolean(), status: z.enum(['CHECKED_IN', 'VOID', 'ACTION_REQUIRED']) }) }
} as const satisfies Record<string, Route>;

export type RouteId = keyof typeof routes;
export type Input<K extends RouteId> = typeof routes[K] extends { body: infer S extends Schema } ? z.output<S> : undefined;
export type Query<K extends RouteId> = typeof routes[K] extends { query: infer S extends Schema } ? z.output<S> : undefined;

export const routeEntries = Object.entries(routes) as [RouteId, Route][];
