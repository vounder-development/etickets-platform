import { Children, createElement as h } from "react";
import { ApiError, idempotencyKey, mutate, request, resetCheckoutSession, resourceLink } from "./api";
import { commerceApi } from "./api-client";
import { accessLabels, formatEventDate, saleIsActive } from "./catalog-view";
import { CheckoutSummary } from "./checkout-summary.mjs";
import { queuePollDelay, queueRetryDeadline, queueRetryDelay, useVisibleQueueTab, waitForQueueRequest } from "./queue-polling.mjs";
import { eventHref, eventPath, money, orderHref, plainText, report, value } from "./view-data.mjs";

const queueClosed = {
  SOLD_OUT: "Biletele s-au epuizat.",
  CLOSED: "Vânzarea pentru acest eveniment este închisă.",
  EXPIRED: "Accesul la vânzare a expirat. Alege din nou biletele.",
};
const orderTerminal = {
  EXPIRED: "Rezervarea a expirat.",
  REFUND_PENDING: "Rambursarea este în curs.",
  REFUNDED: "Plata a fost rambursată.",
  SUPPORT_REVIEW: "Comanda este verificată de echipa EPS.",
};
const sandboxTerminal = {
  PAYMENT_FAILED: ["Plata a fost refuzată", "Alege din nou biletele de pe pagina evenimentului."],
  EXPIRED: ["Rezervarea a expirat", "Alege din nou biletele de pe pagina evenimentului."],
  REFUND_PENDING: ["Rambursare în curs de verificare", "NETOPIA a confirmat plata după expirarea rezervării. Biletele nu au fost emise."],
  REFUNDED: ["Plata de test a fost rambursată", "NETOPIA a confirmat rambursarea."],
  SUPPORT_REVIEW: ["Plata necesită verificare", "EPS verifică starea tranzacției în NETOPIA."],
};
const sandboxHost = "https://secure-sandbox.netopia-payments.com";
const receiptDate = new Intl.DateTimeFormat("ro-RO", { timeZone: "Europe/Bucharest", dateStyle: "short", timeStyle: "short" });
const holdTime = new Intl.DateTimeFormat("ro-RO", { timeZone: "Europe/Bucharest", hour: "2-digit", minute: "2-digit" });
const ticketQuantity = (quantity) => `${quantity} ${quantity === 1 ? "bilet" : "bilete"}`;
const resourceId = /^[A-Za-z0-9_-]{1,128}$/u;
const expiredMessage = "Rezervarea a expirat. Alege din nou biletele.";
const paymentStatusHref = (id) => resourceLink("/payment-verification/", { id });
const receiptHref = (id) => resourceLink("/payment-confirmed/", { id });
const confirmingPayment = "Se confirmă plata…";
const buyerFields = { fn: "firstName", ln: "lastName", em: "email", ph: "phone" };
const isOrderPreview = (resource) => resource?.checkoutMode === "ORDER_PREVIEW";
const isSandboxCheckout = (resource) => resource?.checkoutMode === "NETOPIA_SANDBOX";
const resumesAttachedOrder = (resource) => isOrderPreview(resource) || isSandboxCheckout(resource);
const isReceiptConfirmed = (order) => ["TICKETS_ISSUING", "TICKETS_READY"].includes(order.status) &&
  (!isSandboxCheckout(order) || order.paymentStatus === "CAPTURED");

function validSelection({ offerId, offerVersion, quantity }) {
  return typeof offerId === "string" && resourceId.test(offerId) && Number.isSafeInteger(offerVersion) && offerVersion >= 1 &&
    Number.isInteger(quantity) && quantity >= 1 && quantity <= 8;
}

function bookingBack({ eventSlug, reservation, bookingSelection }) {
  if (!resourceId.test(eventSlug ?? "")) return { href: "/evenimente/", label: "Înapoi la evenimente" };
  const selection = reservation ?? bookingSelection;
  const { offerId, offerVersion, quantity } = selection && validSelection(selection) ? selection : {};
  return { href: resourceLink("/event/", { slug: eventSlug, offerId, offerVersion, quantity }), label: "Înapoi la eveniment" };
}

function bookingHeader(board, props, children) {
  const { href, label } = bookingBack(board.resources);
  const back = h("a", {
    href, "aria-label": label,
    style: { display: "inline-flex", alignItems: "center", gap: 6, minHeight: 44, color: "inherit", fontWeight: 700, textDecoration: "none" },
  },
  h("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.2,
    strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d: "M19 12H5m7 7-7-7 7-7" })),
  "Înapoi");
  const [title, ...rest] = Children.toArray(children);
  return { props, children: [h("div", { style: { display: "flex", alignItems: "center", gap: 12 } }, back, title), ...rest] };
}

export function stopTimer(board) {
  window.clearTimeout(board.pollTimer);
}

function schedule(board, callback, delay) {
  if (!board.abort.signal.aborted) {
    stopTimer(board);
    board.pollTimer = window.setTimeout(callback, Math.max(1000, delay ?? 2000));
  }
}

function storeAttempt(name, attempt) {
  window.history.replaceState({ ...window.history.state, [name]: attempt }, "");
  return attempt;
}

