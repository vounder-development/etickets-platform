import { createElement as h } from "react";
import { ApiError, idempotencyKey, mutate, request, resourceLink } from "./api";
import { commerceApi } from "./api-client";
import { eventHref, eventPath, input, money, orderHref, plainText, presentDate, report, value } from "./view-data.mjs";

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

export function stopTimer(board) {
  window.clearTimeout(board.pollTimer);
}

function schedule(board, callback, delay) {
  if (!board.abort.signal.aborted) {
    stopTimer(board);
    board.pollTimer = window.setTimeout(callback, Math.max(1000, delay ?? 2000));
  }
}

function sessionKey(scope, values) {
  const name = `eps.${scope}.${values.join(".")}`;
  const existing = sessionStorage.getItem(name);
  if (existing) return existing;
  const key = idempotencyKey();
  sessionStorage.setItem(name, key);
  return key;
}

async function enterQueue(board, query) {
  const eventId = query.get("eventId") ?? "tideline";
  const eventSlug = query.get("slug") ?? eventId;
  const selected = {
    eventId,
    offerId: query.get("offerId") ?? "gc",
    offerVersion: Number(query.get("offerVersion") ?? 1),
    quantity: Number(query.get("quantity") ?? 4),
  };
  const signal = board.abort.signal;
  const endpoint = `${eventPath(eventId)}/queue`;
  const values = Object.values(selected);
  board.updateResources({ eventSlug });
  async function finishAdmission(status) {
    if (status.state === "ADMITTED") {
      const response = await commerceApi.reserve(selected, { signal, key: sessionKey("hold", values) });
      window.location.replace(resourceLink("/checkout/", { id: response.reservationId, slug: eventSlug }));
      return;
    }
    if (queueClosed[status.state]) {
      board.updateResources({ block: true, error: queueClosed[status.state] });
      return;
    }
    board.updateResources({ queue: status, error: undefined, block: false });
    schedule(board, poll, status.nextPollMs);
  }
  async function poll() {
    try {
      await finishAdmission(await request(endpoint, signal));
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 429) {
        report(board, error, true);
        return;
      }
      board.updateResources({ reconnect: true });
      schedule(board, poll, 3000);
    }
  }
  try {
    await finishAdmission(await mutate(endpoint, {}, { signal, key: sessionKey("queue", [eventId]) }));
  } catch (error) {
    report(board, error, true);
  }
}

async function loadCheckout(board, query) {
  const id = query.get("id");
  if (!id) {
    board.updateResources({ block: true, error: "Alege biletele de pe pagina evenimentului." });
    return;
  }
  try {
    const reservation = await commerceApi.reservation(id, board.abort.signal);
    const event = await request(eventPath(reservation.eventId ?? query.get("slug") ?? "tideline"), board.abort.signal);
    board.updateResources({ reservation, event, eventSlug: event.slug, error: undefined });
  } catch (error) {
    report(board, error, true);
  }
}

async function replaceReservation(board, offerId, requestedQuantity) {
  const { reservation, event, pending } = board.resources;
  if (pending) return;
  const offer = event.offers.find((item) => item.offerId === offerId);
  if (!offer || !offer.availability) return;
  const quantity = requestedQuantity ?? reservation.quantity;
  board.updateResources({ pending: true, error: undefined });
  try {
    const payload = { offerId, offerVersion: offer.version, quantity, version: reservation.version };
    const updated = await commerceApi.replace(reservation.reservationId, payload, {
      signal: board.abort.signal,
      key: sessionKey("replace", [reservation.reservationId, ...Object.values(payload)]),
    });
    board.updateResources({ reservation: updated, pending: false });
  } catch (error) {
    board.updateResources({ pending: false });
    report(board, error);
  }
}

function payOrder(order) {
  if (order.nextAction === "REDIRECT" && order.paymentRedirectUrl) {
    const target = new URL(order.paymentRedirectUrl, window.location.origin);
    if (target.origin === window.location.origin || target.protocol === "https:") {
      window.location.assign(target);
      return;
    }
  }
  window.location.assign(resourceLink("/payment-verification/", { id: order.orderId }));
}

