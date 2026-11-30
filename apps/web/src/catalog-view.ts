import type { ApiResult } from "./api";
import { money } from "./view-data.mjs";

type PublicEvent = ApiResult<"event">;
type PublicOffer = PublicEvent["offers"][number];

export const typeLabels = {
  FESTIVAL: "Festival",
  CONCERT: "Concert",
  SHOW: "Spectacol",
  SPORT: "Sport",
  EXPERIENCE: "Experiență",
} satisfies Record<PublicEvent["type"], string>;

const saleLabels = {
  OPEN: "În vânzare",
  QUEUED: "În vânzare",
  PAUSED: "În pauză",
  SCHEDULED: "În curând",
  SOLD_OUT: "Epuizat",
  CLOSED: "Vânzare închisă",
} satisfies Record<PublicEvent["saleState"], string>;

export const accessLabels = {
  STANDARD: "Acces general",
  GOLDEN: "Golden Circle",
  VIP: "VIP",
  DAY: "Bilet de o zi",
} satisfies Record<PublicOffer["accessType"], string>;

export function saleIsActive(event: PublicEvent) {
  return !event.programmeOnly && (event.saleState === "OPEN" || event.saleState === "QUEUED");
}

export function availableOffers(event: PublicEvent) {
  return saleIsActive(event) ? event.offers.filter(({ availability }) => availability > 0) : [];
}

export function eventStatus(event: PublicEvent) {
  if (event.programmeOnly) return "În program";
  return saleIsActive(event) && !availableOffers(event).length ? "Indisponibil momentan" : saleLabels[event.saleState];
}

export function formatEventDate(event: Pick<PublicEvent, "timeZone">, date: string, options: Intl.DateTimeFormatOptions = { dateStyle: "short" }) {
  return eventFormatter(event, options).format(new Date(date));
}

function eventFormatter(event: Pick<PublicEvent, "timeZone">, options: Intl.DateTimeFormatOptions) {
  try {
    return new Intl.DateTimeFormat("ro-RO", { ...options, timeZone: event.timeZone });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return new Intl.DateTimeFormat("ro-RO", { ...options, timeZone: "Europe/Bucharest" });
  }
}

export function eventDates(event: Pick<PublicEvent, "startAt" | "endAt" | "timeZone" | "datePrecision">) {
  const start = new Date(event.startAt);
  const end = new Date(event.endAt);
  const date = eventFormatter(event, { dateStyle: "short" });
  const sameDate = date.format(start) === date.format(end);
  if (event.datePrecision === "DAY") return sameDate ? date.format(start) : date.formatRange(start, end);
  const singleDay = end.getTime() - start.getTime() < 24 * 60 * 60 * 1000;
  if (!sameDate && !singleDay) return date.formatRange(start, end);
  return eventFormatter(event, { dateStyle: "short", timeStyle: "short" }).format(start);
}

export function eventPlace(event: Pick<PublicEvent, "city" | "venue">) {
  return event.city === event.venue ? event.city : `${event.venue}, ${event.city}`;
}

export function eventPrice(event: PublicEvent) {
  if (event.programmeOnly) return "Vezi programul";
  const offers = availableOffers(event);
  if (offers.length) return `de la ${money(Math.min(...offers.map(({ unitPriceMinor }) => unitPriceMinor)))}`;
  if (event.saleState === "SCHEDULED" && event.saleOpensAt) {
    return `Vânzare din ${formatEventDate(event, event.saleOpensAt, { dateStyle: "short", timeStyle: "short" })}`;
  }
  return eventStatus(event);
}

export function hasProgrammeArtwork(event: PublicEvent) {
  return Boolean(event.programmeOnly && event.image);
}

export function eventCard(event: PublicEvent, index: number, titleStyle?: string) {
  const showSticker = !event.programmeOnly && !availableOffers(event).length;
  const sticker = showSticker ? eventStatus(event) : "";
  return {
    key: event.eventId,
    slug: event.slug,
    img: event.image,
    programmeArtwork: hasProgrammeArtwork(event),
    poster: hasProgrammeArtwork(event) ? undefined : event.name.toLocaleLowerCase("ro-RO"),
    titleStyle: titleStyle ?? "position:absolute;inset:16px 18px auto;color:#DFE5EB;font:800 38px/.9 Unbounded,system-ui;text-shadow:0 2px 12px #111217;overflow-wrap:anywhere",
    hasSticker: Boolean(sticker),
    sticker,
    meta: `${typeLabels[event.type].toUpperCase()} · ${eventDates(event)}`,
    name: event.name,
    place: eventPlace(event),
    price: eventPrice(event),
    delay: `animation-delay:${index * 45}ms`,
  };
}