function enterQueue(board, query) {
  const eventId = query.get("eventId") ?? "";
  const offerId = query.get("offerId") ?? "";
  const selected = {
    eventId,
    offerId,
    offerVersion: Number(query.get("offerVersion")),
    quantity: Number(query.get("quantity")),
  };
  if (resourceId.test(eventId)) board.updateResources({ eventSlug: eventId });
  if (!resourceId.test(eventId) || !validSelection(selected)) {
    board.updateResources({ block: true, error: "Alege biletele de pe pagina evenimentului." });
    return;
  }
  board.updateResources({ bookingSelection: selected });

  const endpoint = `${eventPath(eventId)}/queue`;
  const retryDeadline = queueRetryDeadline(eventId);
  const signature = JSON.stringify(selected);
  const previous = window.history.state?.epsQueueAttempt;
  let attempt = previous?.signature === signature ? previous : storeAttempt("epsQueueAttempt", {
    signature, joinKey: idempotencyKey(), holdKey: idempotencyKey(),
  });
  let nextStep = join;
  let nextAt = 0;
  let failures = 0;
  let rejoined = false;
  let renewedSession = false;

  function rejoin() {
    board.updateResources({ existingCheckout: undefined });
    nextStep = join;
    nextAt = 0;
    failures = 0;
  }

  async function run(signal) {
    while (nextStep && !signal.aborted) {
      await waitForQueueRequest(() => Math.max(nextAt, retryDeadline.read()), signal);
      if (signal.aborted) return;
      try {
        await nextStep(signal);
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError) {
          if (!renewedSession && ["SESSION_REQUIRED", "FORBIDDEN"].includes(error.code)) {
            renewedSession = true;
            resetCheckoutSession();
            rejoin();
            continue;
          }
          if (!rejoined && ["WAITING_ROOM_REQUIRED", "PERMIT_EXPIRED", "RESERVATION_EXPIRED"].includes(error.code)) {
            rejoined = true;
            rejoin();
            continue;
          }
          if (error.status < 500 && error.status !== 429 && !["ADMISSION_BUSY", "RESERVATION_BUSY", "INVENTORY_UNAVAILABLE"].includes(error.code)) {
            nextStep = undefined;
            report(board, error, true);
            return;
          }
        }
        failures++;
        const retryAfter = error instanceof ApiError ? error.retryAfterMs : undefined;
        nextAt = Date.now() + queueRetryDelay(failures, retryAfter);
        retryDeadline.record(nextAt);
        board.updateResources({ reconnect: true });
      }
    }
  }

  async function reserve(signal) {
    const response = await commerceApi.reserve(selected, { signal, key: attempt.holdKey });
    openCheckout(response.reservationId, signal);
  }

  function checkoutLink(id) {
    return resourceLink("/checkout/", { id, slug: attempt.eventSlug ?? eventId });
  }

  function openCheckout(id, signal) {
    if (signal.aborted) return;
    nextStep = undefined;
    window.location.replace(checkoutLink(id));
  }

  async function resumeReservation(id, signal) {
    const current = await commerceApi.reservation(id, signal);
    if (signal.aborted) return;
    board.updateResources({ existingCheckout: checkoutLink(id) });
    if (!current.orderId && !(isHeldOffer(current, { offerId, version: selected.offerVersion }) && current.quantity === selected.quantity)) {
      const replacement = { offerId, offerVersion: selected.offerVersion, quantity: selected.quantity, version: current.version };
      const replacementSignature = JSON.stringify([id, replacement]);
      if (attempt.replacement?.signature !== replacementSignature) {
        attempt = storeAttempt("epsQueueAttempt", { ...attempt, replacement: { signature: replacementSignature, key: idempotencyKey() } });
      }
      await commerceApi.replace(id, replacement, { signal, key: attempt.replacement.key });
    }
    openCheckout(id, signal);
  }

  function blockQueue(error) {
    nextStep = undefined;
    board.updateResources({ block: true, error });
  }

  function admit(status, signal) {
    if (signal.aborted) return;
    if (queueClosed[status.state]) {
      blockQueue(queueClosed[status.state]);
      return;
    }
    board.updateResources({ queue: status, reconnect: false, queueUpdatedAt: new Date().toISOString() });
    if (status.state === "ADMITTED") {
      nextAt = 0;
      if (resourceId.test(status.reservationId ?? "")) {
        nextStep = activeSignal => resumeReservation(status.reservationId, activeSignal);
        return;
      }
      if (attempt.permitExpiresAt !== status.permitExpiresAt) {
        attempt = storeAttempt("epsQueueAttempt", { ...attempt, permitExpiresAt: status.permitExpiresAt, holdKey: idempotencyKey() });
      }
      nextStep = reserve;
      return;
    }
    nextAt = Date.now() + queuePollDelay(status.nextPollMs);
    nextStep = async activeSignal => admit(await request(endpoint, activeSignal), activeSignal);
  }

  async function join(signal) {
    const event = await request(eventPath(eventId), signal);
    if (signal.aborted) return;
    if (event.eventId !== eventId) {
      blockQueue("Evenimentul nu este disponibil.");
      return;
    }
    const offer = event.offers.find(({ offerId }) => offerId === selected.offerId);
    board.updateResources({ event, eventSlug: event.slug, queueChoice: { offer, quantity: selected.quantity } });
    if (!saleIsActive(event)) {
      blockQueue(queueClosed[event.saleState] ?? "Vânzarea nu este disponibilă momentan.");
      return;
    }
    if (offer?.version !== selected.offerVersion || selected.quantity > offer.maxQuantity) {
      blockQueue("Oferta s-a schimbat. Verifică din nou prețul și disponibilitatea.");
      return;
    }
    attempt = storeAttempt("epsQueueAttempt", { ...attempt, eventSlug: event.slug });
    admit(await mutate(endpoint, {}, { signal, key: attempt.joinKey }), signal);
  }

  useVisibleQueueTab({ eventId, signal: board.abort.signal, run,
    onWaiting: queueInOtherTab => board.updateResources({ queueInOtherTab }), onError: error => report(board, error, true) });
}

