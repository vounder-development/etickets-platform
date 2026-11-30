import { Children, createElement as h } from "react";
import { ApiError, clearFragment, idempotencyKey, mutate, request, resourceLink, session } from "./api";
import { commerceApi } from "./api-client";
import { BuyerProfile } from "./buyer-profile";
import { eventDates, eventPlace } from "./catalog-view";
import { eventPath, input, money, orderHref, orderPath, plainText, presentDate, report, segment, ticketHref, ticketPath, value } from "./view-data.mjs";

const activeTicket = (board) => board.resources.tickets?.find((ticket) => ticket.ticketId === board.resources.editTicketId);
const statusLabel = {
  READY: "Gata de acces",
  CHECKED_IN: "Intrat",
  VOID: "Anulat",
  ASSIGNED: "Check-in online necesar",
  INVITED: "Invitație în așteptare",
  PENDING: "Asignează participantul",
};
const paymentLabel = {
  PAYMENT_STARTING: "Plată în inițiere",
  PAYMENT_READY: "Plată disponibilă",
  PAYMENT_VERIFYING: "Plată în verificare",
  PAYMENT_FAILED: "Plată refuzată",
  TICKETS_ISSUING: "Bilete în emitere",
  TICKETS_READY: "Bilete emise",
  EXPIRED: "Expirată",
  REFUND_PENDING: "Rambursare în curs",
  REFUNDED: "Rambursată",
  SUPPORT_REVIEW: "În verificare",
};
const orderNeedsAttention = new Set(["PAYMENT_READY", "PAYMENT_FAILED", "SUPPORT_REVIEW"]);
const accountTicketLimit = 5;
const accessLabel = { STANDARD: "Acces general", GOLDEN: "Golden Circle", VIP: "VIP", DAY: "Bilet de o zi" };
const cardStyle = {
  borderRadius: 16, background: "#1a1c23", border: "1px solid #2b2e38", padding: "14px 16px",
  display: "flex", flexDirection: "column", gap: 10,
};
const buttonStyle = {
  display: "inline-flex", alignItems: "center", justifyContent: "center", minHeight: 44, borderRadius: 999,
  paddingInline: 14, color: "inherit", background: "transparent", border: "1px solid #3a3e4a",
  fontWeight: 700, textDecoration: "none", cursor: "pointer",
};
const orderActionHref = (order) => order.status === "TICKETS_READY"
  ? orderHref(order.orderId)
  : resourceLink("/payment-verification/", { id: order.orderId });

function signIn(path = "/cont/", mode) {
  return resourceLink("/v1/auth/login", { returnTo: path, mode });
}

function entryData(ticket) {
  if (!["VOID", "CHECKED_IN"].includes(ticket.admissionStatus)) {
    if (ticket.assignmentStatus === "INVITED") return statusLabel.INVITED;
    if (ticket.invitationClaimed && ticket.assignmentStatus === "PENDING") return "Invitație revendicată";
  }
  return statusLabel[ticket.admissionStatus] ?? statusLabel[ticket.assignmentStatus];
}

function fullName(attendee) {
  return attendee ? `${attendee.firstName} ${attendee.lastName}` : undefined;
}

async function mountAccount(board, query) {
  const authFailed = query.get("auth") === "failed";
  if (authFailed) {
    query.delete("auth");
    window.history.replaceState(null, "", resourceLink("/cont/", Object.fromEntries(query)));
  }
  try {
    await session();
    const profile = await request("/me", board.abort.signal);
    if (!profile.customerId) {
      board.updateResources({ guest: true, profile, authFailed });
      return;
    }
    void request("/squads/demo", board.abort.signal).then(({ demo }) => {
      if (demo) board.updateResources({ squadDemo: demo });
    }).catch(() => {});
    void request("/admin/gate/events", board.abort.signal).then(events => {
      if (events.length) board.updateResources({ canScanTickets: true });
    }).catch(() => {});
    const [orders, tickets] = await Promise.all([
      request("/me/orders", board.abort.signal),
      request("/me/tickets", board.abort.signal),
    ]);
    const eventIds = [...new Set([...orders, ...tickets].map(({ eventId }) => eventId).filter(Boolean))];
    const eventResults = await Promise.allSettled(eventIds.map((id) => request(eventPath(id), board.abort.signal)));
    const events = Object.fromEntries(eventResults.flatMap((result) => result.status === "fulfilled" ? [[result.value.eventId, result.value]] : []));
    const now = Date.now();
    const scheduledTickets = tickets.flatMap(ticket => {
      const event = events[ticket.eventId];
      const startsAt = Date.parse(event?.startAt);
      return ticket.admissionStatus !== "VOID" && Number.isFinite(startsAt) && Date.parse(event.endAt) > now
        ? [{ ticket, event, startsAt }] : [];
    }).sort((first, second) => first.startsAt - second.startsAt);
    const accountTickets = scheduledTickets.slice(0, accountTicketLimit).map(({ ticket }) => ticket);
    const upcoming = scheduledTickets.find(({ startsAt }) => startsAt > now)?.event;
    board.updateResources({ profile, accountOrders: orders, accountTickets, hasTickets: tickets.length > 0, events, upcoming });
  } catch (error) {
    if (error instanceof ApiError && [401, 403].includes(error.status)) board.updateResources({ guest: true, authFailed });
    else report(board, error, true);
  }
}

