import { createElement as h, useMemo, useState } from "react";
import { artistMusicLinks } from "./artist-music";
import { eventPreviewTracks } from "./audio-preview.mjs";
import { eventDates, eventPlace, formatEventDate } from "./catalog-view";
import { EventPreviewPanel, playbackIcon, useEventPreview } from "./event-preview-panel.mjs";

const slotDate = { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
const dayLabel = { weekday: "short", day: "numeric" };

export function programmeAnchor(mobile) {
  return mobile ? "program-mobil" : "program";
}

export function programmeProps(id) {
  return { id, className: "eps-event-programme", "aria-labelledby": `${id}-title`, tabIndex: -1 };
}

function programmeDays(event) {
  const days = new Map();
  const ordered = [...event.schedule].sort((left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt));
  for (const slot of ordered) {
    const date = formatEventDate(event, slot.startsAt);
    const day = days.get(date) ?? { label: formatEventDate(event, slot.startsAt, dayLabel), slots: [] };
    day.slots.push(slot);
    days.set(date, day);
  }
  return days;
}

function programmeArtists(event, slots, includeUnscheduled, tracks, preview, previewId) {
  const artists = new Map((includeUnscheduled ? event.lineup : []).map((artist) => [artist, []]));
  for (const slot of slots) {
    const appearances = artists.get(slot.artist) ?? [];
    appearances.push(slot);
    artists.set(slot.artist, appearances);
  }
  if (!artists.size) return null;
  return h("ol", { className: "eps-programme-artists", "aria-label": "Artiști anunțați" },
    Array.from(artists, ([name, appearances], index) => {
      const music = artistMusicLinks(name);
      const canPlay = preview && tracks.some(({ artist }) => artist === name);
      const current = canPlay && preview.state.track?.artist === name;
      const playing = current && preview.state.playing;
      const pending = current && preview.state.pending;
      return h("li", { key: name, className: "eps-programme-artist", style: { animationDelay: `${index * 30}ms` } },
        h("div", { className: "eps-programme-act" },
          canPlay && h("button", {
            type: "button", "aria-controls": previewId, "aria-pressed": playing || pending,
            "aria-label": pending ? `Oprește încărcarea pentru ${name}` : playing ? `Pauză pentru ${name}` : `Ascultă ${name}`,
            onClick: () => preview.select(name),
          }, playbackIcon(playing || pending)),
          h("h3", null, name),
        ),
        appearances.length > 0 && h("ul", { className: "eps-programme-slots", "aria-label": "Orarul pe scene" },
          appearances.map((slot) => h("li", { key: `${slot.startsAt}:${slot.stage}` }, `${slot.stage} · ${formatEventDate(event, slot.startsAt, slotDate)}`)),
        ),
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

function EventProgramme({ event, id, mobile }) {
  const tracks = useMemo(() => eventPreviewTracks(event), [event]);
  const days = useMemo(() => programmeDays(event), [event]);
  const [date, selectDate] = useState("");
  const preview = useEventPreview(tracks, mobile);
  const previewId = `${id}-preview`;
  const slots = days.get(date)?.slots ?? [...days.values()].flatMap(({ slots }) => slots);
  const artists = programmeArtists(event, slots, !date, tracks, preview, previewId);
  const pending = !artists ? "Artiști și orar în așteptare." : event.datePrecision === "DAY" ? "Orar detaliat în așteptare." : null;
  return [
    h("div", { key: "title", className: "eps-programme-heading" },
      h("h2", { id: `${id}-title` }, artists ? "lineup" : "Program și artiști",
        artists && h("span", { "aria-hidden": true }, "✦"),
      ),
      days.size > 1 && h("div", { className: "eps-programme-days", role: "group", "aria-label": "Alege ziua" },
        h("button", { type: "button", "aria-pressed": !date, onClick: () => selectDate("") }, "Toate zilele"),
        Array.from(days, ([value, { label }]) => h("button", {
          key: value, type: "button", "aria-pressed": date === value, onClick: () => selectDate(value),
        }, label)),
      ),
    ),
    h("p", { key: "date", className: "eps-programme-meta" }, `${programmeDates(event)} · ${eventPlace(event)}`),
    !event.schedule.length && pending && h("p", { key: "pending", className: "eps-programme-meta" }, pending),
    artists && h("div", { key: "lineup", className: "eps-programme-lineup" }, artists,
      preview && h(EventPreviewPanel, { id: previewId, preview, canSkip: tracks.length > 1 }),
    ),
  ];
}

export function programmeContent(event, id, mobile) {
  return [h(EventProgramme, { key: event.eventId, event, id, mobile })];
}