function timeLeft(reservation) {
  return Math.max(0, Math.ceil((Date.parse(reservation.expiresAt) - Date.now()) / 1000)) || 0;
}

function trackExpiry(board) {
  const remainingSeconds = timeLeft(board.resources.reservation);
  if (!remainingSeconds) {
    board.updateResources({ remainingSeconds, pending: false, block: true, error: expiredMessage });
    return;
  }
  board.updateResources({ remainingSeconds });
  schedule(board, () => trackExpiry(board), 1000);
}

function resumeAttachedOrder(reservation) {
  if (!resumesAttachedOrder(reservation) || !resourceId.test(reservation.orderId ?? "")) return false;
  const destination = isSandboxCheckout(reservation) ? receiptHref : paymentStatusHref;
  window.location.replace(destination(reservation.orderId));
  return true;
}

async function readCheckout(board, id, loadProfile = false) {
  const signal = board.abort.signal;
  const profile = loadProfile ? request("/me", AbortSignal.any([signal, AbortSignal.timeout(1800)])).catch(() => undefined) : undefined;
  const reservation = await commerceApi.reservation(id, signal);
  if (signal.aborted || resumeAttachedOrder(reservation)) return false;
  board.updateResources({ eventSlug: reservation.eventId, bookingSelection: reservation });
  const [event, account] = await Promise.all([request(eventPath(reservation.eventId), signal), profile]);
  if (signal.aborted) return false;
  const buyer = account?.customerId ? { ...account.profile, email: account.email } : undefined;
  board.updateResources({ reservation, event, eventSlug: event.slug, error: undefined, block: false,
    ...(loadProfile ? { buyer } : {}) });
  trackExpiry(board);
  return true;
}

async function loadCheckout(board, query) {
  const id = query.get("id") ?? "";
  const slug = query.get("slug") ?? "";
  if (resourceId.test(slug)) board.updateResources({ eventSlug: slug });
  if (!resourceId.test(id)) {
    board.updateResources({ block: true, error: "Alege biletele de pe pagina evenimentului." });
    return;
  }
  try {
    await readCheckout(board, id, true);
  } catch (error) {
    report(board, error, true);
  }
}

function isHeldOffer(reservation, offer) {
  return offer?.offerId === reservation.offerId && offer.version === reservation.offerVersion;
}

function quantityLimit(reservation, offer) {
  return Math.min(offer.maxQuantity, offer.availability + (isHeldOffer(reservation, offer) ? reservation.quantity : 0));
}

async function replaceReservation(board, offerId, requestedQuantity) {
  const { reservation, event, pending } = board.resources;
  if (pending || !saleIsActive(event) || !timeLeft(reservation)) return;
  const offer = event.offers.find((item) => item.offerId === offerId);
  const quantity = requestedQuantity ?? reservation.quantity;
  if (!offer || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > quantityLimit(reservation, offer) ||
      (requestedQuantity !== undefined && !isHeldOffer(reservation, offer)) ||
      (isHeldOffer(reservation, offer) && quantity === reservation.quantity)) return;
  const payload = { offerId, offerVersion: offer.version, quantity, version: reservation.version };
  const signature = JSON.stringify([reservation.reservationId, payload]);
  const previous = window.history.state?.epsHoldReplacement;
  const attempt = previous?.signature === signature ? previous : storeAttempt("epsHoldReplacement", { signature, key: idempotencyKey() });
  const signal = board.abort.signal;
  board.updateResources({ pending: true, error: undefined });
  const refresh = async (current) => {
    if (signal.aborted || resumeAttachedOrder(current)) return;
    const latest = await request(eventPath(current.eventId), signal).catch(() => event);
    if (!signal.aborted) board.updateResources({ reservation: current, event: latest });
  };
  try {
    const updated = await commerceApi.replace(reservation.reservationId, payload, { signal, key: attempt.key });
    await refresh(updated);
  } catch (error) {
    if (signal.aborted) return;
    const code = error instanceof ApiError ? error.code : undefined;
    if (code === "RESERVATION_CHANGED") {
      try {
        await refresh(await commerceApi.reservation(reservation.reservationId, signal));
      } catch (readError) {
        report(board, readError, true);
        return;
      }
    } else if (["OFFER_CHANGED", "OUT_OF_STOCK", "SALE_CLOSED"].includes(code)) {
      await refresh(reservation);
    }
    if (timeLeft(board.resources.reservation)) report(board, error, ["RESERVATION_EXPIRED", "NOT_FOUND"].includes(code));
  } finally {
    if (!signal.aborted) {
      board.updateResources({ pending: false });
      if (!board.resources.block) trackExpiry(board);
    }
  }
}