async function submitCheckout(board) {
  const { reservation, pending } = board.resources;
  if (!reservation || pending) return;
  const form = board.frame?.querySelector("form");
  if (!form?.reportValidity()) return;
  const buyer = {
    firstName: value(board, "fn"),
    lastName: value(board, "ln"),
    email: value(board, "em"),
  };
  if (!buyer.firstName || !buyer.lastName || !buyer.email) return;
  const payload = { reservationId: reservation.reservationId, buyer };
  const signature = JSON.stringify(payload);
  if (board.paymentRequest?.signature !== signature) board.paymentRequest = { signature, key: idempotencyKey() };
  board.updateResources({ pending: true, error: undefined });
  try {
    const order = await commerceApi.startOrder(payload, { signal: board.abort.signal, key: board.paymentRequest.key });
    payOrder(order);
  } catch (error) {
    board.updateResources({ pending: false });
    report(board, error);
  }
}

async function pollOrder(board, id) {
  try {
    const order = await commerceApi.order(id, board.abort.signal);
    if (board.props.route === "payment-confirmed" && !["TICKETS_ISSUING", "TICKETS_READY"].includes(order.status)) {
      window.location.replace(resourceLink("/payment-verification/", { id }));
      return;
    }
    board.updateResources({ order, block: false, error: undefined });
    const st = order.status === "PAYMENT_FAILED" ? "fail" : ["TICKETS_ISSUING", "TICKETS_READY"].includes(order.status) ? "success" : "pending";
    if (board.state.st && board.state.st !== st) {
      if (st === "pending") board.setState({ st });
      else board.resolve(st);
    }
    if (order.nextAction === "WAIT") schedule(board, () => pollOrder(board, id), order.nextPollMs);
  } catch (error) {
    const transient = !(error instanceof ApiError) || error.retryable || error.status === 429;
    report(board, error, !board.resources.order);
    if (transient) schedule(board, () => pollOrder(board, id), 4000);
  }
}

async function retryPayment(board) {
  const { order, pending } = board.resources;
  if (pending || order?.nextAction !== "RETRY_PAYMENT") return;
  const attemptKey = board.retryKey ?? idempotencyKey();
  board.retryKey = attemptKey;
  board.updateResources({ pending: true, error: undefined });
  try {
    const next = await commerceApi.retry(order.orderId, { signal: board.abort.signal, key: attemptKey });
    payOrder(next);
  } catch (error) {
    board.updateResources({ pending: false });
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
      if (id) void pollOrder(board, id);
      else board.updateResources({ block: true, error: "Deschide comanda din cont sau din e-mailul EPS." });
      break;
    }
  }
}