function AccountWristband({ demo }) {
  const { wristband, squadId } = demo;
  return h("section", { className: "eps-account-wristband", "aria-labelledby": "account-wristband" },
    h("div", null, h("h2", { id: "account-wristband" }, "Brățara mea"),
      h("p", null, [demo.eventName, "Demo", wristband.reference].filter(Boolean).join(" · "))),
    h("dl", null,
      h("div", null, h("dt", null, "Sold disponibil"), h("dd", null, money(wristband.balanceMinor))),
      h("div", null, h("dt", null, "Fondul Squad"), h("dd", null, money(wristband.poolMinor)))),
    h("div", { className: "eps-account-wristband-links" },
      h("a", { href: resourceLink("/squad/", { id: squadId, tab: "wristband" }) }, "Deschide brățara"),
      h("a", { href: resourceLink("/squad/", { id: squadId }) }, "Deschide Squad-ul")));
}

async function readOrder(board, id) {
  const signal = board.abort.signal;
  try {
    const order = await commerceApi.order(id, signal);
    if (order.status !== "TICKETS_READY") {
      window.location.replace(resourceLink("/payment-verification/", { id }));
      return;
    }
    const tickets = await commerceApi.orderTickets(id, signal);
    const editable = tickets.filter((ticket) => ticket.attendeeEditable && !ticket.invitationClaimed);
    const selected = editable.some((ticket) => ticket.ticketId === board.resources.editTicketId && ticket.assignmentStatus !== "INVITED")
      ? board.resources.editTicketId : editable.find((ticket) => ticket.assignmentStatus === "PENDING" && ticket.nextAction === "ASSIGN_ATTENDEE")?.ticketId;
    board.updateResources({ order, tickets, editTicketId: selected, error: undefined, block: false });
  } catch (error) {
    report(board, error, true);
  }
}

async function readTicket(board, id) {
  const signal = board.abort.signal;
  try {
    const ticket = await commerceApi.ticket(id, signal);
    if (board.props.route === "gate-ticket" && ticket.admissionStatus !== "READY") {
      window.location.replace(ticketHref(id));
      return;
    }
    const event = await request(eventPath(ticket.eventId), signal).catch(() => undefined);
    board.updateResources({ ticket, event, error: undefined, block: false });
  } catch (error) {
    report(board, error, true);
  }
}

function watchGateStatus(board, id) {
  const signal = board.abort.signal;
  let checking = false;
  const refresh = async () => {
    if (checking || document.hidden || board.resources.ticket?.admissionStatus !== "READY") return;
    checking = true;
    try {
      const ticket = await commerceApi.ticket(id, signal, true);
      if (ticket.admissionStatus !== "READY") {
        if (board.props.route === "gate-ticket") window.location.replace(ticketHref(id));
        else board.updateResources({ ticket });
      }
    } catch (error) {
      if (!signal.aborted && error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        board.updateResources({ ticket: undefined });
        report(board, error, true);
      }
    } finally {
      checking = false;
    }
  };
  const timer = window.setInterval(refresh, 6000);
  document.addEventListener("visibilitychange", refresh, { signal });
  signal.addEventListener("abort", () => window.clearInterval(timer), { once: true });
}