function payOrder(order) {
  if (!isOrderPreview(order) && order.nextAction === "REDIRECT" && order.paymentRedirectUrl &&
      URL.canParse(order.paymentRedirectUrl, window.location.origin)) {
    const target = new URL(order.paymentRedirectUrl, window.location.origin);
    const allowed = isSandboxCheckout(order)
      ? target.origin === sandboxHost && target.pathname === "/ui/card" && !target.username && !target.password && !target.hash
      : target.origin === window.location.origin || target.protocol === "https:";
    if (allowed) {
      window.location.assign(target);
      return;
    }
  }
  const destination = isSandboxCheckout(order) ? receiptHref : paymentStatusHref;
  window.location.assign(destination(order.orderId));
}

async function submitCheckout(board) {
  const { reservation, pending } = board.resources;
  if (!reservation || reservation.checkoutMode === "HOLD_ONLY" || pending || !timeLeft(reservation)) return;
  const form = board.frame?.querySelector("form");
  if (!form?.reportValidity()) return;
  const buyer = {
    firstName: value(board, "fn"),
    lastName: value(board, "ln"),
    email: value(board, "em"),
    ...(isSandboxCheckout(reservation) ? { phone: value(board, "ph") } : {}),
  };
  if (!buyer.firstName || !buyer.lastName || !buyer.email) return;
  const payload = { reservationId: reservation.reservationId, reservationVersion: reservation.version, buyer };
  const signature = JSON.stringify(payload);
  if (board.paymentRequest?.signature !== signature) board.paymentRequest = { signature, key: idempotencyKey() };
  board.updateResources({ pending: true, error: undefined });
  const signal = board.abort.signal;
  try {
    const order = await commerceApi.startOrder(payload, { signal, key: board.paymentRequest.key });
    if (signal.aborted) return;
    if (isOrderPreview(reservation)) window.location.assign(paymentStatusHref(order.orderId));
    else payOrder(order);
  } catch (error) {
    if (signal.aborted) return;
    const code = error instanceof ApiError ? error.code : undefined;
    const changed = code === "RESERVATION_CHANGED" || code === "ORDER_EXISTS";
    if (resumesAttachedOrder(reservation) && (changed || !(error instanceof ApiError) || error.status >= 500)) {
      try {
        if (!await readCheckout(board, reservation.reservationId)) return;
      } catch (readError) {
        if (changed) {
          report(board, readError, true);
          return;
        }
      }
    }
    board.updateResources({ pending: false });
    if (!board.resources.block) report(board, error, code === "RESERVATION_EXPIRED");
  }
}

async function pollOrder(board, id) {
  const receiptPage = board.props.route === "payment-confirmed";
  try {
    const order = await commerceApi.order(id, board.abort.signal);
    const sandbox = isSandboxCheckout(order);
    const confirmed = isReceiptConfirmed(order);
    if (receiptPage && !sandbox && !confirmed) {
      window.location.replace(paymentStatusHref(id));
      return;
    }
    if (receiptPage && sandbox && order.nextAction === "RETRY_PAYMENT") {
      window.location.replace(paymentStatusHref(id));
      return;
    }
    board.updateResources({ order, block: false, error: undefined });
    if (isOrderPreview(order)) return;
    const failed = sandbox ? Boolean(sandboxTerminal[order.status]) : order.status === "PAYMENT_FAILED";
    const st = failed ? "fail" : confirmed ? "success" : "pending";
    if (board.state.st && board.state.st !== st) {
      if (st === "pending") board.setState({ st });
      else board.resolve(st);
    }
    const returnedFromSandbox = sandbox && order.nextAction === "REDIRECT" && board.resources.pspReturn;
    if (order.nextAction === "WAIT" || returnedFromSandbox) {
      schedule(board, () => pollOrder(board, id), sandbox && receiptPage ? 1500 : order.nextPollMs);
    } else if (order.nextAction === "RETRY_PAYMENT" && order.reservationExpiresAt) {
      schedule(board, () => pollOrder(board, id), Date.parse(order.reservationExpiresAt) - Date.now() + 250);
    }
  } catch (error) {
    if (board.abort.signal.aborted) return;
    const transient = !(error instanceof ApiError) || error.retryable || error.status === 429;
    if (!transient || !receiptPage) report(board, error, !board.resources.order || receiptPage);
    if (transient) schedule(board, () => pollOrder(board, id), 4000);
  }
}