export function checkoutStatus(board) {
  const { route } = board.props;
  const { queue, reservation, order, error, block, eventSlug } = board.resources;
  if (route === "queue" || route === "checkout") {
    if (error && block) return { block: true, error, message: error, href: eventHref(eventSlug ?? "tideline"), action: "Înapoi la eveniment" };
    if (route === "queue" && !queue) return { block: true, message: "Verificăm accesul la vânzare…" };
    if (route === "checkout" && !reservation) return { block: true, message: "Încărcăm rezervarea…" };
  }
  if (route.startsWith("payment-")) {
    if ((error && block) || (order && orderTerminal[order.status] && order.status !== "REFUND_PENDING")) {
      return { block: true, error, message: error ?? orderTerminal[order.status], href: "/find-order/", action: "Găsește comanda" };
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
    return {
      ...values, waiting: true, admitted: false, reconnect: Boolean(reconnect),
      eyebrow: queue.state === "PAUSED" ? "Admitere în pauză" : "Coadă activă",
      posText: position, posDigits: digits(position), etaText: range ? `circa ${estimate} minute` : "Timp în curs de estimare",
      etaDigits: digits(estimate),
    };
  }
  if (reservation) return { ...values, unit: money(reservation.unitPriceMinor), total: money(reservation.totalMinor), canPay: true, showChange: false };
  if (!order) return values;
  if (board.props.route === "payment-confirmed") {
    const issued = order.status === "TICKETS_READY";
    return {
      ...values, issued, issuing: !issued, code: order.orderReference ?? order.orderId,
      heading: issued ? "biletele sunt ale tale" : "emitem biletele",
      lead: `Am încasat ${money(order.totalMinor)} pentru comanda ${order.orderReference ?? order.orderId}. ${issued ? "Biletele sunt emise." : "Biletele sunt în curs de emitere."}`,
    };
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

export function checkoutElement(board, tag, props, _scope, children) {
  const route = board.props.route;
  const click = props["data-eps-click"];
  const text = plainText(children);
  const { order, event, reservation, pending } = board.resources;
  if (route === "queue" && click === "admit") return null;
  if (route === "checkout" && reservation && event) {
    const offer = event.offers.find(({ offerId }) => offerId === reservation.offerId);
    if (tag === "form") props.onSubmit = (e) => { e.preventDefault(); void submitCheckout(board); };
    if (tag === "input" && ["fn", "ln", "em"].includes(props.id)) {
      props.defaultValue = "";
      props.required = true;
    }
    if (tag === "input" && props.type === "checkbox") {
      props.defaultChecked = false;
      props.required = true;
    }
    if (props.href === "/payment-verification/") {
      return { tag: "button", props: { ...props, href: undefined, type: "button", disabled: pending,
        style: { ...props.style, border: 0, fontFamily: "inherit", cursor: "pointer" },
        onClick: () => submitCheckout(board) }, children };
    }
    if (props.href === "/event/") props.href = eventHref(event.slug);
    if (tag === "select" && props.id === "cat") {
      return {
        props: { ...props, value: reservation.offerId, disabled: pending,
          onChange: (e) => { void replaceReservation(board, e.currentTarget.value); } },
        children: event.offers.map((item) => h("option", {
          key: item.offerId, value: item.offerId,
          disabled: reservation.offerId !== item.offerId && item.availability < reservation.quantity,
        }, `${item.name} · ${money(item.unitPriceMinor)}`)),
      };
    }
    if (props.id === "sum-t") return { props, children: [event.name] };
    if (text === "9–12 iulie 2027 · Plaja Vadu" && event.slug !== "tideline") return { props, children: [`${presentDate(event.startAt, event.timeZone)} · ${event.venue}`] };
    if (text === "Golden Circle · 4 zile") return { props, children: [offer?.name ?? reservation.accessType] };
    if (text === "4 bilete") {
      const max = Math.min(offer?.maxQuantity ?? 1, (offer?.availability ?? 0) + reservation.quantity);
      return { props, children: [h("select", {
        value: reservation.quantity, disabled: pending, "aria-label": "Cantitate",
        onChange: (e) => { void replaceReservation(board, reservation.offerId, Number(e.currentTarget.value)); },
        style: { color: "inherit", background: "#111217", border: "1px solid #3a3e4a", borderRadius: 6, padding: "4px 8px" },
      }, Array.from({ length: max }, (_, index) => h("option", { key: index + 1, value: index + 1 }, `${index + 1} ${index === 0 ? "bilet" : "bilete"}`)))] };
    }
    if (text === "din care taxă de emitere" || text === "4 × 9 lei") return null;
  }
  if (route.startsWith("payment-") && order) {
    if (["demoOk", "demoNo", "replay"].includes(click)) return null;
    if (click === "retry" && order.nextAction !== "RETRY_PAYMENT") return null;
    if (props.href === "/payment-confirmed/") props.href = resourceLink("/payment-confirmed/", { id: order.orderId });
    if (props.href === "/order/") props.href = orderHref(order.orderId);
    if (props.href === "/checkout/") props.href = eventHref(order.eventId ?? "tideline");
    if (tag === "span" && props["aria-label"] === "TDL-3814") props["aria-label"] = order.orderReference ?? order.orderId;
    if (text === "Tideline 2027 · 09—12.07") return { props, children: [order.eventTitle ?? "Eveniment"] };
    if (text === "TDL-3814") return { props, children: [order.orderReference ?? order.orderId] };
    if (text === "4 × Golden Circle") return { props, children: [`${order.quantity ?? 1} × ${order.accessType ?? "bilet"}`] };
    if (text === "1.796 lei" || text === "1.796 LEI") return { props, children: [money(order.totalMinor)] };
    if (order.nextAction === "REDIRECT" && props.role === "status") {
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
