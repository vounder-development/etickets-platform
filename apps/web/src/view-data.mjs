import { Children, isValidElement } from "react";
import { resourceLink } from "./api";

export const money = (minor) => `${new Intl.NumberFormat("ro-RO", {
  minimumFractionDigits: minor % 100 ? 2 : 0,
  maximumFractionDigits: 2,
}).format(minor / 100)} lei`;

export const segment = (value) => encodeURIComponent(value);
export const eventPath = (slug) => `/events/${segment(slug)}`;
export const orderPath = (id) => `/orders/${segment(id)}`;
export const ticketPath = (id) => `/tickets/${segment(id)}`;
export const reservationPath = (id) => `/reservations/${segment(id)}`;

export function boardElement(board) {
  return board.frame;
}

export function input(board, id) {
  return boardElement(board)?.querySelector(`#${id}`);
}

export function value(board, id) {
  return input(board, id)?.value.trim() ?? "";
}

export function plainText(children) {
  return Children.toArray(children).map((child) =>
    isValidElement(child) ? plainText(child.props.children) : String(child)).join("").trim();
}

export const coverProps = (style) => ({
  className: "eps-event-cover",
  style,
  "aria-hidden": true,
});

export function imageIn(children) {
  for (const child of Children.toArray(children)) {
    if (!isValidElement(child)) continue;
    if (child.type === "img") return child.props.src;
    const nested = imageIn(child.props.children);
    if (nested) return nested;
  }
}

export const selectionHref = ({ eventId, eventSlug, offerId, offerVersion, quantity }) =>
  resourceLink("/queue/", { eventId, slug: eventSlug, offerId, offerVersion, quantity });

export const eventHref = (slug) => resourceLink("/event/", { slug });
export const ticketHref = (id) => resourceLink("/ticket/", { id });
export const orderHref = (id) => resourceLink("/order/", { id });

export const failure = (error) =>
  error instanceof Error && error.message !== "Load failed" && error.message !== "Failed to fetch"
    ? error.message : "Serviciul este momentan indisponibil.";

export function report(board, error, block = false) {
  if (!board.abort.signal.aborted) board.updateResources({ error: failure(error), block });
}

export function presentDate(date, timeZone = "Europe/Bucharest") {
  return new Intl.DateTimeFormat("ro-RO", { timeZone, dateStyle: "short" }).format(new Date(date));
}