async function retryPayment(board) {
  const { order, pending } = board.resources;
  if (pending || isOrderPreview(order) || order?.nextAction !== "RETRY_PAYMENT") return;
  const previousAttemptId = order.retryAttemptId;
  const signature = JSON.stringify([order.orderId, previousAttemptId ?? "local"]);
  const previous = window.history.state?.epsPaymentRetry;
  const attempt = previousAttemptId
    ? previous?.signature === signature ? previous : storeAttempt("epsPaymentRetry", { signature, key: idempotencyKey() })
    : { key: board.retryKey ??= idempotencyKey() };
  board.updateResources({ pending: true, error: undefined });
  try {
    const next = await commerceApi.retry(order.orderId, { previousAttemptId }, { signal: board.abort.signal, key: attempt.key });
    payOrder(next);
  } catch (error) {
    board.updateResources({ pending: false });
    if (error instanceof ApiError && ["RESERVATION_EXPIRED", "PAYMENT_NOT_RETRYABLE"].includes(error.code)) {
      await pollOrder(board, order.orderId);
      if (board.resources.order?.nextAction !== "RETRY_PAYMENT") return;
    }
    report(board, error);
  }
}

export function mountCheckout(board, query) {
  switch (board.props.route) {
    case "queue": void enterQueue(board, query); break;
    case "checkout": void loadCheckout(board, query); break;
    case "payment-verification":
    case "payment-confirmed": {
      const id = query.get("id");
      try {
        const squad = JSON.parse(sessionStorage.getItem("epsSquadCheckout") ?? "null");
        if (resourceId.test(squad?.squadId ?? "") && resourceId.test(squad?.eventId ?? "")) board.updateResources({ squadCheckout: squad });
      } catch { /* The browser may restrict storage. */ }
      if (query.get("pspReturn") === "1") board.updateResources({ pspReturn: true });
      if (id) void pollOrder(board, id);
      else board.updateResources({ block: true, error: "Deschide comanda din cont sau din e-mailul EPS." });
      break;
    }
  }
}

export function checkoutStatus(board) {
  const { route } = board.props;
  const { queue, reconnect, reservation, order, error, block } = board.resources;
  if (route === "queue" || route === "checkout") {
    const { href, label: action } = bookingBack(board.resources);
    const back = { href, action };
    if (error && block && route === "queue" && board.resources.existingCheckout) {
      return { block: true, error, message: error, href: board.resources.existingCheckout, action: "Deschide rezervarea existentă" };
    }
    if (error && block) return { block: true, error, message: error, ...back };
    if (route === "queue" && board.resources.queueInOtherTab) {
      return { block: true, message: "Coada este deschisă în alt tab. Aici se va relua automat când tabul respectiv se închide sau trece în fundal.", ...back };
    }
    if (route === "queue" && !queue) return { block: true, message: reconnect ? "Reîncercăm conexiunea…" : "Verificăm accesul la vânzare…", ...back };
    if (route === "checkout" && !reservation) return { block: true, message: "Încărcăm rezervarea…", ...back };
  }
  if (route.startsWith("payment-")) {
    const sandbox = isSandboxCheckout(order);
    if (sandbox && order.status === "TICKETS_ISSUING") {
      return { block: true, heading: "Plata a fost confirmată", message: "Biletele se emit. Pagina se va actualiza automat." };
    }
    if (error && block && (sandbox || board.resources.pspReturn)) {
      return { block: true, error, message: error, href: "/evenimente/", action: "Înapoi la evenimente" };
    }
    if ((error && block) || (order && !resumesAttachedOrder(order) && orderTerminal[order.status] && order.status !== "REFUND_PENDING")) {
      return { block: true, error, message: error ?? orderTerminal[order.status], href: "/find-order/", action: "Găsește comanda" };
    }
    if (route === "payment-confirmed" && (!order || sandbox && !isReceiptConfirmed(order))) {
      const terminal = sandboxTerminal[order?.status];
      if (terminal) return { block: true, heading: terminal[0], message: terminal[1],
        href: eventHref(order.eventId), action: "Înapoi la eveniment" };
      if (order?.nextAction === "REDIRECT" && !board.resources.pspReturn) {
        return { block: true, message: "Plata este disponibilă.", href: paymentStatusHref(order.orderId), action: "Continuă plata" };
      }
      return { block: true, message: confirmingPayment };
    }
    if (!order) return { block: true, message: "Încărcăm comanda…" };
  }
  return null;
}