function entryTime(scannedAt, timeZone = "Europe/Bucharest") {
  if (!scannedAt) return;
  const date = new Date(scannedAt);
  const formatter = new Intl.DateTimeFormat("ro-RO", {
    timeZone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return {
    stamp: `${parts.day}.${parts.month} · ${parts.hour}:${parts.minute}`,
    date: new Intl.DateTimeFormat("ro-RO", { timeZone, dateStyle: "long", timeStyle: "short" }).format(date),
  };
}

function attendeeFields(ticket, prefix) {
  return (ticket.requiredAttendeeFields ?? []).map((field, index) => {
    const label = field.replace(/[_-]+/g, " ");
    return { id: `${prefix}-${index}`, field, label: label.slice(0, 1).toLocaleUpperCase("ro-RO") + label.slice(1) };
  });
}

function attendeeInput(id, label, initial, maxLength = 100, type = "text") {
  return h("label", { key: id, htmlFor: id, style: { display: "grid", gap: 6 } },
    label, h("input", { id, type, required: true, maxLength, defaultValue: initial,
      style: { minHeight: 44, minWidth: 0, color: "inherit", background: "#111217", border: "1px solid #3a3e4a", borderRadius: 10, paddingInline: 10 } }));
}

function readAttendee(board, ticket, fields, prefix) {
  const extra = attendeeFields(ticket, prefix);
  if ([...fields, ...extra.map(({ id }) => id)].some((field) => !input(board, field)?.reportValidity())) return;
  const [firstName, lastName, email] = fields.map((field) => value(board, field));
  if (!firstName || !lastName || !email) return;
  const requiredFields = Object.fromEntries(extra.map(({ field, id }) => [field, value(board, id)]));
  return { firstName, lastName, email, ...(extra.length ? { requiredFields } : {}) };
}

async function submitOrderAttendee(board, ticket, invite, tear = false) {
  if (!ticket || board.resources.pending || board.state.torn) return;
  const details = readAttendee(board, ticket, ["p4f", "p4l", "p4e"], "order-attendee-field");
  if (!details) {
    if (tear) board.setState({ drag: false, tx: 0 });
    return;
  }
  const animate = tear && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animation = animate ? new Promise((resolve) => window.setTimeout(resolve, 520)) : undefined;
  if (animate) board.setState({ torn: true, drag: false, tx: 140 });
  else if (tear) board.setState({ drag: false, tx: 0 });
  const { email, ...attendee } = details;
  if (invite) {
    await ticketMutation(board, ticket, "/invitations", { email, version: ticket.version, attendee }, "POST", animation);
  } else {
    await ticketMutation(board, ticket, "/attendee", { ...details, version: ticket.version }, "PATCH", animation);
  }
  if (animate) board.setState({ torn: false, drag: false, tx: 0 });
}

async function ticketMutation(board, ticket, suffix, payload, method = "POST", animation) {
  if (board.resources.pending) return;
  const signature = JSON.stringify([ticket.ticketId, suffix, method, payload]);
  if (board.ticketAttempt?.signature !== signature) board.ticketAttempt = { signature, key: idempotencyKey() };
  board.updateResources({ pending: true, error: undefined });
  try {
    const result = await mutate(`${ticketPath(ticket.ticketId)}${suffix}`, payload, {
      signal: board.abort.signal, method, key: board.ticketAttempt.key,
    });
    if (animation) await animation;
    if (board.props.route === "order") {
      const invitations = { ...board.resources.invitations };
      if (result.invitationId) invitations[ticket.ticketId] = result.invitationId;
      else if (method === "DELETE" || method === "PATCH") delete invitations[ticket.ticketId];
      board.updateResources({ invitations, editTicketId: undefined });
      await readOrder(board, board.resources.order.orderId);
    } else {
      await readTicket(board, ticket.ticketId);
    }
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      if (board.props.route === "order") await readOrder(board, board.resources.order.orderId);
      else await readTicket(board, ticket.ticketId);
    }
    report(board, error);
    return undefined;
  } finally {
    board.updateResources({ pending: false });
  }
}

async function recover(board) {
  if (board.resources.pending || !input(board, "fe")?.reportValidity() || !input(board, "fr")?.reportValidity()) return;
  const order = board.state.kind !== "ticket";
  const email = value(board, "fe");
  const reference = value(board, "fr");
  if (!email || !reference) return;
  board.updateResources({ pending: true, error: undefined });
  try {
    await mutate(order ? "/session/order-links" : "/session/ticket-links", {
      email, [order ? "orderReference" : "ticketReference"]: reference,
    }, { signal: board.abort.signal });
    board.setState({ sent: true });
  } catch (error) {
    report(board, error);
  } finally {
    board.updateResources({ pending: false });
  }
}

function releaseHold(board) {
  window.clearTimeout(board.holdTimer);
  if (!board.claiming && board.state.holding) board.setState({ holding: false });
}

async function claim(board) {
  if ((!board.inviteToken && !board.inviteIntent) || board.claiming) return;
  board.claiming = true;
  try {
    const proof = board.inviteToken ? { token: board.inviteToken } : { intent: board.inviteIntent };
    const { ticketId } = await mutate("/session/ticket-invitation-claims", proof, { signal: board.abort.signal });
    board.inviteToken = undefined;
    board.inviteIntent = undefined;
    board.updateResources({ claimedTicketId: ticketId, error: undefined });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) board.updateResources({ expired: true });
    else report(board, error);
  } finally {
    board.claiming = false;
    board.setState({ holding: false });
  }
}

function startHold(board) {
  if ((!board.inviteToken && !board.inviteIntent) || board.state.holding || board.claiming) return;
  board.setState({ holding: true });
  board.holdTimer = window.setTimeout(() => void claim(board), 1100);
}

async function signInForInvitation(board) {
  if (!board.inviteToken || board.claiming || board.resources.pending) return;
  board.updateResources({ pending: true, error: undefined });
  try {
    const { intent } = await mutate("/session/access-intents", { token: board.inviteToken, purpose: "TICKET_INVITATION" },
      { signal: board.abort.signal });
    window.location.assign(signIn(resourceLink("/ticket-invitation/", { intent })));
  } catch (error) {
    report(board, error);
    board.updateResources({ pending: false });
  }
}

export function mountTickets(board, query) {
  const id = query.get("id");
  switch (board.props.route) {
    case "cont": void mountAccount(board, query); break;
    case "order":
      if (id) void readOrder(board, id);
      else board.updateResources({ error: "Deschide comanda din cont sau din e-mailul EPS.", block: true });
      break;
    case "ticket":
    case "gate-ticket":
      if (id) {
        void readTicket(board, id);
        watchGateStatus(board, id);
      }
      else board.updateResources({ error: "Deschide biletul din cont sau din e-mailul EPS.", block: true });
      break;
    case "ticket-invitation": {
      board.inviteToken ??= clearFragment();
      board.inviteIntent ??= query.get("intent");
      board.updateResources({ inviteLoaded: true, expired: !board.inviteToken && !board.inviteIntent });
      board.abort.signal.addEventListener("abort", () => window.clearTimeout(board.holdTimer), { once: true });
      break;
    }
    case "find-order":
      if (query.get("kind") === "ticket") board.setState({ kind: "ticket" });
      break;
  }
}

