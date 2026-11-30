"use client";

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import type { ApiResult } from "./api";

type Slot = NonNullable<ApiResult<"squad">["timetable"]>[number];
type TimetableProps = {
  slots: Slot[];
  plan: Slot[];
  stages: string[];
  day: string;
  focusSlot?: string;
  transferMinutes: number;
  focusStage?: string;
  time: (instant: string) => string;
  date: (instant: string) => string;
  voting?: { picks: string[]; disabled: boolean; change: (id: string, slotId: string) => void };
};

const minute = 60_000;
const hour = 60 * minute;
const instant = (ms: number) => new Date(ms).toISOString();
const name = (slot: Slot) => slot.artistId ? slot.artist : "Moment surpriză";
const intervalsOverlap = (a: Slot, b: Slot) => a.id !== b.id && a.startsAt < b.endsAt && b.startsAt < a.endsAt;

export function StageTimetable({ slots, plan, stages, day, focusSlot, transferMinutes, focusStage, time, date, voting }: TimetableProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const chart = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const legendId = useId();
  const [picked, setPicked] = useState<string>();
  const current = slots.find(slot => slot.id === picked);
  const planOrder = new Map(plan.map((slot, index) => [slot.id, index + 1]));
  const overlaps = current ? slots.filter(slot => intervalsOverlap(current, slot)) : [];
  const overlappingIds = new Set(overlaps.map(slot => slot.id));

  const range = useMemo(() => {
    if (!slots.length) return undefined;
    const start = Math.floor(Math.min(...slots.map(slot => Date.parse(slot.startsAt))) / hour) * hour;
    const end = Math.ceil(Math.max(...slots.map(slot => Date.parse(slot.endsAt))) / hour) * hour;
    const ticks = Array.from({ length: (end - start) / hour }, (_, i) => instant(start + i * hour));
    return { start, end, ticks, minutes: (end - start) / minute };
  }, [slots]);

  const focused = slots.find(slot => slot.id === focusSlot);
  const focusOffset = range && focused ? (Date.parse(focused.startsAt) - range.start - 35 * minute) / (range.end - range.start) : 0;
  const focusId = focused?.id;
  useEffect(() => {
    setPicked(focusId);
    if (scroller.current && chart.current) {
      scroller.current.scrollTop = Math.max(0, chart.current.offsetHeight * focusOffset);
    }
  }, [day, focusId, focusOffset]);

  if (!range) return <p className="eps-squad-empty">Programul acestei zile nu este disponibil.</p>;

  const percent = (iso: string) => (Date.parse(iso) - range.start) / (range.end - range.start) * 100;
  const lane = (stage: string) => stages.indexOf(stage);
  const midpoint = (stage: string) => (lane(stage) + .5) / stages.length * 100;
  const laneStyle = (slot: Slot): CSSProperties => ({
    top: `${percent(slot.startsAt)}%`,
    height: `${percent(slot.endsAt) - percent(slot.startsAt)}%`,
    left: `calc(${lane(slot.stage) / stages.length * 100}% + var(--tt-inset))`,
    width: `calc(${100 / stages.length}% - 2 * var(--tt-inset))`,
  });
  const conflicts = new Set(slots.filter(slot => !planOrder.has(slot.id) && plan.some(step => intervalsOverlap(slot, step))).map(slot => slot.id));

  const jump = (iso: string) => {
    if (scroller.current && chart.current) scroller.current.scrollTop = Math.max(0, chart.current.offsetHeight * percent(iso) / 100 - 8);
  };

  return <section className="eps-tt eps-squad-panel" aria-labelledby={titleId} style={{ "--tt-lanes": stages.length } as CSSProperties}>
    <header className="eps-tt-heading">
      <div>
        <h2 id={titleId}>Program pe scene</h2>
        <p id={legendId}>Ora locală. Selectează un set pentru detalii și suprapuneri.</p>
      </div>
      {plan.length > 0 && <button type="button" className="eps-squad-link" onClick={() => jump(plan[0].startsAt)}>Sari la traseu <span aria-hidden="true">↓</span></button>}
    </header>
    <div className="eps-tt-legend" aria-label="Legendă">
      <span><i data-key="route" aria-hidden="true" /> Traseu Squad</span>
      <span><i data-key="conflict" aria-hidden="true" /> Se suprapune cu traseul</span>
      {current && <button className="eps-squad-text-button" type="button" onClick={() => setPicked(undefined)}>Elimină evidențierea</button>}
    </div>
    <div className="eps-tt-map">
      <div className="eps-tt-map-lanes" aria-hidden="true">
        {stages.map(stage => <div key={stage}>
          {slots.filter(slot => slot.stage === stage).map(slot => <i key={slot.id} data-route={planOrder.has(slot.id)}
            style={{ left: `${percent(slot.startsAt)}%`, width: `${percent(slot.endsAt) - percent(slot.startsAt)}%` }} />)}
        </div>)}
      </div>
      <div className="eps-tt-jumps" aria-label="Sari la oră">
        {range.ticks.filter((_, index) => index % 3 === 0).map(tick => <button key={tick} type="button"
          className="eps-squad-pill" style={{ "--tt-jump-at": `${percent(tick)}%` } as CSSProperties}
          onClick={() => jump(tick)}>{time(tick)}</button>)}
      </div>
    </div>
    <div className="eps-tt-scroller" ref={scroller} tabIndex={0} role="region" aria-label="Grila pe ore și scene" aria-describedby={legendId}>
      <div className="eps-tt-stage-header">
        <span>Ora</span>
        {stages.map((stage, index) => <div key={stage} data-stage={index + 1}>
          <i aria-hidden="true" /><span>{stage.replace(/ Stage$/u, "")}{stage.endsWith(" Stage") && <span className="eps-tt-stage-suffix"> Stage</span>}
            {!slots.some(slot => slot.stage === stage) && <small>Fără seturi</small>}
          </span>
        </div>)}
      </div>
      <div className="eps-tt-chart" ref={chart} style={{ "--tt-minutes": range.minutes } as CSSProperties}>
        {range.ticks.map(tick => <div className="eps-tt-tick" key={tick} data-midnight={time(tick) === "00:00"} style={{ top: `${percent(tick)}%` }}>
          <time dateTime={tick}>{time(tick)}{time(tick) === "00:00" && <small>{date(tick)}</small>}</time>
        </div>)}
        <div className="eps-tt-lanes">
          <div className="eps-tt-lane-lines" aria-hidden="true">{stages.map(stage => <i key={stage} />)}</div>
          {plan.slice(1).map((arrival, index) => {
            const departure = plan[index];
            if (departure.endsAt >= arrival.startsAt) return null;
            const from = midpoint(departure.stage);
            const to = midpoint(arrival.stage);
            const top = percent(departure.endsAt);
            const bottom = percent(arrival.startsAt);
            const transfer = Math.min(transferMinutes * minute, Date.parse(arrival.startsAt) - Date.parse(departure.endsAt));
            const crossing = from === to ? bottom : percent(instant(Date.parse(departure.endsAt) + transfer / 2));
            return <div key={arrival.id} className="eps-tt-connector" aria-hidden="true">
              <i style={{ left: `${from}%`, top: `${top}%`, height: `${crossing - top}%` }} />
              {from !== to && <>
                <i className="eps-tt-connector-crossing" style={{ left: `${Math.min(from, to)}%`, top: `${crossing}%`, width: `${Math.abs(from - to)}%` }} />
                <i style={{ left: `${to}%`, top: `${crossing}%`, height: `${bottom - crossing}%` }} />
              </>}
            </div>;
          })}
          {slots.map(slot => {
            const order = planOrder.get(slot.id);
            return <button key={slot.id} type="button" className="eps-tt-slot" data-route={!!order} data-conflict={conflicts.has(slot.id)}
              data-picked={picked === slot.id || overlappingIds.has(slot.id)} data-short={Date.parse(slot.endsAt) - Date.parse(slot.startsAt) < 30 * minute}
              data-muted={Boolean(focusStage && focusStage !== slot.stage)}
              style={laneStyle(slot)} aria-haspopup="dialog"
              aria-label={`${name(slot)}, ${slot.stage}, ${time(slot.startsAt)}–${time(slot.endsAt)}${order ? `, setul ${order} din traseul Squad` : ""}`}
              onClick={event => {
                trigger.current = event.currentTarget;
                setPicked(slot.id);
                window.requestAnimationFrame(() => { if (!dialog.current?.open) dialog.current?.showModal(); });
              }}>
              <span className="eps-tt-slot-time">{time(slot.startsAt)}<span>–{time(slot.endsAt)}</span></span>
              <strong>{name(slot)}</strong>
              {order && <span className="eps-tt-step" aria-hidden="true">{order}</span>}
            </button>;
          })}
        </div>
      </div>
    </div>
    <dialog ref={dialog} className="eps-sheet eps-tt-dialog" aria-label={current ? name(current) : "Detalii set"}
      onClose={() => trigger.current?.focus({ preventScroll: true })}
      onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
      {current && <div className="eps-sheet-surface">
        <div className="eps-sheet-header">
          <h2>{name(current)}</h2>
          <button type="button" aria-label="Închide" className="eps-sheet-close" onClick={() => dialog.current?.close()}>×</button>
        </div>
        <p>{current.stage} · {time(current.startsAt)}–{time(current.endsAt)} · {date(current.startsAt)}</p>
        {planOrder.has(current.id) && <p className="eps-squad-overline">Setul {planOrder.get(current.id)} din traseul Squad</p>}
        {overlaps.length > 0 && <section>
          <h3>În același timp</h3>
          <ul className="eps-tt-overlaps">{overlaps.map(slot => <li key={slot.id}>
            <strong>{name(slot)}</strong><span>{slot.stage} · {time(slot.startsAt)}–{time(slot.endsAt)}</span>
          </li>)}</ul>
        </section>}
        {voting && current.artistId && <button type="button" className="eps-squad-button"
          aria-pressed={voting.picks.includes(current.artistId)}
          disabled={voting.disabled || !voting.picks.includes(current.artistId) && voting.picks.length >= 60}
          onClick={() => { voting.change(current.artistId!, current.id); dialog.current?.close(); }}>
          {voting.picks.includes(current.artistId) ? "Retrage votul" : "Votează artistul"}
        </button>}
      </div>}
    </dialog>
  </section>;
}
