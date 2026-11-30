"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiResult } from "./api";

type Group = ApiResult<"squad">;
type Slot = NonNullable<Group["timetable"]>[number];

const stageOrder = ["Main Stage", "Essence Stage", "Tram Stage"];
const stageTone = (stage: string) => stageOrder.indexOf(stage) + 1;
const fold = (text: string) => text.normalize("NFD").replace(/\p{Mark}/gu, "").replaceAll("$", "s").toLocaleLowerCase("ro-RO");

export function ArchiveProgramme({ group, pending, save }: {
  group: Group; pending: boolean; save: (picks: string[]) => Promise<boolean>;
}) {
  const { timetable = [], event, timeline, myPicks, stageTransferMinutes } = group;
  const timeZone = event?.timeZone ?? "Europe/Bucharest";
  const { slots, plan, days, time, longDay, weekday } = useMemo(() => {
    const clock = new Intl.DateTimeFormat("ro-RO", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const calendar = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" });
    const dateFor = (instant: string) => {
      const fields = Object.fromEntries(calendar.formatToParts(new Date(instant)).map(({ type, value }) => [type, Number(value)]));
      return Date.UTC(fields.year, fields.month - 1, fields.day - Number(fields.hour < 8));
    };
    const prepare = (entries: Slot[]) => entries.map(slot => ({
      ...slot, festivalDay: dateFor(slot.startsAt), query: fold(slot.artist),
    }));
    const slots = prepare(timetable);
    return {
      slots, plan: prepare(timeline), days: [...new Set(slots.map(slot => slot.festivalDay))],
      time: (instant: string) => clock.format(new Date(instant)),
      longDay: new Intl.DateTimeFormat("ro-RO", { timeZone: "UTC", day: "numeric", month: "short" }),
      weekday: new Intl.DateTimeFormat("ro-RO", { timeZone: "UTC", weekday: "short" }),
    };
  }, [timetable, timeline, timeZone]);

  const [pickedDay, setDay] = useState<number>();
  const [stage, setStage] = useState("");
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<string[]>();
  const [onlyMine, setOnlyMine] = useState(false);
  const [view, setView] = useState<"festival" | "plan">("festival");
  const setlist = useRef<HTMLUListElement>(null);
  const searchTerm = fold(search.trim());
  const picks = draft ?? myPicks;
  const activeDay = pickedDay ?? days[0];
  useEffect(() => {
    if (setlist.current) setlist.current.scrollTop = 0;
  }, [activeDay, stage, searchTerm, onlyMine]);

  const filtered = slots.filter(slot =>
    (searchTerm ? slot.query.includes(searchTerm) : slot.festivalDay === activeDay) &&
    (!stage || stage === slot.stage) && (!onlyMine || Boolean(slot.artistId && picks.includes(slot.artistId))));
  const vote = (id: string) => setDraft(picks.includes(id) ? picks.filter(pick => pick !== id) : [...picks, id]);

  return <>
    <div className="eps-squad-mobile-switch" aria-label="Vizualizare program">
      <button type="button" className="eps-squad-pill" aria-pressed={view === "festival"} onClick={() => setView("festival")}>Program festival</button>
      <button type="button" className="eps-squad-pill" aria-pressed={view === "plan"} onClick={() => setView("plan")}>Planul Squad</button>
    </div>
    <div className="eps-squad-program" data-view={view}>
      <section className="eps-squad-panel eps-squad-lineup" id="program-festival" aria-labelledby="program-festival-title">
        <header className="eps-squad-card-heading">
          <div><h2 id="program-festival-title">Programul festivalului</h2><p>Orele anunțate, în ora locală.</p></div>
          <span className="eps-squad-counter">{slots.length} seturi</span>
        </header>
        <div className="eps-squad-days" aria-label="Ziua festivalului">
          {days.map(day => <button type="button" key={day} aria-pressed={day === activeDay && !searchTerm} onClick={() => { setDay(day); setSearch(""); }}>
            <span>{weekday.format(day)}</span><strong>{longDay.format(day)}</strong>
          </button>)}
        </div>
        <div className="eps-squad-search">
          <label><span className="eps-squad-sr-only">Caută artist în toate zilele</span><input type="search" value={search}
            onChange={event => setSearch(event.target.value)} placeholder="Caută artist" /></label>
          <button type="button" className="eps-squad-pill" aria-pressed={onlyMine} onClick={() => setOnlyMine(!onlyMine)}>Alegerile mele</button>
        </div>
        <div className="eps-squad-stage-list" aria-label="Scenă">
          {["", ...stageOrder].map(name => <button type="button" key={name} data-stage={stageTone(name)}
            className="eps-squad-pill" aria-pressed={stage === name} aria-label={name || "Toate scenele"} onClick={() => setStage(name)}>
            {name.replace(" Stage", "") || "Toate"}
          </button>)}
        </div>
        <ul ref={setlist} className="eps-squad-setlist" aria-label="Seturi" tabIndex={0}>
          {filtered.map(slot => {
            const id = slot.artistId;
            const selected = Boolean(id && picks.includes(id));
            const shownName = id ? slot.artist : "Moment surpriză";
            const votes = slot.votes + Number(selected) - Number(Boolean(id && myPicks.includes(id)));
            return <li key={slot.id} data-stage={stageTone(slot.stage)}>
              <div className="eps-squad-set-time"><time dateTime={slot.startsAt}>{time(slot.startsAt)}</time><span>{time(slot.endsAt)}</span></div>
              <div className="eps-squad-set-artist"><strong>{shownName}</strong><span>{slot.stage}{searchTerm ? ` · ${longDay.format(slot.festivalDay)}` : ""}</span></div>
              {id && <button className="eps-squad-vote" type="button" aria-pressed={selected} aria-label={`Votează ${slot.artist}, ${slot.stage}, ${longDay.format(slot.festivalDay)}, ${time(slot.startsAt)}`}
                disabled={pending || !selected && picks.length >= 60} onClick={() => vote(id)}>
                <span aria-hidden="true">{selected ? "✓" : "+"}</span>{votes > 0 && <span>{votes}</span>}
              </button>}
            </li>;
          })}
        </ul>
        {!filtered.length && <p className="eps-squad-empty" role="status">Nu sunt seturi pentru filtrele alese.</p>}
        <div className="eps-squad-selection">
          <span aria-live="polite">{picks.length} {picks.length === 1 ? "artist selectat" : "artiști selectați"}</span>
          <button className="eps-squad-button" type="button" disabled={!draft || pending} onClick={async () => {
            if (await save(picks)) setDraft(undefined);
          }}>{pending ? "Se salvează…" : "Salvează voturile"}</button>
        </div>
      </section>
      <section className="eps-squad-panel eps-squad-plan" aria-labelledby="squad-plan-title">
        <header className="eps-squad-card-heading"><div><h2 id="squad-plan-title">Planul Squad</h2><p>Din voturile grupului, cu {stageTransferMinutes} min între scene.</p></div></header>
        {plan.length ? <ol className="eps-squad-plan-list">
          {plan.map((slot, index) => <li key={slot.id} data-stage={stageTone(slot.stage)}>
            {(index === 0 || plan[index - 1].festivalDay !== slot.festivalDay) &&
              <h3>{weekday.format(slot.festivalDay)} · {longDay.format(slot.festivalDay)}</h3>}
            <div className="eps-squad-plan-slot">
              <time dateTime={slot.startsAt}>{time(slot.startsAt)}–{time(slot.endsAt)}</time>
              <strong>{slot.artist}</strong>
              <span>{slot.stage} · {slot.votes} {slot.votes === 1 ? "vot" : "voturi"}</span>
            </div>
          </li>)}
        </ol> : <p className="eps-squad-empty">Votează artiști în program pentru a genera planul.</p>}
      </section>
    </div>
  </>;
}
