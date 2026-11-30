"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiResult } from "./api";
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

export function ArchiveProgramme({ group, entry, onChange, pending, save }: {
  group: Group; entry: ArchiveEntry; onChange: (entry: ArchiveEntry, focus?: boolean) => void; pending: boolean;
  save: (picks: string[]) => Promise<boolean>;
}) {
  const { timetable, event, timeline, myPicks, stageTransferMinutes } = group;
  const timeZone = event?.timeZone ?? "Europe/Bucharest";
  const { slots, plan, days, time, date } = useMemo(() => {
    const calendar = festivalCalendar(timeZone);
    const prepare = (entries: Slot[]) => entries.map(slot => ({
      ...slot, festivalDay: calendar.day(slot.startsAt), query: fold(slot.artist),
      afterMidnight: calendar.time(slot.startsAt) < "08:00" ? calendar.date(slot.startsAt) : undefined,
    }));
    const slots = prepare(timetable ?? []);
    return { slots, plan: prepare(timeline), days: [...new Set(slots.map(slot => slot.festivalDay))], time: calendar.time, date: calendar.date };
  }, [timetable, timeline, timeZone]);

  const [stage, setStage] = useState("");
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<string[]>();
  const [lastVote, setLastVote] = useState<{ day: string; slot: string }>();
  const [onlyMine, setOnlyMine] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [saving, setSaving] = useState(false);
  const setlist = useRef<HTMLUListElement>(null);
  const searchTerm = fold(search.trim());
  const picks = draft ?? myPicks;
  const activeDay = entry.day && days.includes(entry.day) ? entry.day : days[0];
  const daySlots = slots.filter(slot => slot.festivalDay === activeDay);
  const dayPlan = plan.filter(slot => slot.festivalDay === activeDay);
  const allDays = Boolean(searchTerm || onlyMine);
  useEffect(() => {
    if (setlist.current) setlist.current.scrollTop = 0;
  }, [activeDay, stage, searchTerm, onlyMine]);

  const filtered = slots.filter(slot =>
    (allDays || slot.festivalDay === activeDay) && (!searchTerm || slot.query.includes(searchTerm)) &&
    (!stage || stage === slot.stage) && (!onlyMine || Boolean(slot.artistId && picks.includes(slot.artistId))));
  const alternatives = entry.view === "plan" ? slots
    .filter(slot => slot.festivalDay === activeDay && slot.votes > 0 && !dayPlan.some(set => set.artistId === slot.artistId))
    .sort((a, b) => b.votes - a.votes)
    .flatMap(slot => {
      const reason = alternativeReason(slot, dayPlan, stageTransferMinutes);
      return reason ? [{ slot, reason }] : [];
    }) : [];

  function vote(id: string, day: string, slot: string) {
    setFeedback("");
    setLastVote({ day, slot });
    setDraft(picks.includes(id) ? picks.filter(pick => pick !== id) : [...picks, id]);
  }

  const board = <StageTimetable slots={daySlots} plan={dayPlan} stages={stageOrder} day={activeDay} focusSlot={entry.slot}
    transferMinutes={stageTransferMinutes} time={time} date={date}
    {...entry.view === "vote" && {
      focusStage: stage, voting: { picks, disabled: pending || saving, change: (id: string, slot: string) => vote(id, activeDay, slot) },
    }} />;

  return <>
    <div className="eps-squad-mode" aria-label="Plan și voturi">
      <button type="button" className="eps-squad-pill" aria-pressed={entry.view === "plan"} onClick={() => onChange({ ...entry, view: "plan" })}>Planul nostru</button>
      <button type="button" className="eps-squad-pill" aria-pressed={entry.view === "vote"} onClick={() => onChange({ ...entry, view: "vote" })}>Votează artiști</button>
    </div>
    <div className="eps-squad-days" aria-label="Ziua festivalului">
      {days.map(day => <button type="button" key={day} aria-pressed={day === activeDay && (entry.view === "plan" || !allDays)}
        onClick={() => { setSearch(""); setOnlyMine(false); onChange({ ...entry, day, slot: undefined }); }}>
        <span>{weekday.format(dayDate(day))}</span><strong>{dayLabel.format(dayDate(day))}</strong>
      </button>)}
    </div>
    <p className="eps-squad-program-feedback" role="status">{feedback}</p>
    {entry.view === "plan" ? <>
    {board}
    <div className="eps-squad-program">
      <section className="eps-squad-panel eps-squad-plan" aria-labelledby="squad-plan-title">
        <header className="eps-squad-card-heading">
          <div><h2 id="squad-plan-title">Traseul zilei</h2><p>Seturile votate, în ordinea în care le puteți vedea.</p></div>
          {dayPlan.length > 0 && <span className="eps-squad-counter">{dayPlan.length} {dayPlan.length === 1 ? "set" : "seturi"}</span>}
        </header>
        {draft && <p className="eps-squad-empty">Ai voturi nesalvate. <button className="eps-squad-text-button" type="button"
          onClick={() => onChange({ ...entry, view: "vote" })}>Revino la vot</button></p>}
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
                <div><strong>{slot.artist}</strong><span>{slot.stage}</span></div>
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
        </li>)}</ul>
      </section>}
    </div></> : <>
    <section className="eps-squad-panel eps-squad-lineup" aria-labelledby="program-festival-title">
      <header className="eps-squad-card-heading">
        <div><h2 id="program-festival-title">Alege artiștii pe care vrei să îi vezi</h2>
          <p>Deschide un set din grilă sau caută un artist. După salvare, voturile intră în planul grupului.</p></div>
      </header>
      <div className="eps-squad-search">
        <label><span className="eps-squad-sr-only">Caută artist în toate zilele</span><input type="search" value={search}
          onChange={event => setSearch(event.target.value)} placeholder="Caută artist în toate zilele" /></label>
        <button type="button" className="eps-squad-pill" aria-pressed={onlyMine} onClick={() => { setOnlyMine(!onlyMine); setStage(""); }}>Voturile mele</button>
      </div>
      <div className="eps-squad-stage-list" aria-label="Scenă">
        {["", ...stageOrder].map(name => <button type="button" key={name} data-stage={stageTone(name)}
          className="eps-squad-pill" aria-pressed={stage === name} aria-label={name || "Toate scenele"} onClick={() => setStage(name)}>
          {name.replace(" Stage", "") || "Toate"}
        </button>)}
      </div>
      {allDays && <ul ref={setlist} className="eps-squad-setlist" aria-label="Seturi" tabIndex={0}>
        {filtered.map(slot => {
          const id = slot.artistId;
          const selected = Boolean(id && picks.includes(id));
          const votes = slot.votes + Number(selected) - Number(Boolean(id && myPicks.includes(id)));
          return <li key={slot.id} data-stage={stageTone(slot.stage)}>
            <div className="eps-squad-set-time"><time dateTime={slot.startsAt}>{time(slot.startsAt)}</time><span>{time(slot.endsAt)}</span></div>
            <div className="eps-squad-set-artist"><strong>{id ? slot.artist : "Moment surpriză"}</strong>
              <span>{slot.stage}{allDays ? ` · ziua de ${dayLabel.format(dayDate(slot.festivalDay))}` : ""}
                {slot.afterMidnight ? ` · ora afișată pe ${slot.afterMidnight}` : ""}
                {votes ? ` · ${votes} ${votes === 1 ? "vot" : "voturi"}` : ""}</span></div>
            {id && <button className="eps-squad-vote" type="button" aria-pressed={selected}
              aria-label={`Votează ${slot.artist}, ${slot.stage}, ${dayLabel.format(dayDate(slot.festivalDay))}, ${time(slot.startsAt)}`}
              disabled={pending || saving || !selected && picks.length >= 60} onClick={() => vote(id, slot.festivalDay, slot.id)}>
              <span aria-hidden="true">{selected ? "✓ Votat" : "+ Votează"}</span>
            </button>}
          </li>;
        })}
      </ul>}
      {allDays && !filtered.length && <p className="eps-squad-empty" role="status">Nu sunt seturi pentru filtrele alese.</p>}
      <div className="eps-squad-selection">
        <span aria-live="polite">{picks.length} {picks.length === 1 ? "artist selectat" : "artiști selectați"}</span>
        <button className="eps-squad-button" type="button" disabled={!draft || pending || saving} onClick={async () => {
          setSaving(true);
          if (await save(picks)) {
            setDraft(undefined);
            setFeedback("Voturile au fost salvate. Vezi planul actualizat al grupului.");
            onChange({ ...entry, ...lastVote, view: "plan" }, true);
          } else setFeedback("Actualizarea nu a putut fi confirmată. Încearcă din nou.");
          setSaving(false);
        }}>{saving ? "Se salvează…" : "Salvează și vezi planul"}</button>
      </div>
    </section>
    {!allDays && board}
    </>}
  </>;
}
