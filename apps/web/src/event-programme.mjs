import { createElement as h } from "react";
import { artistMusicLinks } from "./artist-music";
import { eventDates, eventPlace, formatEventDate } from "./catalog-view";

const slotDate = { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };

export function programmeAnchor(mobile) {
  return mobile ? "program-mobil" : "program";
}

export function programmeProps(id) {
  return { id, className: "eps-event-programme", "aria-labelledby": `${id}-title`, tabIndex: -1 };
}

function programmeSchedule(event) {
  if (!event.schedule.length) return null;
  const ordered = [...event.schedule].sort((left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt));
  return h("ul", { className: "eps-programme-list", "aria-label": "Orarul pe scene" },
    ordered.map((slot) => h("li", { key: `${slot.startsAt}:${slot.stage}:${slot.artist}`, className: "eps-programme-slot" },
      h("strong", null, slot.artist),
      h("span", null, `${slot.stage} · ${formatEventDate(event, slot.startsAt, slotDate)}`),
    )),
  );
}

function programmeArtists(event) {
  const artists = [...new Set([...event.lineup, ...event.schedule.map(({ artist }) => artist)])];
  if (!artists.length) return null;
  return h("ul", { className: "eps-programme-list eps-programme-artist-list", "aria-label": "Artiști anunțați" },
    artists.map((name) => {
      const music = artistMusicLinks(name);
      return h("li", { key: name, className: "eps-programme-artist" },
        h("h3", null, name),
        music.length > 0 && h("ul", { className: "eps-programme-music", "aria-label": `Muzică de la ${name}` },
          music.map(({ label, href }) => h("li", { key: href },
            h("a", { href, target: "_blank", rel: "noreferrer" }, label),
          )),
        ),
      );
    }),
  );
}

function programmeDates(event) {
  if (event.datePrecision === "DAY") return eventDates(event);
  const startDate = formatEventDate(event, event.startAt);
  const endDate = formatEventDate(event, event.endAt);
  const timeOnly = { timeStyle: "short" };
  const startTime = formatEventDate(event, event.startAt, timeOnly);
  const endTime = formatEventDate(event, event.endAt, timeOnly);
  return startDate === endDate
    ? `${startDate}, ${startTime}–${endTime}`
    : `${startDate}, ${startTime} – ${endDate}, ${endTime}`;
}

export function programmeContent(event, id) {
  const schedule = programmeSchedule(event);
  const artists = programmeArtists(event);
  const pending = !artists ? "Artiști și orar în așteptare." : event.datePrecision === "DAY" ? "Orar detaliat în așteptare." : null;
  return [
    h("h2", { key: "title", id: `${id}-title` }, "Program și artiști"),
    h("p", { key: "date", className: "eps-programme-meta" }, `${programmeDates(event)} · ${eventPlace(event)}`),
    schedule ? h("div", { key: "schedule" }, schedule) : pending && h("p", { key: "pending", className: "eps-programme-meta" }, pending),
    artists ? h("div", { key: "artists" }, artists) : null,
  ];
}
