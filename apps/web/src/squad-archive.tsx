"use client";

import { useMemo, useState } from "react";
import { bestTimeline, compatibleSets } from "@eps/core/squads/application/itinerary";
import type { ApiBody, ApiResult } from "./api";
import { StageTimetable } from "./squad-timetable";

type Group = ApiResult<"squad">;
type Slot = NonNullable<Group["timetable"]>[number];
export type ArchiveEntry = { view: "plan" | "vote"; day?: string; slot?: string };

const stageOrder = ["Main Stage", "Essence Stage", "Tram Stage"];
const stageTone = (stage: string) => stageOrder.indexOf(stage) + 1;
const fold = (text: string) => text.normalize("NFD").replace(/\p{Mark}/gu, "").replaceAll("$", "s").toLocaleLowerCase("ro-RO");
const minute = 60_000;
const dayDate = (day: string) => new Date(day + "T12:00:00Z");
export const dayLabel = new Intl.DateTimeFormat("ro-RO", { timeZone: "UTC", day: "numeric", month: "short" });
const weekday = new Intl.DateTimeFormat("ro-RO", { timeZone: "UTC", weekday: "short" });

export function festivalCalendar(timeZone: string) {
  const clock = new Intl.DateTimeFormat("ro-RO", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const date = new Intl.DateTimeFormat("ro-RO", { timeZone, day: "numeric", month: "short" });
  const calendar = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" });
  return {
    day(instant: string) {
      const fields = Object.fromEntries(calendar.formatToParts(new Date(instant)).map(({ type, value }) => [type, Number(value)]));
      return new Date(Date.UTC(fields.year, fields.month - 1, fields.day - Number(fields.hour < 8))).toISOString().slice(0, 10);
    },
    date: (instant: string) => date.format(new Date(instant)),
    time: (instant: string) => clock.format(new Date(instant)),
  };
}

function alternativeReason(slot: Slot, plan: Slot[], transferMinutes: number) {
  const start = Date.parse(slot.startsAt);
  const end = Date.parse(slot.endsAt);
  const intervals = plan.map(set => ({
    set, start: Date.parse(set.startsAt), end: Date.parse(set.endsAt),
  }));
  const overlap = intervals.find(other => start < other.end && end > other.start);
  if (overlap) return `Se suprapune cu ${overlap.set.artist}.`;
  const walk = intervals.find(other => other.set.stage !== slot.stage &&
    Math.max(start - other.end, other.start - end) < transferMinutes * minute);
  if (walk) return `Rămân sub ${transferMinutes} min de mers între acest set și ${walk.set.artist}.`;
}

export function ArchiveProgramme({ group, entry, onChange, pending, changeVote, chooseSet }: {
  group: Group; entry: ArchiveEntry; onChange: (entry: ArchiveEntry, focus?: boolean) => void; pending: boolean;
  changeVote: (input: { artistId: string; voted: boolean }) => Promise<boolean>;
  chooseSet: (input: ApiBody<"squadRouteChoice">) => Promise<boolean>;
}) {
  const { timetable, event, timeline, myPicks, stageTransferMinutes } = group;
  const [preview, setPreview] = useState<{ timeline: Slot[]; fixed: string[] }>();
  const displayedTimeline = preview?.timeline ?? timeline;
  const timeZone = event?.timeZone ?? "Europe/Bucharest";
  const { slots, plan, days, time, date } = useMemo(() => {
    const calendar = festivalCalendar(timeZone);
    const prepare = (entries: Slot[]) => entries.map(slot => ({
      ...slot, festivalDay: calendar.day(slot.startsAt), query: fold(slot.artist),
      afterMidnight: calendar.time(slot.startsAt) < "08:00" ? calendar.date(slot.startsAt) : undefined,
    }));
    const slots = prepare(timetable ?? []);
    return { slots, plan: prepare(displayedTimeline), days: [...new Set(slots.map(slot => slot.festivalDay))], time: calendar.time, date: calendar.date };
  }, [timetable, displayedTimeline, timeZone]);

  const [search, setSearch] = useState("");
  const [onlyMine, setOnlyMine] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [changing, setChanging] = useState<string>();
  const searchTerm = fold(search.trim());
  const activeDay = entry.day && days.includes(entry.day) ? entry.day : days[0];
  const daySlots = slots.filter(slot => slot.festivalDay === activeDay);
  const dayPlan = plan.filter(slot => slot.festivalDay === activeDay);
  const allDays = Boolean(searchTerm || onlyMine);
  const artists = new Map<string, typeof slots[number]>();
  for (const slot of allDays ? slots : daySlots) {
    if (slot.artistId && !artists.has(slot.artistId) && (!searchTerm || slot.query.includes(searchTerm)) &&
      (!onlyMine || myPicks.includes(slot.artistId))) artists.set(slot.artistId, slot);
  }
  const busy = pending || Boolean(changing);
  const fixed = preview?.fixed ?? group.fixedSetIds ?? [];
  const alternatives = entry.view === "plan" ? slots
    .filter(slot => slot.festivalDay === activeDay && slot.votes > 0 && !dayPlan.some(set => set.artistId === slot.artistId))
    .sort((a, b) => b.votes - a.votes)
    .flatMap(slot => {
      const reason = alternativeReason(slot, dayPlan, stageTransferMinutes);
      return reason ? [{ slot, reason }] : [];
    }) : [];

  async function vote(artistId: string, artist: string) {
    if (busy) return false;
    const voted = !myPicks.includes(artistId);
    setChanging(artistId);
    setFeedback("");
    try {
      const confirmed = await changeVote({ artistId, voted });
      setFeedback(confirmed ? (voted ? `Ai votat pentru ${artist}.` : `Ai retras votul pentru ${artist}.`)
        : "Votul nu a putut fi confirmat. Încearcă din nou.");
      return confirmed;
    } finally { setChanging(undefined); }
  }

  const board = <StageTimetable slots={daySlots} plan={dayPlan} stages={stageOrder} day={activeDay} focusSlot={entry.slot}
    transferMinutes={stageTransferMinutes} time={time} date={date}
    voting={{ picks: myPicks, disabled: busy, change: slot => vote(slot.artistId!, slot.artist) }}
    route={{ fixed, editable: group.ownerId === group.viewerId, pending: Boolean(changing), change: async (slot, locked) => {
      if (busy) return false;
      const candidates = (timetable ?? []).map(set => ({ ...set, start: Date.parse(set.startsAt), end: Date.parse(set.endsAt) }));
      const chosen = candidates.find(set => set.id === slot.id);
      if (!chosen) return false;
      const replace = locked ? candidates.filter(set => fixed.includes(set.id) && !compatibleSets(chosen, set)).map(set => set.id) : [];
      const next = new Set(fixed.filter(id => id !== slot.id && !replace.includes(id)));
      if (locked) next.add(slot.id);
      setPreview({ fixed: [...next], timeline: bestTimeline(candidates, next) });
      setChanging(slot.id);
      setFeedback("Traseul a fost recalculat. Se salvează alegerea…");
      try {
        const confirmed = await chooseSet({ setId: slot.id, fixed: locked, replace });
        setFeedback(confirmed ? locked ? `${slot.artist} este în traseu.` : "Traseul urmează din nou voturile și alegerile rămase."
          : "Alegerea nu a putut fi confirmată. Am reîncărcat traseul disponibil.");
        return confirmed;
      } finally { setPreview(undefined); setChanging(undefined); }
    } }} />;

  return <>
    <div className="eps-squad-mode" aria-label="Plan și voturi">
      <button type="button" className="eps-squad-pill" aria-pressed={entry.view === "plan"} onClick={() => onChange({ ...entry, view: "plan" })}>Planul nostru</button>
      <button type="button" className="eps-squad-pill" aria-pressed={entry.view === "vote"} onClick={() => onChange({ ...entry, view: "vote" })}>Votează artiști</button>
    </div>
    <div className="eps-squad-days" aria-label="Ziua festivalului">
      {days.map(day => <button type="button" key={day} aria-pressed={day === activeDay && (entry.view === "plan" || !allDays)}
        onClick={() => { setSearch(""); setOnlyMine(false); setFeedback(""); onChange({ ...entry, day, slot: undefined }); }}>
        <span>{weekday.format(dayDate(day))}</span><strong>{dayLabel.format(dayDate(day))}</strong>
      </button>)}
    </div>
    <p className="eps-squad-program-feedback" role="status">{feedback}</p>
    {entry.view === "plan" ? <>
    {board}
    <div className="eps-squad-program">
      <section className="eps-squad-panel eps-squad-plan" aria-labelledby="squad-plan-title">
        <header className="eps-squad-card-heading">
          <div><h2 id="squad-plan-title">Traseul zilei</h2><p>Alegerile fixate au prioritate. Restul traseului urmează voturile și timpul de mers între scene.</p></div>
          {dayPlan.length > 0 && <span className="eps-squad-counter">{dayPlan.length} {dayPlan.length === 1 ? "set" : "seturi"}</span>}
        </header>
        {dayPlan.length ? <ol className="eps-squad-plan-list">
          {dayPlan.map((slot, index) => {
            const previous = dayPlan[index - 1];
            return <li key={slot.id} data-stage={stageTone(slot.stage)}>
              {previous && previous.stage !== slot.stage &&
                <div className="eps-squad-transfer"><span aria-hidden="true">↳</span> {stageTransferMinutes} min de mers spre {slot.stage}</div>}
              <div className="eps-squad-plan-slot">
                <time dateTime={slot.startsAt}>{time(slot.startsAt)}–{time(slot.endsAt)}
                  {slot.afterMidnight && <small>pe {slot.afterMidnight}</small>}
                </time>
                <div><strong>{slot.artist}</strong><span>{slot.stage}{fixed.includes(slot.id) && " · Ales pentru Squad"}</span></div>
                <span>{slot.votes} {slot.votes === 1 ? "vot" : "voturi"}</span>
              </div>
            </li>;
          })}
        </ol> : <>
          <p className="eps-squad-empty">Nu sunt seturi în planul acestei zile. Votează artiștii pe care vrei să îi vezi.</p>
          <button type="button" className="eps-squad-button" onClick={() => onChange({ ...entry, view: "vote" })}>Votează pentru ziua asta</button>
        </>}
      </section>
      {alternatives.length > 0 && <section className="eps-squad-panel" aria-labelledby="squad-alternatives-title">
        <header className="eps-squad-card-heading"><div><h2 id="squad-alternatives-title">Ce rămâne pe dinafară</h2>
          <p>Seturi votate care se suprapun sau lasă prea puțin timp între scene.</p></div></header>
        <ul className="eps-squad-alternatives">{alternatives.map(({ slot, reason }) => <li key={slot.id}>
          <div><strong>{slot.artist}</strong><span>{slot.votes} {slot.votes === 1 ? "vot" : "voturi"}</span></div>
          <p>{time(slot.startsAt)}–{time(slot.endsAt)} · {slot.stage}</p><p>{reason}</p>
          <button type="button" className="eps-squad-text-button" onClick={() => onChange({ ...entry, slot: slot.id }, true)}>Vezi în grilă</button>
        </li>)}</ul>
      </section>}
    </div></> : <section className="eps-squad-panel eps-squad-lineup" aria-labelledby="program-festival-title">
      <header className="eps-squad-card-heading">
        <div><h2 id="program-festival-title">Votează artiștii</h2>
          <p>Votul se salvează când apeși. Apasă din nou pentru a-l retrage.</p></div>
        <span className="eps-squad-counter">{myPicks.length} {myPicks.length === 1 ? "vot" : "voturi"} de la tine</span>
      </header>
      <div className="eps-squad-search">
        <label><span className="eps-squad-sr-only">Caută artist în toate zilele</span><input type="search" value={search}
          onChange={event => setSearch(event.target.value)} placeholder="Caută artist în toate zilele" /></label>
        <button type="button" className="eps-squad-pill" aria-pressed={onlyMine} onClick={() => setOnlyMine(!onlyMine)}>Voturile mele</button>
      </div>
      <ul className="eps-squad-ballots" aria-label="Artiști">
        {[...artists].map(([id, slot]) => {
          const selected = myPicks.includes(id);
          return <li key={id} data-stage={stageTone(slot.stage)}>
            <div className="eps-squad-ballot-title"><strong>{slot.artist}</strong>
              <span>{slot.stage}{allDays ? ` · ${dayLabel.format(dayDate(slot.festivalDay))}` : ""} · {time(slot.startsAt)}
                {slot.votes ? ` · ${slot.votes} ${slot.votes === 1 ? "vot" : "voturi"}` : ""}</span></div>
            <div className="eps-squad-ballot-actions">
              <button type="button" className="eps-squad-text-button" aria-label={`Vezi ${slot.artist} în grilă`}
                onClick={() => onChange({ view: "plan", day: slot.festivalDay, slot: slot.id }, true)}>În grilă</button>
              <button className="eps-squad-vote" type="button" aria-pressed={selected}
                aria-label={selected ? `Retrage votul pentru ${slot.artist}` : `Votează ${slot.artist}`}
                disabled={busy || !selected && myPicks.length >= 60} onClick={() => void vote(id, slot.artist)}>
                {changing === id ? "Se salvează…" : selected ? "✓ Votat" : "+ Votează"}
              </button>
            </div>
          </li>;
        })}
      </ul>
      {!artists.size && <p className="eps-squad-empty" role="status">{onlyMine ? "Nu ai voturi pentru căutarea curentă." : "Nu am găsit artiști pentru această căutare."}</p>}
    </section>}
  </>;
}