export function ticketStatus(board) {
  const { route } = board.props;
  const { accountOrders, guest, profile, authFailed, ticket, tickets, error, block, inviteLoaded } = board.resources;
  if (!["ticket", "gate-ticket", "order", "cont", "ticket-invitation"].includes(route)) return null;
  if (route === "cont") {
    const heading = "Contul meu";
    if (guest) return {
      block: true, heading, error: authFailed, accountAccess: true,
      message: authFailed ? "Conectarea nu a putut fi finalizată. Încearcă din nou." : "Conectează-te pentru a vedea comenzile și biletele tale.",
      href: signIn(), action: "Intră în cont",
      secondaryHref: profile?.orderRecoveryAvailable ? "/find-order/" : signIn("/cont/", "signup"),
      secondaryAction: profile?.orderRecoveryAvailable ? "Găsește comanda" : "Creează un cont",
      recoveryHref: profile?.orderRecoveryAvailable ? undefined : "/find-order/",
    };
    if (error && block) return { block: true, heading, error: true, message: error, href: "/cont/", action: "Încearcă din nou" };
    return accountOrders ? null : { block: true, heading, message: "Încărcăm contul…" };
  }
  if (error && block) {
    return { block: true, error, message: error, href: "/find-order/", action: "Găsește comanda sau biletul" };
  }
  if (route === "order" && !tickets) return { block: true, message: "Încărcăm biletele comenzii…" };
  if (["ticket", "gate-ticket"].includes(route) && !ticket) return { block: true, message: "Încărcăm biletul…" };
  if (route === "ticket-invitation" && !inviteLoaded) return { block: true, message: "Se deschide invitația…" };
  return null;
}

function accountValues(board, values) {
  const { accountTickets, accountOrders, events, upcoming } = board.resources;
  if (!accountTickets || !values.cards) return values;
  const ownedOrders = new Set(accountOrders.map(({ orderId }) => orderId));
  const sel = Math.min(board.state.sel, accountTickets.length - 1);
  const cards = accountTickets.map((ticket, index) => {
    const reference = values.cards[index % values.cards.length];
    const offset = index - (accountTickets.length - 1) / 2;
    const selected = index === sel;
    const transform = `translateX(${offset * 92}px) rotate(${offset * 7}deg)`;
    return {
      ...reference, key: ticket.ticketId, event: ticket.eventTitle ?? events[ticket.eventId]?.name,
      img: events[ticket.eventId]?.image, meta: accessLabel[ticket.accessType] ?? ticket.accessType,
      holder: fullName(ticket.attendee) ?? "", status: entryData(ticket),
      source: ownedOrders.has(ticket.orderId) ? "Comanda ta" : "Bilet primit",
      action: ticket.admissionStatus === "READY" ? "Deschide biletul" : "Vezi biletul",
      href: ticketHref(ticket.ticketId), aria: entryData(ticket),
      pick: () => board.setState({ sel: index }), pressed: String(selected),
      style: `--t:${transform};transform:${transform}${selected ? " translateY(-30px)" : ""};z-index:${selected ? 20 : 10 - Math.abs(offset)};outline:${selected ? "3px solid #EF233C" : "none"}`,
    };
  });
  const orders = accountOrders.map(order => {
    const attention = orderNeedsAttention.has(order.status);
    return {
      key: order.orderId,
      img: events[order.eventId]?.image,
      ref: [order.orderReference, order.createdAt ? presentDate(order.createdAt) : undefined].filter(Boolean).join(" · "),
      event: order.eventTitle ?? events[order.eventId]?.name,
      items: `${order.quantity ?? 1} × ${accessLabel[order.accessType] ?? order.accessType ?? "Bilet"}`,
      status: paymentLabel[order.status],
      dot: { width: 10, height: 10, borderRadius: "50%", flexShrink: 0,
        ...(attention ? { background: "#EF233C" } : { border: "2px solid #8E97A4" }) },
      btn: { ...buttonStyle, paddingInline: 18, ...(attention ? { background: "#DFE5EB", color: "#111217" } : {}) },
      total: money(order.totalMinor),
      action: "Deschide comanda",
      href: orderActionHref(order),
    };
  });
  const countdown = upcoming ? accountCountdown(upcoming, board.state.now) : {};
  return { ...values, ...countdown, cards, sel: cards[sel] ?? {}, orders };
}