export function checkoutValues(board, values) {
  const { queue, reconnect, reservation, order, pending } = board.resources;
  if (queue) {
    const digits = (text) => Array.from(text, (ch, index) => ({ ch, cls: ch === "." ? "sep" : "flap", key: `${index}:${ch}` }));
    const position = queue.positionEstimate?.toLocaleString("ro-RO") ?? "—";
    const range = queue.etaRange;
    const estimate = range ? String(Math.max(1, Math.ceil(range.maxSeconds / 60))) : "—";
    const admitted = queue.state === "ADMITTED";
    const paused = queue.state === "PAUSED";
    return {
      ...values, waiting: !admitted, admitted, reconnect: Boolean(reconnect),
      eyebrow: admitted ? "Admis" : paused ? "Admitere în pauză" : "Coadă activă",
      heading: admitted ? "Se rezervă biletele" : values.heading,
      posText: position, posDigits: digits(position), etaText: range ? `circa ${estimate} minute` : "Timp în curs de estimare",
      etaDigits: digits(estimate),
    };
  }
  if (reservation) return {
    ...values, unit: money(reservation.unitPriceMinor), total: money(reservation.totalMinor),
    canPay: reservation.checkoutMode !== "HOLD_ONLY", showChange: false,
  };
  if (!order) return values;
  if (isOrderPreview(order)) {
    const expired = order.status === "EXPIRED";
    const label = expired ? "Comandă de test expirată" : "Comandă de test înregistrată";
    return {
      ...values, pending: true, success: false, fail: false, iconLabel: label, label,
      apClass: expired ? "apw no" : "apw ok", apKey: `preview-${order.status}`,
      apStroke: `stroke: ${expired ? "#EF233C" : "#30D158"}`, apOk: !expired, apFail: expired,
      sub: "Plata este indisponibilă în mediul de test.",
    };
  }
  if (board.props.route === "payment-confirmed") {
    const issued = order.status === "TICKETS_READY";
    const confirmation = isSandboxCheckout(order)
      ? `NETOPIA a confirmat plata de test de ${money(order.totalMinor)} pentru comanda ${order.orderReference}.`
      : `Am încasat ${money(order.totalMinor)} pentru comanda ${order.orderReference ?? order.orderId}.`;
    return {
      ...values, issued, issuing: !issued, code: order.orderReference ?? order.orderId,
      heading: issued ? "biletele sunt ale tale" : "emitem biletele",
      lead: `${confirmation} ${issued ? "Biletele sunt emise." : "Biletele sunt în curs de emitere."}`,
    };
  }
  if (isSandboxCheckout(order)) {
    const terminal = sandboxTerminal[order.status];
    if (terminal && order.nextAction === "RETRY_PAYMENT" && order.reservationExpiresAt) {
      return { ...values, retry: () => retryPayment(board), label: terminal[0], iconLabel: terminal[0],
        sub: `Biletele rămân rezervate până la ${holdTime.format(new Date(order.reservationExpiresAt))}.` };
    }
    if (terminal) return { ...values, label: terminal[0], iconLabel: terminal[0], sub: terminal[1] };
    if (values.success) return {
      ...values, label: "Plată de test confirmată", sub: `NETOPIA a confirmat plata de test de ${money(order.totalMinor)}.`,
    };
    if (order.paymentStatus === "AUTHORIZED") return {
      ...values, label: "Plată autorizată", sub: "NETOPIA a autorizat plata. Așteptăm confirmarea finală.",
    };
    if (order.status === "PAYMENT_STARTING") return {
      ...values, label: "Se inițiază plata", sub: "Pregătim pagina de plată NETOPIA Sandbox.",
    };
    if (order.nextAction === "REDIRECT" && !board.resources.pspReturn) return {
      ...values, label: "Plata este disponibilă", sub: "Continuă pe pagina de plată NETOPIA Sandbox.",
    };
    return { ...values, sub: "Așteptăm confirmarea plății de la NETOPIA." };
  }
  return {
    ...values,
    retry: () => retryPayment(board),
    sub: orderTerminal[order.status] ??
      (values.success ? `Am încasat ${money(order.totalMinor)}.`
        : values.fail ? "Banca a refuzat tranzacția."
        : "Așteptăm confirmarea plății."),
    label: order.status === "REFUND_PENDING" ? "Rambursare în curs" : values.label,
    pending: values.pending && !pending,
  };
}

function buyerConfirmation(board, buyer) {
  return h("div", { className: "eps-checkout-buyer-complete", key: "buyer-complete" },
    h("svg", { viewBox: "0 0 48 48", width: 44, height: 44, fill: "none", "aria-hidden": true },
      h("circle", { cx: 24, cy: 24, r: 20, pathLength: 1, transform: "rotate(-90 24 24)" }),
      h("path", { d: "M15 24l6 6 12-13", pathLength: 1 })),
    h("div", null, h("strong", null, "Date completate din cont"), h("span", null, `${buyer.firstName} ${buyer.lastName}`)),
    h("button", { type: "button", "aria-controls": "checkout-buyer", "aria-label": "Modifică datele cumpărătorului",
      onClick: () => board.setState({ editBuyer: true }, () => board.frame?.querySelector("#fn")?.focus()) }, "Modifică"));
}

