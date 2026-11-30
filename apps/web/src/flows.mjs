import { mountCheckout, checkoutElement, checkoutStatus, checkoutValues, stopTimer } from "./checkout-flow.mjs";
import { mountPublic, publicElement, publicValues } from "./public-flows.mjs";
import { mountTickets, ticketElement, ticketStatus, ticketValues } from "./ticket-flow.mjs";

export const connected = process.env.NEXT_PUBLIC_EPS_ARTBOARD_PREVIEW !== "1";

const desktopLayouts = new Set([
  "sheii", "queue", "checkout", "payment-verification", "payment-confirmed",
  "order", "ticket", "gate-ticket", "find-order", "ticket-invitation",
]);

export function desktopLayout(board) {
  const route = board.props.route;
  return connected && board.artboardName.startsWith("V2-") && desktopLayouts.has(route) ? route : undefined;
}

export function artboardMount(board) {
  const query = new URLSearchParams(window.location.search);
  mountPublic(board);
  mountCheckout(board, query);
  mountTickets(board, query);
  board.abort.signal.addEventListener("abort", () => stopTimer(board), { once: true });
}

export function pageState(board) {
  return checkoutStatus(board) ?? ticketStatus(board) ??
    (board.resources.error ? {
      block: board.resources.block,
      error: true,
      message: board.resources.error,
      href: board.resources.block ? "/evenimente/" : undefined,
      action: "Înapoi la evenimente",
    } : null);
}

export function artboardValues(board, values) {
  const route = board.props.route;
  if (["queue", "checkout", "payment-verification", "payment-confirmed"].includes(route)) return checkoutValues(board, values);
  if (["cont", "order", "ticket", "gate-ticket", "find-order", "ticket-invitation"].includes(route)) return ticketValues(board, values);
  return publicValues(board, values);
}

export function artboardProps(board, tag, props, scope, children) {
  const route = board.props.route;
  let result;
  if (["queue", "checkout", "payment-verification", "payment-confirmed"].includes(route)) result = checkoutElement(board, tag, props, scope, children);
  else if (["cont", "order", "ticket", "gate-ticket", "find-order", "ticket-invitation"].includes(route)) result = ticketElement(board, tag, props, scope, children);
  else result = publicElement(board, tag, props, scope, children);
  if (result) delete result.props["data-eps-click"];
  return result;
}
