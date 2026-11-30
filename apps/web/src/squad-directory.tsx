"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { request, resourceLink, type ApiResult } from "./api";

type Groups = ApiResult<"squads">;

const glyph = (name: string) => name.trim().split(/\s+/u).slice(0, 2).map(word => [...word][0]).join("").toLocaleUpperCase("ro-RO");

export function SquadDirectory({ groups, pending, create }: {
  groups: Groups; pending: boolean; create: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const [editing, setEditing] = useState(!groups.length);
  const [name, setName] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const groupName = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) return;
    const controller = new AbortController();
    void request<ApiResult<"me">>("/me", controller.signal).then(result => {
      if (result.profile?.firstName) setFirstName(current => current || result.profile?.firstName || "");
      if (result.profile?.lastName) setLastName(current => current || result.profile?.lastName || "");
    }).catch(() => {});
    return () => controller.abort();
  }, [editing]);

  return <>
    <header className="eps-directory-heading">
      <div>
        <h1>Squad-urile mele<span aria-hidden="true">.</span></h1>
        {groups.length > 0 && <p>{groups.length} {groups.length === 1 ? "grup" : "grupuri"}</p>}
      </div>
      {!editing && <button type="button" className="eps-squad-button" onClick={() => {
        setEditing(true);
        window.requestAnimationFrame(() => groupName.current?.focus());
      }}><span aria-hidden="true">+</span> Creează Squad</button>}
    </header>
    <div className="eps-directory" data-editing={editing}>
      {groups.length > 0 && <ul className="eps-directory-cards" aria-label="Grupurile tale">
        {groups.map(item => {
          const event = item.event;
          const dates = event?.dates ?? (event && new Intl.DateTimeFormat("ro-RO", {
            day: "numeric", month: "long", year: "numeric", timeZone: event.timeZone,
          }).format(new Date(event.startAt)));
          return <li key={item.id}>
            <a className="eps-directory-card" href={resourceLink("/squad/", { id: item.id })}>
              <div className="eps-directory-art">
                {event?.image && <img src={event.image} alt="" loading="lazy" />}
                <span className="eps-directory-glyph" aria-hidden="true">{glyph(item.name)}</span>
                {item.demo && <span className="eps-directory-demo">Demo</span>}
              </div>
              <div className="eps-directory-card-text">
                <strong>{item.name}</strong>
                <span>{event ? [item.name === event.name || item.name.startsWith(event.name + " ·") ? "" : event.name, dates, event.venue].filter(Boolean).join(" · ")
                  : item.eventId ? "Eveniment asociat" : "Alegeți un eveniment"}</span>
                <small>{item.memberCount} {item.memberCount === 1 ? "membru" : "membri"}
                  {item.role === "OWNER" ? " · Organizator" : item.role === "MEMBER" ? " · Membru în Squad" : ""}</small>
              </div>
              <span className="eps-directory-arrow" aria-hidden="true">↗</span>
            </a>
          </li>;
        })}
      </ul>}
      {editing && <section className="eps-directory-create eps-squad-panel" aria-labelledby="create-squad-title">
        <header className="eps-directory-create-heading">
          <div className="eps-directory-glyph" aria-hidden="true">{glyph(name) || "+"}</div>
          <div><h2 id="create-squad-title">Creează un Squad</h2><p>Alegi evenimentul și inviți prietenii după ce creezi grupul.</p></div>
        </header>
        <form onSubmit={create}>
          <label>Numele grupului<input ref={groupName} name="name" maxLength={100} placeholder="Cum se cheamă grupul?" required
            value={name} onChange={event => setName(event.target.value)} /></label>
          <fieldset className="eps-directory-person">
            <legend>Numele tău în Squad</legend>
            <div className="eps-squad-fields">
              <label>Prenume<input name="firstName" autoComplete="given-name" maxLength={100} required
                value={firstName} onChange={event => setFirstName(event.target.value)} /></label>
              <label>Nume<input name="lastName" autoComplete="family-name" maxLength={100} required
                value={lastName} onChange={event => setLastName(event.target.value)} /></label>
            </div>
          </fieldset>
          <div className="eps-squad-actions">
            <button type="submit" className="eps-squad-button" disabled={pending || !name.trim() || !firstName.trim() || !lastName.trim()}>
              {pending ? "Se creează…" : "Creează grupul"}</button>
            {groups.length > 0 && <button type="button" className="eps-squad-link" disabled={pending} onClick={() => setEditing(false)}>Închide</button>}
          </div>
        </form>
      </section>}
    </div>
  </>;
}