export function checkoutElement(board, tag, props, _scope, children) {
  const route = board.props.route;
  const click = props["data-eps-click"];
  const text = plainText(children);
  const { order, event, reservation, pending, queue, queueChoice, queueUpdatedAt, remainingSeconds = 0, buyer } = board.resources;
  if (tag === "header" && (route === "queue" || route === "checkout")) return bookingHeader(board, props, children);
  if (tag === "header" && board.artboardName === "V2-Plata-Confirmata") return null;
  if (route === "queue") {
    if (click === "admit" || props.href === "/checkout/") return null;
    if (text === "Tideline 2027") return { props, children: [event?.name] };
    if (text.startsWith("4 × Golden Circle · 4 zile.")) {
      return { props, children: [`${queueChoice.quantity} × ${queueChoice.offer.name}. Prețul și locurile le confirmăm la rezervare.`] };
    }
    if (text === "Actualizat acum 8 secunde") {
      return { props, children: [`Actualizat la ${formatEventDate(event, queueUpdatedAt, { timeStyle: "short" })}`] };
    }
    if (text === "Conexiunea a revenit. Ți-am recuperat locul din coadă.") {
      const icon = Children.toArray(children).find((child) => child.type === "svg");
      return { props, children: [icon, "Verificăm din nou conexiunea. Ține pagina deschisă."] };
    }
    if (text === "E rândul tău. Ai 10 minute să rezervi biletele.") {
      return { props, children: ["Îți confirmăm selecția și locurile disponibile."] };
    }
    if (queue?.state === "PAUSED" && text === "Ține pagina deschisă. Îți spunem când poți continua.") {
      return { props, children: ["Admiterea este momentan în pauză. Ține pagina deschisă."] };
    }
  }
  if (route === "checkout" && reservation && event) {
    const holdOnly = reservation.checkoutMode === "HOLD_ONLY";
    const preview = isOrderPreview(reservation);
    const sandbox = isSandboxCheckout(reservation);
    const collapsed = Boolean(board.artboardName === "V2-Checkout" && !holdOnly && !preview && !board.state.editBuyer &&
      buyer?.firstName && buyer.lastName && buyer.email && (!sandbox || buyer.phone));
    if (holdOnly && tag === "main") props["data-eps-hold-only"] = "";
    if (props.role === "timer") {
      const time = [Math.floor(remainingSeconds / 60), remainingSeconds % 60].map((period) => String(period).padStart(2, "0")).join(":");
      const icon = Children.toArray(children).find((child) => child.type === "svg");
      return { props: { ...props, "aria-label": `Rezervarea expiră în ${Math.floor(remainingSeconds / 60)} minute și ${remainingSeconds % 60} secunde` }, children: [icon, time] };
    }
    if ((holdOnly || preview) && tag === "h1") {
      const accent = Children.toArray(children).find((child) => child.type === "span");
      return { props, children: [holdOnly ? "Rezervare confirmată" : "Verifică rezervarea", accent] };
    }
    if (holdOnly && tag === "form") return null;
    if ((holdOnly || preview) && text.startsWith("Datele cardului le introduci")) {
      return { props: { ...props, role: "status" }, children: [holdOnly ? "Biletele rămân rezervate până expiră timpul afișat." : "Plata este indisponibilă în mediul de test."] };
    }
    if (sandbox && text.startsWith("Datele cardului le introduci")) {
      return { props, children: ["Introdu datele unui card de test pe pagina NETOPIA Sandbox."] };
    }
    if (sandbox && text.startsWith("Pe acest e-mail trimitem comanda")) {
      return { props, children: ["Folosește date de test. Poți deschide biletele după confirmarea plății, în acest browser."] };
    }
    if (preview && text.startsWith("Pe acest e-mail trimitem comanda")) {
      return { props, children: ["Completează datele cumpărătorului pentru comanda de test."] };
    }
    if (preview && tag === "span" && text.startsWith("Accept termenii EPS")) {
      return { props, children: ["Confirm înregistrarea comenzii de test."] };
    }
    if (tag === "form") {
      props.id = "checkout-buyer";
      props.onSubmit = (e) => { e.preventDefault(); void submitCheckout(board); };
      if (collapsed) {
        props.hidden = true;
        props.style = { ...props.style, display: "none" };
      }
    }
    if (tag === "input" && Object.hasOwn(buyerFields, props.id)) {
      props.defaultValue = buyer?.[buyerFields[props.id]] ?? "";
      props.required = props.id !== "ph" || sandbox;
    }
    if (sandbox && tag === "label" && props.htmlFor === "ph") return { props, children: ["Telefon"] };
    if (sandbox && tag === "input" && props.id === "ph") {
      props.required = true;
      props.maxLength = 32;
    }
    if (tag === "input" && props.type === "checkbox") {
      props.defaultChecked = false;
      props.required = !collapsed;
    }
    if (props.className === "eps-checkout-buyer") {
      return { props, children: [collapsed ? buyerConfirmation(board, buyer) : null, ...children] };
    }
    if (collapsed && props.className === "eps-checkout-payment") {
      return { props, children: [...children, h("p", { key: "agreement", className: "eps-checkout-agreement" },
        "Prin apăsarea butonului „Plătește”, accepți ", h("a", { href: "/" }, "termenii EPS"),
        " și ", h("a", { href: bookingBack(board.resources).href }, "condițiile organizatorului"), ".")] };
    }
    if (props.href === "/payment-verification/") {
      return { tag: "button", props: { ...props, href: undefined, type: "submit", form: "checkout-buyer",
        disabled: pending || !remainingSeconds, style: { ...props.style, border: 0, fontFamily: "inherit" } },
      children: preview ? ["Creează comanda de test"] : children };
    }
    if (props.href === "/event/") props.href = bookingBack(board.resources).href;
    if (tag === "section" && props["aria-labelledby"] === "sum-t") {
      const options = event.offers.map(offer => ({
        offer, current: isHeldOffer(reservation, offer), limit: quantityLimit(reservation, offer),
      }));
      return { tag: CheckoutSummary, props: {
        event, reservation, options, heldOffer: options.find(({ current }) => current)?.offer,
        canChange: saleIsActive(event) && !pending && remainingSeconds > 0,
        pending: Boolean(pending), change: (offerId, quantity) => { void replaceReservation(board, offerId, quantity); },
      }, children: [] };
    }
  }
  if (route.startsWith("payment-") && order) {
    const preview = isOrderPreview(order);
    const sandbox = isSandboxCheckout(order);
    if (route === "payment-confirmed") {
      if (sandbox && tag === "main") props["data-eps-sandbox-receipt"] = "";
      if (sandbox && tag === "div" && props.role === "img" && props.className === "apw ok") {
        props.style = { ...props.style, "--d": "0s" };
      }
      if (sandbox && tag === "path" && props.className === "mk") props.pathLength = 1;
      if (tag === "p" && props.role === "status") props.style = { ...props.style, overflowWrap: "anywhere" };
    }
    if (["demoOk", "demoNo", "replay"].includes(click)) return null;
    if (click === "retry") {
      if (preview || order.nextAction !== "RETRY_PAYMENT") return null;
      props.disabled = Boolean(pending);
      if (pending) return { props, children: ["Se pregătește plata…"] };
    }
    if (preview) {
      if (tag === "img" || ["09:42", "PROCESATOR", "NETOPIA Payments", "PLATĂ SECURIZATĂ PRIN NETOPIA"].includes(text)) return null;
      if (text === "verifică și plătește.") return { props, children: ["sumar comandă."] };
      if (text === "· plata comenzii TDL-3814") return { props, children: [` · comanda de test ${order.orderReference}`] };
      if (props.href === "/checkout/") return { props: { ...props, href: eventHref(order.eventId) }, children: ["Înapoi la eveniment"] };
    }
    if (route === "payment-confirmed" && props.href === "/order/" && text === "Asignează biletele") {
      const squad = board.resources.squadCheckout;
      if (order.status === "TICKETS_READY" && squad?.eventId === order.eventId) {
        return { tag: "div", props: { style: { display: "grid", gap: 10 } }, children: [
          h("a", { ...props, key: "tickets", href: orderHref(order.orderId) }, "Vezi biletele"),
          h("a", { ...props, key: "squad", href: resourceLink("/squad/", { id: squad.squadId, tab: "tickets" }) }, "Distribuie în Squad"),
        ] };
      }
    }
    if (sandbox) {
      if (text === "NETOPIA Payments") return { props, children: ["NETOPIA Sandbox"] };
      if (text === "· plata comenzii TDL-3814") return { props, children: [` · plata comenzii ${order.orderReference}`] };
      if (text === "28.11.2026 · 19:07") return { props, children: [receiptDate.format(new Date(order.createdAt))] };
      if (text === "PLĂTIT CU CARDUL · NETOPIA") return { props, children: ["PLATĂ DE TEST · NETOPIA SANDBOX"] };
      if (text === "4 bilete emise · de asignat") {
        return { props, children: [`${ticketQuantity(order.quantity)} ${order.quantity === 1 ? "emis" : "emise"}`] };
      }
      if (text === "PÂNĂ LA 01.07") return null;
      if (text.startsWith("Spune-ne cine merge.")) return { props, children: ["Deschide biletele pentru a vedea codurile QR."] };
      if (props.href === "/order/" && text === "Asignează biletele") {
        const icon = Children.toArray(children).find((child) => child.type === "svg");
        return { props: { ...props, href: orderHref(order.orderId) }, children: ["Vezi biletele", icon] };
      }
    }
    if (props.href === "/payment-confirmed/") props.href = receiptHref(order.orderId);
    if (props.href === "/order/") props.href = orderHref(order.orderId);
    if (props.href === "/checkout/") {
      const href = eventHref(order.eventId ?? "tideline");
      if (sandbox) return { props: { ...props, href }, children: ["Înapoi la eveniment"] };
      props.href = href;
    }
    if (tag === "span" && props["aria-label"] === "TDL-3814") {
      props["aria-label"] = order.orderReference ?? order.orderId;
      if (route === "payment-confirmed") props.style = {
        ...props.style, minWidth: 0, marginInlineStart: 12, textAlign: "end", overflowWrap: "anywhere",
      };
    }
    if (text === "Tideline 2027 · 09—12.07") return { props, children: [order.eventTitle ?? "Eveniment"] };
    if (text === "TDL-3814") return { props, children: [order.orderReference ?? order.orderId] };
    if (text === "4 × Golden Circle") return { props, children: [`${order.quantity ?? 1} × ${accessLabels[order.accessType] ?? order.accessType ?? "bilet"}`] };
    if (text === "1.796 lei" || text === "1.796 LEI") return { props, children: [money(order.totalMinor)] };
    if (!preview && order.nextAction === "REDIRECT" && props.role === "status") {
      children.push(h("button", { type: "button", className: "eps-resume-payment", onClick: () => payOrder(order) }, "Continuă plata"));
    }
    if (text === "TIDELINE 2027") return { props, children: [order.eventTitle?.toUpperCase() ?? "EVENIMENT"] };
    if (text === "09—12.07" || text === "din care taxă emitere" || text === "4 × 9,00") return null;
    if (text === "4 × GOLDEN CIRCLE") return { props, children: [`${order.quantity ?? 1} × ${order.accessType ?? "BILET"}`] };
    if (text === "449,00") return { props, children: [money(order.totalMinor / (order.quantity ?? 1))] };
    if (text === "1.796,00 LEI" || text === "1.796,00 lei") return { props, children: [money(order.totalMinor)] };
    if (tag === "section" && props["aria-label"] === "E-mail") return null;
  }
  return { props, children };
}