function accountCountdown(event, now) {
  const seconds = Math.max(0, Math.floor((Date.parse(event.startAt) - now) / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3_600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  const unit = (amount, length, label) => ({ label, digits: Array.from(String(amount).padStart(length, "0"),
    (ch, index) => ({ ch, key: `${label}${index}${ch}` })) });
  return {
    countLabel: `Până la ${event.name}, ${days} zile, ${hours} ore și ${minutes} minute`,
    units: [unit(days, 3, "ZILE"), unit(hours, 2, "ORE"), unit(minutes, 2, "MIN"), unit(seconds % 60, 2, "SEC")],
  };
}

export function ticketValues(board, values) {
  const { route } = board.props;
  const { ticket, expired, claimedTicketId } = board.resources;
  if (route === "cont") return accountValues(board, values);
  if (route === "find-order") return {
    ...values, refValue: "", submit: () => recover(board),
    refHint: board.state.kind === "ticket" ? "Îl găsești în e-mailul invitației sau pe bilet."
      : "Îl găsești în confirmarea pe e-mail sau în pagina comenzii.",
  };
  if (route === "ticket-invitation") {
    return {
      ...values,
      pending: !expired && !claimedTicketId, expired, claimed: Boolean(claimedTicketId), showUndo: false,
      claim: () => claim(board), accept: () => claim(board),
      holdStart: () => startHold(board), holdEnd: () => releaseHold(board),
      keyDown: (event) => {
        if ([" ", "Enter"].includes(event.key)) {
          event.preventDefault();
          if (!event.repeat) startHold(board);
        }
      },
    };
  }
  if (ticket) {
    return {
      ...values,
      ready: ticket.admissionStatus === "READY" && Boolean(ticket.qrImage),
      checkedIn: ticket.admissionStatus === "CHECKED_IN",
      voided: ticket.admissionStatus === "VOID",
      cells: [],
    };
  }
  if (route === "order" && board.resources.tickets) {
    const editing = activeTicket(board);
    const canInvite = Boolean(editing?.invitationsAvailable && editing.inviteAllowed !== false);
    const tear = () => submitOrderAttendee(board, editing, canInvite, true);
    return {
      ...values, canInvite,
      open: Boolean(editing), savedPerson: false, savedInvite: false,
      saving: Boolean(board.resources.pending),
      showTear: Boolean(editing) && values.showTear,
      tearTitle: canInvite ? "Rupe cotorul ca să trimiți invitația" : "Rupe cotorul ca să salvezi datele",
      tearLabel: canInvite ? "Salvează și trimite invitația" : "Salvează prin cotor",
      save: () => submitOrderAttendee(board, editing, false),
      sendInvitation: () => submitOrderAttendee(board, editing, true),
      tUp: (event) => values.tUp(event, tear),
      tClick: (event) => values.tClick(event, tear),
      resend: async () => {
        try {
          await mutate(`${orderPath(board.resources.order.orderId)}/notifications/resend`, {}, { signal: board.abort.signal });
          board.setState({ resent: true });
          board.updateResources({ error: undefined });
        } catch (error) {
          report(board, error);
        }
      },
    };
  }
  return values;
}

function summaryCards(board) {
  const { tickets, pending, invitations } = board.resources;
  const editing = activeTicket(board);
  return tickets.map((ticket, index) => {
    if (ticket.ticketId === editing?.ticketId) return null;
    const invitation = ticket.invitationId ?? invitations?.[ticket.ticketId];
    const invitePending = ticket.assignmentStatus === "INVITED";
    const canEdit = ticket.attendeeEditable && !invitePending && !ticket.invitationClaimed;
    const name = fullName(ticket.invitationAttendee ?? ticket.attendee);
    const email = invitePending ? ticket.invitationEmail : ticket.attendee?.email;
    const action = canEdit
      ? h("button", { type: "button", style: buttonStyle, disabled: pending, onClick: () => {
        board.updateResources({ editTicketId: ticket.ticketId });
        board.setState({ torn: false, drag: false, tx: 0 }, () => input(board, "p4f")?.focus());
      } }, ticket.assignmentStatus === "PENDING"
        ? ticket.nextAction === "ASSIGN_ATTENDEE" ? "Asignează participantul" : "Adaugă participant"
        : "Schimbă titularul")
      : null;
    const child = invitePending && invitation
      ? h("button", { type: "button", style: buttonStyle, disabled: pending, onClick: () => ticketMutation(board, ticket, `/invitations/${segment(invitation)}`, undefined, "DELETE") }, "Anulează invitația")
      : invitePending ? null : h("a", { href: ticketHref(ticket.ticketId), style: buttonStyle },
          ticket.admissionStatus === "READY" ? "Vezi codul QR" : ticket.nextAction === "CHECK_IN" && !ticket.invitationClaimed ? "Finalizează check-in-ul" : "Vezi biletul");
    return h("article", { key: ticket.ticketId, style: { ...cardStyle, order: index + 1 } },
      h("div", { style: { display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13 } },
        h("span", { style: { color: "#8e97a4" } }, `Bilet ${index + 1} din ${tickets.length}`),
        h("strong", null, entryData(ticket))),
      h("strong", { style: { overflowWrap: "anywhere" } }, name ?? email ?? (accessLabel[ticket.accessType] ?? ticket.accessType)),
      name && email && h("span", { style: { fontSize: 14, color: "#b9c1cb", overflowWrap: "anywhere" } }, email),
      ticket.invitationClaimed && entryData(ticket) !== "Invitație revendicată" &&
        h("span", { style: { fontSize: 14, color: "#b9c1cb" } }, "Invitație revendicată"),
      ticket.invitationExpiresAt && h("span", { style: { fontSize: 14, color: "#b9c1cb" } },
        `Expiră pe ${presentDate(ticket.invitationExpiresAt)}`),
      child,
      action,
    );
  });
}

function ticketActions(board) {
  const { ticket, pending } = board.resources;
  if (ticket.attendeeEditable === false && ticket.invitationClaimed) return null;
  if (ticket.nextAction === "CHECK_IN") {
    return h("button", { type: "button", disabled: pending, style: buttonStyle,
      onClick: () => ticketMutation(board, ticket, "/check-in", { version: ticket.version }) }, "Finalizează check-in-ul");
  }
  if (ticket.nextAction !== "ASSIGN_ATTENDEE") return null;
  const controls = [
    ["attendee-first-name", "Prenume", ticket.attendee?.firstName],
    ["attendee-last-name", "Nume", ticket.attendee?.lastName],
    ["attendee-email", "E-mail", ticket.attendee?.email, 254, "email"],
  ];
  const prefix = "ticket-attendee-field";
  return h("form", { style: cardStyle, onSubmit: (event) => {
    event.preventDefault();
    const details = readAttendee(board, ticket, controls.map(([id]) => id), prefix);
    if (details) void ticketMutation(board, ticket, "/attendee", { ...details, version: ticket.version }, "PATCH");
  } },
    ...controls.map((control) => attendeeInput(...control)),
    ...attendeeFields(ticket, prefix).map(({ id, field, label }) => attendeeInput(id, label, ticket.attendee?.requiredFields?.[field], 250)),
    h("button", { type: "submit", disabled: pending, style: buttonStyle }, "Salvează participantul"),
  );
}

export function ticketElement(board, tag, props, _scope, children) {
  const { route } = board.props;
  const { accountOrders, accountTickets, profile, order, tickets, ticket, event, pending, claimedTicketId } = board.resources;
  const relevant = ["find-order", "ticket-invitation", "cont", "order", "ticket", "gate-ticket"].includes(route);
  if (!relevant) return { props, children };
  const text = plainText(children);
  if (route === "find-order") {
    if (tag === "input") {
      props.defaultValue = "";
      props.required = true;
    }
    if (tag === "form") props.onSubmit = (e) => { e.preventDefault(); void recover(board); };
    if (props["data-eps-click"] === "submit") props.disabled = pending;
    if (tag === "p" && text.startsWith("Dacă găsim o comandă eligibilă")) {
      return { props, children: ["Dacă datele corespund, îți trimitem un link valabil 30 de minute, pe care îl poți folosi o singură dată."] };
    }
    if (text.includes("ioana.test@exemplu.ro")) {
      if (tag === "strong") return { props, children: [value(board, "fe") || "adresa indicată"] };
      if (tag === "p") return { props, children: ["Dacă datele corespund, vei primi un link pe adresa indicată."] };
    }
    if (props.href === "/cont/") props.href = signIn();
  }
  if (route === "ticket-invitation") {
    if (tag === "header" && board.artboardName === "V2-Invitatie") return null;
    if (props.href === "/ticket/" && claimedTicketId) props.href = ticketHref(claimedTicketId);
    if (props.href === "/cont/") {
      return board.inviteToken ? { tag: "button", props: { type: "button", style: { ...buttonStyle, ...props.style },
        disabled: pending, onClick: () => void signInForInvitation(board) }, children } : null;
    }
    if (text === "Invitație de la Ioana M.") return { props, children: ["Invitație EPS"] };
    if (tag === "div" && props.className === "rise") return { props, children: [h("p", { style: { padding: "20px", margin: 0, fontWeight: 700 } }, "1 bilet")] };
    if (tag === "p" && text.includes("Invitația a fost trimisă la")) return { props, children: ["Revendică invitația pentru a deschide biletul."] };
    if (tag === "p" && text.startsWith("Expiră pe 12 decembrie")) return null;
    if (tag === "p" && text.startsWith("Mai ai un pas: check-in-ul online")) return { props, children: ["Biletul a fost revendicat. Îl poți deschide acum."] };
    if (tag === "p" && text.includes("Cere-i Ioanei")) return { props, children: ["Linkul nu mai este valabil. Cere expeditorului să trimită o invitație nouă."] };
  }
  if (route === "cont" && accountOrders && accountTickets) {
    const { upcoming, hasTickets, squadDemo } = board.resources;
    if (tag === "header" && board.artboardName === "V2-Cont") return null;
    if (tag === "div" && props.className === "eps-account-identity") {
      const signingOut = Boolean(board.resources.signingOut);
      return { props, children: [...children, h("div", { key: "actions", className: "eps-account-actions" },
        h(BuyerProfile, { profile: profile.profile, onSave: (details) => board.updateResources({ profile: { ...profile, profile: details } }) }),
        board.resources.canScanTickets && h("a", { className: "eps-account-signout eps-account-gate", href: "/operator/" }, "Scanează bilete"),
        profile.demoWristband && h("a", { className: "eps-account-signout eps-account-gate", href: "/__local/squad-wallet/" },
          `Brățara ${profile.demoWristband.reference} · ${money(profile.demoWristband.balanceMinor)} (demo)`),
        h("button", {
          type: "button", className: "eps-account-signout", disabled: signingOut, onClick: () => void signOut(board),
        }, h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", "aria-hidden": true, fill: "none",
          stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" },
        h("path", { d: "M10 17H5V7h5m6 1 4 4-4 4m4-4H9" })),
        signingOut ? "Se deconectează…" : "Deconectează-te"))] };
    }
    if (tag === "main") props.className = "eps-account-main";
    if (tag === "section" && props["aria-labelledby"] === "hi" && squadDemo) {
      return { props, children: [...children, h(AccountWristband, { key: "wristband", demo: squadDemo })] };
    }
    if (props.id === "hi") return { props, children: ["Contul meu"] };
    if (tag === "p" && text.startsWith("ioana.test@exemplu.ro")) {
      const badge = Children.toArray(children).find(child => child?.type === "span");
      return { props: { ...props, className: "eps-account-email" }, children: [profile.email, " · ", badge] };
    }
    if (props.href === "/find-order/" && !profile.orderRecoveryAvailable) return null;
    if (tag === "div" && props.style?.minHeight === "340px" && board.artboardName === "V2-Cont") {
      return upcoming ? { props: { ...props, className: "eps-account-upcoming" }, children } : null;
    }
    if (tag === "span" && text === "tideline 2027") return { props, children: [upcoming?.name] };
    if (tag === "span" && text.startsWith("Porțile se deschid vineri")) {
      return { props, children: upcoming ? [`${eventDates(upcoming)} · ${eventPlace(upcoming)}`] : [] };
    }
    if (tag === "img" && props.style?.position === "absolute" && props.style?.opacity === ".55") {
      return upcoming?.image ? { props: { ...props, src: upcoming.image }, children } : null;
    }
    if (tag === "aside" && props["aria-live"] === "polite") {
      if (!accountTickets.length) return null;
      props.className = "eps-account-ticket-detail";
    }
    if (tag === "div" && props.className === "fan") {
      if (!accountTickets.length) return { tag: "p", props: { className: "eps-account-empty" },
        children: [hasTickets ? "Nu ai bilete pentru evenimentele următoare." : "Nu ai încă bilete."] };
      return { tag: "div", props: {}, children: [
        h("div", { ...props, key: "fan", className: "fan eps-account-ticket-fan" }, ...children),
        h("ul", { key: "mobile", className: "eps-account-ticket-list", "aria-label": "Biletele următoare" },
          ...accountTickets.map(ticket => {
            const event = board.resources.events[ticket.eventId];
            return h("li", { key: ticket.ticketId }, h("a", { href: ticketHref(ticket.ticketId) },
              event?.image && h("img", { src: event.image, width: 48, height: 54, alt: "", loading: "lazy" }),
              h("span", { className: "eps-account-ticket-info" }, h("strong", null, ticket.eventTitle ?? event?.name),
                h("span", null, event ? eventDates(event) : undefined),
                h("span", null, accessLabel[ticket.accessType] ?? ticket.accessType)),
              h("span", { className: "eps-account-ticket-arrow", "aria-hidden": true }, "›")));
          })),
      ] };
    }
    if (tag === "section" && props["aria-labelledby"] === "orders" && !accountOrders.length) {
      const heading = Children.toArray(children).find(child => child?.type === "h2");
      return { props, children: [heading, h("p", { key: "empty-orders", className: "eps-account-empty" }, "Nu ai încă comenzi.")] };
    }
    if (tag === "span" && text === "5 BILETE · 2 EVENIMENTE") {
      if (!accountTickets.length) return null;
      return { props, children: [accountTickets.length === 1 ? "URMĂTORUL BILET" : `URMĂTOARELE ${accountTickets.length} BILETE`] };
    }
    if (text === "Ieși din cont") props.onClick = event => {
      event.preventDefault();
      void signOut(board);
    };
  }
  if (route === "order" && order && tickets) {
    const editing = activeTicket(board);
    if (props["aria-label"] === "E-mailul comenzii") {
      if (!tickets.some(item => item.invitationsAvailable)) return null;
      props.style = { ...props.style, order: tickets.length + 1 };
    }
    if (tag === "article") {
      if (props["aria-labelledby"] === "b4") return editing ? { props: { ...props, key: editing.ticketId,
        style: { ...props.style, order: tickets.indexOf(editing) + 1 } }, children } : null;
      if (text.startsWith("Bilet 1 din 4")) return { tag: "div", props: { className: "eps-order-ticket-list" }, children: summaryCards(board) };
      return null;
    }
    if (props.id === "b4" && editing) {
      const index = tickets.findIndex(({ ticketId }) => ticketId === editing.ticketId) + 1;
      return { props, children: [`Bilet ${index} din ${tickets.length}`] };
    }
    if (tag === "input" && ["p4f", "p4l", "p4e"].includes(props.id)) {
      const field = { p4f: "firstName", p4l: "lastName", p4e: "email" }[props.id];
      props.defaultValue = editing?.attendee?.[field] ?? "";
      props.required = true;
      props.maxLength = props.id === "p4e" ? 254 : 100;
      props.autoComplete = "off";
    }
    if (props.className === "eps-order-required-fields") {
      const fields = editing ? attendeeFields(editing, "order-attendee-field") : [];
      return fields.length ? { props: { ...props, style: { display: "grid", gap: 10 } },
        children: fields.map(({ id, field, label }) => attendeeInput(id, label, editing.attendee?.requiredFields?.[field], 250)) } : null;
    }
    if (props["data-eps-click"] === "sendInvitation") props.disabled = pending;
    if (props["data-eps-click"] === "save") {
      props.disabled = pending;
      if (editing && text === "Salvează participantul") {
        return { tag: "div", props: { style: { display: "grid", gap: 10 } }, children: [
          h("button", { ...props, key: "save" }, ...children),
          h("button", { key: "cancel", type: "button", style: buttonStyle, disabled: pending,
            onClick: () => board.updateResources({ editTicketId: undefined }) }, "Renunță"),
        ] };
      }
    }
    if (text === "Asignează participantul" && editing?.assignmentStatus === "ASSIGNED") {
      return { props, children: ["Schimbă titularul"] };
    }
    if (text === "Comanda TDL-3814") return { props, children: [`Comanda ${order.orderReference ?? order.orderId}`] };
    if (text.startsWith("Tideline 2027 · 4 × Golden Circle") || text === "Tideline 2027 · Golden Circle · 4 zile") {
      return { props, children: [`${order.eventTitle ?? ""} · ${order.quantity} × ${accessLabel[order.accessType] ?? order.accessType} · ${money(order.totalMinor)}`] };
    }
    if (text.startsWith("Asignează toate biletele până") || text.startsWith("L-am trimis la io")) return null;
    if (text === "BILET 4 · GOLDEN CIRCLE" && editing) return { props, children: [accessLabel[editing.accessType] ?? editing.accessType] };
  }
  if (["ticket", "gate-ticket"].includes(route) && ticket) {
    if (tag === "svg" && props.role === "img" && props["aria-label"]?.includes("QR")) {
      if (!ticket.qrImage?.startsWith("data:image/png;base64,")) return null;
      return { tag: "img", props: { width: props.width, height: props.height, src: ticket.qrImage, alt: "Cod QR pentru acces", style: { maxWidth: "100%", objectFit: "contain" } }, children: [] };
    }
    if (tag === "button" && text.includes("Descarcă PDF")) {
      props.onClick = () => window.location.assign(`/v1${ticketPath(ticket.ticketId)}/document`);
    }
    if (tag === "main" && ticket.admissionStatus === "ACTION_REQUIRED") children.push(ticketActions(board));
    if (tag === "h1") return { props, children: [ticket.eventTitle ?? event?.name ?? "Bilet"] };
    if (text === "Golden Circle · 9–12 iulie · Poarta Nord") {
      const sub = [accessLabel[ticket.accessType] ?? ticket.accessType, event ? presentDate(event.startAt, event.timeZone) : undefined, event?.venue].filter(Boolean);
      return { props, children: [sub.join(" · ")] };
    }
    if (text === "Ioana Mureșan" || text === "Ioana M.") return { props, children: [fullName(ticket.attendee) ?? "Bilet la purtător"] };
    if (["Gata de acces · check-in online finalizat", "GATA DE ACCES · CHECK-IN ONLINE FĂCUT"].includes(text)
        && ticket.onlineCheckIn === "NOT_REQUIRED") {
      return { props, children: [Children.toArray(children).find(child => child.type === "svg"), "Gata de acces"] };
    }
    if (text.startsWith("TDL-3814-1")) return { props, children: [ticket.ticketReference ?? ticket.ticketId] };
    if (text === "Bilet 1 din 4") return { props, children: ["Bilet"] };
    if (text.startsWith("Accesul a fost înregistrat")) {
      const entry = entryTime(ticket.scannedAt, event?.timeZone);
      return { props, children: [entry ? `Accesul a fost înregistrat pe ${entry.date}.` : "Accesul a fost înregistrat."] };
    }
    if (text === "09.07 · 17:42") {
      const entry = entryTime(ticket.scannedAt, event?.timeZone);
      return entry ? { props, children: [entry.stamp] } : null;
    }
    if (text.startsWith("A fost anulat pe 2 decembrie")) return null;
    if (props.href === "/order/") props.href = ticket.orderId ? orderHref(ticket.orderId) : "/cont/";
  }
  return { props, children };
}

async function signOut(board) {
  if (board.resources.signingOut) return;
  board.updateResources({ signingOut: true, error: undefined });
  try {
    const { redirectUrl } = await mutate("/auth/logout", {}, { signal: board.abort.signal, account: true });
    window.location.assign(redirectUrl ?? "/");
  } catch (error) {
    board.updateResources({ signingOut: false });
    report(board, error);
  }
}
