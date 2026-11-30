"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, clearFragment, idempotencyKey, mutate, request, resourceLink, type ApiBody, type ApiResult } from "./api";
import { publicApi } from "./api-client";
import { ArchiveProgramme, dayLabel, festivalCalendar, type ArchiveEntry } from "./squad-archive";

type Group = ApiResult<"squad">;
type Member = Group["members"][number];
type Meeting = NonNullable<Group["meeting"]>;
type Groups = ApiResult<"squads">;
type Tickets = ApiResult<"myTickets">;
type Run = <T>(path: string, payload: unknown, method?: "PATCH" | "POST") => Promise<T | undefined>;
const tokenKey = "epsSquadInvitation";
const tabs = { overview: "Pe scurt", program: "Program", tickets: "Bilete", group: "Grup", expenses: "Cheltuieli", wristband: "Brățară" } as const;
type SquadTab = keyof typeof tabs;
const gateDuration = 10 * 60_000;
const fullName = (member?: Member) => member && [member.firstName, member.lastName].filter(Boolean).join(" ");
const lei = new Intl.NumberFormat("ro-RO", { style: "currency", currency: "RON" });
const money = (minor: number) => lei.format(minor / 100);
const link = (id: string) => resourceLink("/squad/", { id });
const detailPath = (id: string, suffix = "") => `/squads/${encodeURIComponent(id)}${suffix}`;
const eventDate = (timeZone: string, format: "time" | "date" = "time") => new Intl.DateTimeFormat("ro-RO", format === "date"
  ? { dateStyle: "long", timeStyle: "short", timeZone }
  : { hour: "2-digit", minute: "2-digit", timeZone });

function note(error: unknown) {
  return error instanceof ApiError ? error.message : "Conexiunea a fost întreruptă. Încearcă din nou.";
}

function panel(title: string, children: ReactNode) {
  return <section className="eps-squad-panel"><h2>{title}</h2>{children}</section>;
}

function Avatar({ member }: { member: Member }) {
  const initials = [member.firstName, member.lastName].filter(Boolean).map(name => [...name][0]).join("");
  return <span aria-hidden="true" className="eps-squad-avatar">{initials}</span>;
}

function PersonFields() {
  return <div className="eps-squad-fields">
    <label>Prenume<input name="firstName" autoComplete="given-name" maxLength={100} required /></label>
    <label>Nume<input name="lastName" autoComplete="family-name" maxLength={100} required /></label>
  </div>;
}

function EventPicker({ group, run, refresh, pending }: { group: Group; run: Run; refresh: () => void; pending: boolean }) {
  const [query, setQuery] = useState("");
  const [events, setEvents] = useState<ApiResult<"events">["items"]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const queryParams = new URLSearchParams({ limit: "50" });
        if (query.trim()) queryParams.set("q", query.trim());
        setEvents((await publicApi.events(queryParams, controller.signal)).items);
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }, 240);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query]);
  return panel("Alege evenimentul", <>
    <label>Caută în catalog<input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Numele evenimentului" /></label>
    {failed && <p role="alert">Catalogul este momentan indisponibil.</p>}
    {events?.length === 0 && <p>Nu am găsit evenimente.</p>}
    <ul className="eps-squad-options">{events?.map(event => <li key={event.eventId}>
      <button type="button" className="eps-squad-choice" disabled={pending} onClick={async () => {
        if (await run(detailPath(group.id, "/event"), { eventId: event.eventId }, "PATCH")) refresh();
      }}>
        <strong>{event.name}</strong><span>{event.venue}</span>
      </button>
    </li>)}</ul>
  </>);
}

function Programme({ group, run, refresh, pending }: { group: Group; run: Run; refresh: () => void; pending: boolean }) {
  const [draft, setDraft] = useState<string[]>();
  const [search, setSearch] = useState("");
  const chosen = draft ?? group.myPicks;
  const event = group.event;
  if (!event) return null;
  const formatter = eventDate(event.timeZone);
  const day = new Intl.DateTimeFormat("ro-RO", { weekday: "long", day: "numeric", month: "long", timeZone: event.timeZone });
  const lines = group.timeline;
  const visibleArtists = group.artists.filter(artist => artist.name.toLocaleLowerCase("ro-RO").includes(search.trim().toLocaleLowerCase("ro-RO")));
  return <>
    {panel("Timeline-ul grupului", lines.length ? <>
      <ol className="eps-squad-timeline">{lines.map((set, index) => {
        const date = new Date(set.startsAt);
        const label = day.format(date);
        return <li key={set.id}>
          {(index === 0 || day.format(new Date(lines[index - 1].startsAt)) !== label) && <h3>{label}</h3>}
          <div className="eps-squad-set"><time dateTime={set.startsAt}>{formatter.format(date)} – {formatter.format(new Date(set.endsAt))}</time>
            <div><strong>{set.artist}</strong><span>{set.stage} · {set.votes} {set.votes === 1 ? "vot" : "voturi"}</span></div></div>
        </li>;
      })}</ol>
      <p className="eps-squad-muted">{group.demo ? "Program demonstrativ. " : group.scheduleSource === "SQUAD" ? "Program provizoriu al grupului. " : ""}Programul maximizează voturile. Folosește seturi estimate la maximum {group.estimatedSetMinutes} min și {group.stageTransferMinutes} min între scene.</p>
    </> : <p>Alegeți artiști pentru a genera programul. În timeline intră artiștii cu oră publicată.</p>)}
    {panel("Votează artiștii", group.artists.length ? <form onSubmit={async event => {
      event.preventDefault();
      if (await run(detailPath(group.id, "/votes"), { picks: chosen }, "PATCH")) { refresh(); setDraft(undefined); }
    }}>
      {group.artists.length > 10 && <label>Caută în lineup<input type="search" value={search} onChange={event => setSearch(event.target.value)} /></label>}
      <div className="eps-squad-pills">{visibleArtists.map(artist => {
        const selected = chosen.includes(artist.id);
        return <button type="button" className="eps-squad-pill" key={artist.id} aria-pressed={selected}
          disabled={pending || !selected && chosen.length >= 60}
          onClick={() => setDraft(selected ? chosen.filter(id => id !== artist.id) : [...chosen, artist.id])}>
          {artist.name}<span>{artist.votes}</span>
        </button>;
      })}</div>
      <button className="eps-squad-button" disabled={pending || !draft}>Salvează voturile</button>
    </form> : <p>Lineupul nu a fost publicat încă.</p>)}
    {group.scheduleSource !== "OFFICIAL" && group.artists.length > 0 && panel("Ore provizorii", <>
      <p>Orele adăugate aici sunt vizibile în Squad. Când apare programul oficial, timeline-ul îl va folosi automat.</p>
      {group.customSchedule?.length > 0 && <ul className="eps-squad-list">{group.customSchedule.map(slot => <li key={slot.artistId}>
        <div><strong>{group.artists.find(artist => artist.id === slot.artistId)?.name}</strong>
          <span>{slot.stage} · {eventDate(event.timeZone, "date").format(new Date(slot.startsAt))}</span></div>
        {group.ownerId === group.viewerId && <button className="eps-squad-link" type="button" disabled={pending} onClick={async () => {
          if (await run(detailPath(group.id, "/schedule"), { artistId: slot.artistId }, "PATCH")) refresh();
        }}>Șterge ora</button>}
      </li>)}</ul>}
      {group.ownerId === group.viewerId && <form onSubmit={async submit => {
        submit.preventDefault();
        const form = submit.currentTarget;
        const fields = new FormData(form);
        const at = new Date(String(fields.get("at")));
        if (!Number.isFinite(at.getTime())) return;
        const payload = { artistId: String(fields.get("artist")), slot: { stage: String(fields.get("stage")), startsAt: at.toISOString() } };
        if (await run(detailPath(group.id, "/schedule"), payload, "PATCH")) { form.reset(); refresh(); }
      }}>
        <label>Artist<select name="artist" defaultValue="" required>
          <option value="" disabled>Alege un artist</option>
          {group.artists.map(artist => <option key={artist.id} value={artist.id}>{artist.name}</option>)}
        </select></label>
        <div className="eps-squad-fields"><label>Scenă<input name="stage" maxLength={250} required /></label>
          <label>Data și ora setului<input name="at" type="datetime-local" required /></label></div>
        <button className="eps-squad-button" disabled={pending}>Salvează ora</button>
      </form>}
    </>)}
  </>;
}

function GroupTickets({ group, run, pending }: { group: Group; run: Run; pending: boolean }) {
  const [tickets, setTickets] = useState<Tickets>();
  const [revision, setRevision] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState(false);
  const event = group.event;
  useEffect(() => {
    const controller = new AbortController();
    if (event) void request<Tickets>("/me/tickets", controller.signal).then(result => {
      setTickets(result.filter(ticket => ticket.eventId === event.eventId));
      setError(false);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [event?.eventId, revision]);
  if (!event) return <p>Alege mai întâi evenimentul pentru a cumpăra și distribui bilete.</p>;
  const members = group.members.filter(member => member.id !== group.viewerId);
  return panel("Biletele tale pentru eveniment", <>
    <div><a className="eps-squad-button" href={resourceLink("/event/", { slug: event.slug })} onClick={() => {
      try { sessionStorage.setItem("epsSquadCheckout", JSON.stringify({ eventId: event.eventId, squadId: group.id })); }
      catch { /* Leave the event link usable when storage is disabled. */ }
    }}>Vezi biletele de cumpărat</a></div>
    {!tickets && !error && <p role="status">Încărcăm biletele…</p>}
    {error && <p role="alert">Biletele nu au putut fi încărcate. <button className="eps-squad-link" onClick={() => setRevision(value => value + 1)}>Reîncearcă</button></p>}
    {tickets?.length === 0 && <p>Nu ai încă bilete pentru acest eveniment în cont.</p>}
    {tickets?.filter(ticket => ticket.orderId && ticket.inviteAllowed).length && !members.length
      ? <p>Invită cel puțin un membru în grup pentru a distribui biletele.</p> : null}
    <ul className="eps-squad-list">{tickets?.map(ticket => <li key={ticket.ticketId}>
      <div><a href={resourceLink("/ticket/", { id: ticket.ticketId })}>Bilet {ticket.ticketReference.slice(-8).toUpperCase()}</a>
        <span>{ticket.assignmentStatus === "INVITED" ? "Invitație trimisă" : ticket.invitationClaimed ? "Revendicat" : ticket.accessType}</span></div>
      {ticket.orderId && ticket.inviteAllowed && members.length > 0 && <form onSubmit={async event => {
        event.preventDefault();
        const memberId = String(new FormData(event.currentTarget).get("memberId"));
        setFeedback("");
        if (await run(detailPath(group.id, `/tickets/${encodeURIComponent(ticket.ticketId)}/invitations`), { memberId, version: ticket.version })) {
          setFeedback(`Invitație trimisă către ${fullName(members.find(member => member.id === memberId))}.`);
          setRevision(current => current + 1);
        }
      }}>
        <label>Distribuie către<select name="memberId" defaultValue="" required>
          <option value="" disabled>Alege un membru</option>
          {members.map(member => <option key={member.id} value={member.id}>{fullName(member)}</option>)}
        </select></label>
        <button className="eps-squad-button" disabled={pending}>Trimite biletul</button>
      </form>}
    </li>)}</ul>
    {feedback && <p role="status">{feedback}</p>}
  </>);
}

function DemoTickets({ group, run, pending, refresh }: { group: Group; run: Run; pending: boolean; refresh: () => void }) {
  const tickets = group.demo!.tickets;
  const assigned = tickets.filter(ticket => ticket.memberId);
  const available = tickets.filter(ticket => !ticket.memberId);
  const members = group.members.filter(member => !assigned.some(ticket => ticket.memberId === member.id));
  const [pickedTicket, setTicket] = useState<string>();
  const [pickedMember, setMember] = useState<string>();
  const [message, setMessage] = useState("");
  const ticket = available.find(item => item.id === pickedTicket) ?? available[0];
  const member = members.find(item => item.id === pickedMember);
  return <div className="eps-squad-grid">
    {panel("Biletele Squad-ului", <>
      <div className="eps-squad-distribution">
        <strong>{assigned.length} / {tickets.length}</strong><span>Bilete demo distribuite</span>
        <progress value={assigned.length} max={tickets.length || 1} aria-label="Bilete distribuite" />
      </div>
      <ul className="eps-squad-list eps-squad-people">{assigned.map(item => {
        const holder = group.members.find(person => person.id === item.memberId);
        return <li key={item.id}>{holder && <Avatar member={holder} />}<div><strong>{fullName(holder)}</strong>
          <span>{item.name} · Distribuit</span></div></li>;
      })}</ul>
    </>)}
    {panel("Distribuie biletele", ticket ? <>
      <div className="eps-squad-actions" aria-label="Bilete disponibile">
        {available.map(item => <button key={item.id} type="button" className="eps-squad-pill" aria-pressed={ticket.id === item.id}
          onClick={() => { setTicket(item.id); setMember(undefined); setMessage(""); }}>
          Bilet {String(tickets.indexOf(item) + 1).padStart(2, "0")}
        </button>)}
      </div>
      <p className="eps-squad-muted">{ticket.name} · Alege persoana care primește biletul.</p>
      <div className="eps-squad-choice-grid" aria-label="Membri fără bilet">
        {members.map(person => <button key={person.id} type="button" className="eps-squad-member-choice"
          aria-pressed={member?.id === person.id} onClick={() => setMember(person.id)}>
          <Avatar member={person} /><span>{fullName(person)}</span>
        </button>)}
      </div>
      <button type="button" className="eps-squad-button" disabled={!member || pending} onClick={async () => {
        if (member && await run(detailPath(group.id, `/demo-tickets/${ticket.id}`), { memberId: member.id }, "PATCH")) {
          setMessage(`Biletul a fost distribuit către ${fullName(member)}.`);
          setMember(undefined);
          refresh();
        }
      }}>Distribuie biletul</button>
    </> : <p>Toți membrii au primit biletul demo.</p>)}
    <p className="eps-squad-section-status" role="status">{message}</p>
  </div>;
}

function Wristband({ demo, run, pending, refresh }: { demo: NonNullable<Group["demo"]>; run: Run; pending: boolean; refresh: () => void }) {
  const { reference, balanceMinor, poolMinor } = demo.wristband;
  const [action, setAction] = useState<"topUp" | "contribute">("topUp");
  const [amount, setAmount] = useState("");
  const [message, setMessage] = useState("");
  const contribution = action === "contribute";
  const amountMinor = Math.round(Number(amount) * 100);
  const maxAmount = contribution ? Math.min(balanceMinor, 100000) : 100000;
  return <div className="eps-squad-grid">
    <section className="eps-squad-band" aria-labelledby="eps-squad-band-title">
      <header><h2 id="eps-squad-band-title">Brățara mea</h2><span>{reference}</span></header>
      <dl className="eps-squad-wallet">
        <div><dt>Sold personal</dt><dd>{money(balanceMinor)}</dd></div>
        <div><dt>Fondul Squad</dt><dd>{money(poolMinor)}</dd></div>
      </dl>
      <p>Solduri demo</p>
    </section>
    {panel("Mișcă banii", <form onSubmit={async event => {
      event.preventDefault();
      if (await run("/squads/demo", { action, amountMinor }, "PATCH")) {
        setMessage(contribution ? `${money(amountMinor)} au intrat în fondul Squad.` : `Brățara a fost alimentată cu ${money(amountMinor)}.`);
        setAmount("");
        refresh();
      }
    }}>
      <div className="eps-squad-mode" aria-label="Tipul operațiunii">
        <button type="button" className="eps-squad-pill" aria-pressed={!contribution} onClick={() => { setAction("topUp"); setAmount(""); setMessage(""); }}>Alimentează</button>
        <button type="button" className="eps-squad-pill" aria-pressed={contribution} onClick={() => { setAction("contribute"); setAmount(""); setMessage(""); }}>Mută în fond</button>
      </div>
      <p className="eps-squad-muted">{contribution ? "Suma pleacă de pe brățara ta și intră în fondul grupului." : "Adaugă bani demo pe brățară."}</p>
      <div className="eps-squad-actions" aria-label="Sume rapide">{[25, 50, 100].filter(value => value * 100 <= maxAmount).map(value =>
        <button key={value} type="button" className="eps-squad-pill" aria-pressed={Number(amount) === value} onClick={() => setAmount(String(value))}>{value} lei</button>)}</div>
      <label>Sumă în lei<input name="amount" type="number" step="0.01" min="0.01" max={maxAmount / 100} required inputMode="decimal"
        value={amount} onChange={event => setAmount(event.target.value)} /></label>
      <button className="eps-squad-button" disabled={pending || amountMinor < 1 || amountMinor > maxAmount}>
        {contribution ? "Transferă în fond" : "Alimentează brățara"}
      </button>
      {message && <p role="status">{message}</p>}
    </form>)}
  </div>;
}

const escapeIcs = (value: string) => value.replace(/\\/gu, "\\\\").replace(/[;,]/gu, "\\$&").replace(/\r?\n/gu, "\\n");
const calendarStamp = (date: Date) => date.toISOString().replaceAll(/[-:]/gu, "").replace(/\.\d{3}Z/u, "Z");

function addCalendar(group: Group, meeting: Meeting) {
  const text = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//EPS//Squad//RO", "BEGIN:VEVENT",
    `UID:${group.id}-${calendarStamp(new Date(meeting.at))}@eps`, `DTSTAMP:${calendarStamp(new Date())}`,
    `DTSTART:${calendarStamp(new Date(meeting.at))}`, `SUMMARY:${escapeIcs("Întâlnire Squad " + group.name)}`,
    `LOCATION:${escapeIcs(meeting.place)}`,
    ...(meeting.latitude !== undefined && meeting.longitude !== undefined ? [`GEO:${meeting.latitude};${meeting.longitude}`] : []),
    "BEGIN:VALARM", "TRIGGER:-PT5M", "ACTION:DISPLAY", "DESCRIPTION:Întâlnire Squad",
    "END:VALARM", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/calendar;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "eps-squad.ics";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function GroupDetails({ group, run, refresh, pending }: { group: Group; run: Run; refresh: () => void; pending: boolean }) {
  const [invitation, setInvitation] = useState("");
  const [copied, setCopied] = useState(false);
  const [pin, setPin] = useState<{ latitude: number; longitude: number }>();
  const [pinMessage, setPinMessage] = useState("");
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const meeting = group.meeting;
  const waits = group.gateWaits.filter(wait => wait.reportedAt > Date.now() - gateDuration);
  const assigned = new Set(group.demo?.tickets.map(ticket => ticket.memberId));
  return <div className="eps-squad-group-layout">
    <div className="eps-squad-group-meeting">
    {panel("Punct de întâlnire", <>
      {meeting && <div className="eps-squad-meeting eps-squad-meeting-card">
        <strong>{meeting.place}</strong>
        <time dateTime={meeting.at}>{eventDate(group.event?.timeZone ?? "Europe/Bucharest", "date").format(new Date(meeting.at))}</time>
        {Date.parse(meeting.at) - Date.now() > 0 && Date.parse(meeting.at) - Date.now() <= 5 * 60_000 &&
          <p role="status">Întâlnirea începe în mai puțin de cinci minute.</p>}
        <div className="eps-squad-actions">
          <button type="button" className="eps-squad-button" onClick={() => {
            if (meeting.latitude !== undefined && meeting.longitude !== undefined) setPin({ latitude: meeting.latitude, longitude: meeting.longitude });
            else setPin(undefined);
            setPinMessage(""); setSaved(false); setEditing(!editing);
          }}>{editing ? "Închide editarea" : "Schimbă întâlnirea"}</button>
          {Date.parse(meeting.at) > Date.now() && <button type="button" className="eps-squad-link" onClick={() => addCalendar(group, meeting)}>Adaugă alarma în calendar</button>}
          {meeting.latitude !== undefined && meeting.longitude !== undefined &&
            <a className="eps-squad-link" href={`https://www.openstreetmap.org/?mlat=${meeting.latitude}&mlon=${meeting.longitude}#map=18/${meeting.latitude}/${meeting.longitude}`}>Deschide harta</a>}
        </div>
      </div>}
      {(editing || !meeting) && <form onSubmit={async event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const at = new Date(String(fields.get("at")));
        if (!Number.isFinite(at.getTime())) return;
        const body = { place: String(fields.get("place")), at: at.toISOString(), ...pin } satisfies ApiBody<"squadMeeting">;
        if (await run(detailPath(group.id, "/meeting"), body, "PATCH")) {
          setSaved(true); setEditing(false); refresh();
        }
      }}>
        {group.event?.archive && <p className="eps-squad-muted">Setează o dată viitoare ca să testezi alarma de grup.</p>}
        <div className="eps-squad-fields">
          <label>Locul întâlnirii<input name="place" maxLength={250} defaultValue={meeting?.place} required /></label>
          <label>Data și ora locală<input name="at" type="datetime-local" required /></label>
        </div>
        <div className="eps-squad-actions">
          <button className="eps-squad-link" type="button" onClick={() => {
            if (!navigator.geolocation) { setPinMessage("Telefonul nu poate accesa locația."); return; }
            navigator.geolocation.getCurrentPosition(({ coords }) => {
              setPin({ latitude: Number(coords.latitude.toFixed(5)), longitude: Number(coords.longitude.toFixed(5)) });
              setPinMessage("Locația va fi partajată cu grupul când salvezi.");
            }, () => setPinMessage("Locația nu a putut fi obținută."), { timeout: 8000 });
          }}>Folosește locația mea</button>
          {pin && <button type="button" className="eps-squad-link" onClick={() => { setPin(undefined); setPinMessage(""); }}>Elimină reperul de pe hartă</button>}
          <button className="eps-squad-button" disabled={pending}>Salvează întâlnirea</button>
        </div>
        {pinMessage && <p role="status">{pinMessage}</p>}
      </form>}
      {saved && <p role="status">Întâlnirea a fost actualizată pentru grup.</p>}
    </>)}
    </div>
    {group.event && <div className="eps-squad-group-gates">
    {panel(group.demo ? "Cozi la intrare · demo" : "Cozi la intrare", waits.length > 0
      ? <ul className="eps-squad-list">{waits.map((wait, index) => <li key={wait.gate} className={index === 0 ? "eps-squad-gate-fastest" : undefined}>
          <div><strong>{wait.gate}</strong><span>{index === 0 ? "Cea mai mică estimare · " : ""}actualizată la {eventDate(group.event!.timeZone).format(new Date(wait.reportedAt))}</span></div>
          <strong>{wait.minutes} min</strong>
        </li>)}</ul>
      : <p>Operatorii nu au publicat estimări în ultimele zece minute.</p>)}
    </div>}
    <div className="eps-squad-group-people">
    {panel("Membrii grupului", <>
      <ul className="eps-squad-list eps-squad-people">{group.members.map(member => <li key={member.id}>
        <Avatar member={member} /><div><strong>{fullName(member)}</strong>{member.id === group.ownerId ? <span>Organizatorul grupului</span>
          : group.demo && <span>Prieten fictiv</span>}</div>
          {group.demo && <span className="eps-squad-counter">{assigned.has(member.id) ? "Are bilet" : "Așteaptă biletul"}</span>}
      </li>)}</ul>
      {!group.demo && group.ownerId === group.viewerId && <button className="eps-squad-button" disabled={pending} onClick={async () => {
        const result = await run<ApiResult<"inviteSquad">>(detailPath(group.id, "/invitations"), {});
        if (result) {
          setCopied(false);
          setInvitation(new URL(`/squad/#token=${result.token}`, window.location.origin).href);
        }
      }}>{invitation ? "Generează alt link" : "Creează link de invitație"}</button>}
      {invitation && <div className="eps-squad-fields">
        <label>Link de invitație<input readOnly value={invitation} onFocus={event => event.currentTarget.select()} /></label>
        <button className="eps-squad-link" type="button" onClick={async () => {
          try { await navigator.clipboard.writeText(invitation); setCopied(true); } catch { setCopied(false); }
        }}>{copied ? "Link copiat" : "Copiază linkul"}</button>
      </div>}
      {invitation && <p className="eps-squad-muted">Linkul este valabil șapte zile. Un link nou îl înlocuiește.</p>}
    </>)}
    </div>
  </div>;
}

function Expenses({ group, run, pending, refresh }: { group: Group; run: Run; pending: boolean; refresh: () => void }) {
  const [amount, setAmount] = useState("");
  const [participants, setParticipants] = useState(() => group.members.map(member => member.id));
  const [saved, setSaved] = useState(false);
  const own = group.members.find(member => member.id === group.viewerId)?.netMinor ?? 0;
  const amountMinor = Math.round(Number(amount) * 100);
  const share = participants.length ? Math.floor(amountMinor / participants.length) : 0;
  const uneven = Boolean(participants.length && amountMinor % participants.length);
  return <div className="eps-squad-grid">
    {panel("Decontul grupului", <>
      <div className="eps-squad-settlement"><span>{own > 0 ? "Ai de primit" : own < 0 ? "Ai de plătit" : "Decontul tău este echilibrat"}</span><strong>{money(Math.abs(own))}</strong></div>
      <ul className="eps-squad-list">{group.members.map(member => <li key={member.id}>
        <strong>{fullName(member)}</strong><span>{member.netMinor > 0 ? "De primit" : member.netMinor < 0 ? "De plătit" : "Echilibrat"} · {money(Math.abs(member.netMinor))}</span>
      </li>)}</ul>
      <h3>Cheltuieli recente</h3>
      {!group.expenses.length && <p className="eps-squad-muted">Cheltuielile salvate apar aici.</p>}
      <ul className="eps-squad-list">{[...group.expenses].reverse().map(expense => <li key={expense.id}>
        <div><strong>{expense.description}</strong><span>{expense.funding === "pool" ? "Fondul Squad"
          : fullName(group.members.find(member => member.id === expense.memberId))} · {expense.shares.length} persoane</span></div>
        <strong>{money(expense.amountMinor)}</strong>
        <details className="eps-squad-split"><summary>Împărțirea sumei</summary>
          <dl>{expense.shares.map(share => <div key={share.memberId}>
            <dt>{fullName(group.members.find(member => member.id === share.memberId))}</dt><dd>{money(share.amountMinor)}</dd>
          </div>)}</dl>
        </details>
      </li>)}</ul>
    </>)}
    {panel("Înregistrează o cheltuială din brățară", <form onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      if (await run(detailPath(group.id, "/expenses"), { description: String(fields.get("description")), participants, amountMinor,
        ...(group.demo && { funding: fields.get("funding") }) })) {
        form.reset();
        setAmount("");
        setParticipants(group.members.map(member => member.id));
        setSaved(true);
        refresh();
      }
    }}>
      <p className="eps-squad-muted">{group.demo ? "Brățara debitează soldul și calculează decontul. Fondul comun acoperă direct partea fiecăruia."
        : "Introdu suma pe care ai plătit-o. Split-ul calculează cât are fiecare de decontat."}</p>
      <div className="eps-squad-fields"><label>Detalii<input name="description" maxLength={250} required /></label>
        <label>Sumă în lei<input name="amount" type="number" step="0.01" min="0.01" max="100000" required inputMode="decimal"
          value={amount} onChange={event => { setSaved(false); setAmount(event.target.value); }} /></label></div>
      {group.demo && <label>Plătește din<select name="funding"><option value="wristband">Brățară · {money(group.demo.wristband.balanceMinor)}</option>
        <option value="pool">Fondul Squad · {money(group.demo.wristband.poolMinor)}</option></select></label>}
      <fieldset><legend>Cine împarte cheltuiala?</legend>
        {group.members.map(member => <label key={member.id} className="eps-squad-check"><input type="checkbox" checked={participants.includes(member.id)}
          onChange={event => setParticipants(event.target.checked ? [...participants, member.id] : participants.filter(value => value !== member.id))} />{fullName(member)}</label>)}
      </fieldset>
      {amountMinor > 0 && participants.length > 0 && <p className="eps-squad-split-preview" aria-live="polite">
        {uneven ? `Între ${money(share)} și ${money(share + 1)}` : money(share)} de persoană · {participants.length} {participants.length === 1 ? "membru" : "membri"}
      </p>}
      <button className="eps-squad-button" disabled={pending || !participants.length || amountMinor < 1}>Salvează și împarte suma</button>
      {saved && <p role="status">Cheltuiala și împărțirea au fost salvate.</p>}
    </form>)}
  </div>;
}

function SquadOverview({ group, show }: { group: Group; show: (tab: SquadTab, entry?: ArchiveEntry) => void }) {
  const { event, demo, meeting } = group;
  const calendar = festivalCalendar(event?.timeZone ?? "Europe/Bucharest");
  const highlights = [...group.timeline].sort((a, b) => b.votes - a.votes).slice(0, 3);
  const distributed = demo?.tickets.filter(ticket => ticket.memberId !== null).length ?? 0;
  const available = (demo?.tickets.length ?? 0) - distributed;
  return <div className="eps-squad-overview">
    <section className="eps-squad-panel eps-squad-brief" aria-labelledby="eps-squad-brief-title">
      <div>
        <p className="eps-squad-overline">{group.memberCount} în Squad</p>
        <h2 id="eps-squad-brief-title">Planul grupului</h2>
        <p className="eps-squad-muted">{group.myPicks.length
          ? `Ai votat ${group.myPicks.length} ${group.myPicks.length === 1 ? "artist" : "artiști"}. Poți actualiza selecția oricând.`
          : "Votează artiștii pe care vrei să îi vezi sau alege un set direct din grilă."}</p>
      </div>
      <div className="eps-squad-actions">
        <button type="button" className={group.myPicks.length ? "eps-squad-link" : "eps-squad-button"}
          onClick={() => show("program", { view: "vote" })}>Votează artiști</button>
        <button type="button" className={group.myPicks.length ? "eps-squad-button" : "eps-squad-link"}
          onClick={() => show("program", { view: "plan" })}>Vezi planul pe zile</button>
      </div>
      {highlights.length > 0 && <ul className="eps-squad-highlights" aria-label="Cele mai votate seturi din plan">
        {highlights.map(slot => {
          const day = calendar.day(slot.startsAt);
          const time = calendar.time(slot.startsAt);
          return <li key={slot.id}><button type="button" className="eps-squad-highlight" onClick={() => show("program", { view: "plan", day, slot: slot.id })}>
            <time dateTime={slot.startsAt}>{calendar.date(slot.startsAt)}<br />{time}</time>
            <span><strong>{slot.artist}</strong><small>{slot.stage}
              {time < "08:00" && ` · noaptea de ${dayLabel.format(new Date(day + "T12:00:00Z"))}`}
            </small></span><span aria-hidden="true">↗</span>
          </button></li>;
        })}
      </ul>}
    </section>
    <div className="eps-squad-shortcuts">
      {demo && <button type="button" className="eps-squad-shortcut" onClick={() => show("tickets")}>
        <span><span className="eps-squad-overline">Bilete demo</span><strong>{distributed} din {demo.tickets.length} distribuite</strong>
          <small>{available ? available === 1 ? "Mai ai un bilet de distribuit" : `Mai ai ${available} bilete de distribuit` : "Toate biletele sunt distribuite"}</small></span>
        <span aria-hidden="true">↗</span>
      </button>}
      <button type="button" className="eps-squad-shortcut" onClick={() => show("group")}>
        <span><span className="eps-squad-overline">Grup și întâlnire</span><strong>{meeting?.place ?? "Alege unde vă întâlniți"}</strong>
          <small>{group.memberCount} membri{group.gateWaits[0] && demo ? ` · ${group.gateWaits[0].gate}, ${group.gateWaits[0].minutes} min (demo)` : ""}</small></span>
        <span aria-hidden="true">↗</span>
      </button>
      {demo && <button type="button" className="eps-squad-shortcut" onClick={() => show("wristband")}>
        <span><span className="eps-squad-overline">Bani demo</span><strong>{money(demo.wristband.balanceMinor)} pe brățară</strong>
          <small>{money(demo.wristband.poolMinor)} în fondul comun</small></span>
        <span aria-hidden="true">↗</span>
      </button>}
    </div>
  </div>;
}

function GroupWorkspace({ group, run, refresh, pending }: { group: Group; run: Run; refresh: () => Promise<boolean>; pending: boolean }) {
  const archive = group.event?.archive;
  const [tab, setTab] = useState<SquadTab>(archive ? "overview" : "program");
  const [archiveEntry, setArchiveEntry] = useState<ArchiveEntry>({ view: "plan" });
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const requested = query.get("tab");
    if (requested && Object.hasOwn(tabs, requested) && (requested !== "wristband" || group.demo) &&
      (requested !== "overview" || archive)) setTab(requested as SquadTab);
    setArchiveEntry({ view: query.get("view") === "vote" ? "vote" : "plan",
      day: query.get("day") ?? undefined, slot: query.get("slot") ?? undefined });
  }, [Boolean(group.demo), Boolean(archive)]);
  const select = (next: SquadTab, entry = archiveEntry, focus = next !== tab) => {
    setTab(next);
    setArchiveEntry(entry);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", next);
    if (next === "program" && archive) {
      url.searchParams.set("view", entry.view);
      if (entry.day) url.searchParams.set("day", entry.day);
      else url.searchParams.delete("day");
      if (entry.slot) url.searchParams.set("slot", entry.slot);
      else url.searchParams.delete("slot");
    } else {
      url.searchParams.delete("view");
      url.searchParams.delete("day");
      url.searchParams.delete("slot");
    }
    window.history.replaceState(null, "", url);
    if (focus) window.requestAnimationFrame(() => {
      if (!content.current) return;
      content.current.focus({ preventScroll: true });
      const { top } = content.current.getBoundingClientRect();
      if (top < 12 || top > window.innerHeight - 120) content.current.scrollIntoView({ block: "start" });
    });
  };
  const untilMeeting = group.meeting ? Date.parse(group.meeting.at) - Date.now() : -1;
  const moneyTab = tab === "wristband" || tab === "expenses";
  const visibleTabs: SquadTab[] = archive ? ["overview", "program", "tickets", "group", group.demo ? "wristband" : "expenses"]
    : ["program", "tickets", "group", "expenses", ...(group.demo ? ["wristband" as const] : [])];
  return <>
    <a className="eps-squad-back" href="/squad/"><span aria-hidden="true">←</span> Squad-urile mele</a>
    {archive && group.event ? <header className="eps-squad-hero" data-compact={tab !== "overview"}>
      <img className="eps-squad-hero-image" src={group.event.image} alt="" fetchPriority="high" />
      <div className="eps-squad-hero-content">
        <span className="eps-squad-overline">Squad demo · Arhiva festivalului</span>
        <h1>{group.event.name}</h1>
        <p>{archive.dates} <span aria-hidden="true">/</span> {group.event.venue}</p>
        {tab === "overview" && <div className="eps-squad-hero-footer">
          <div className="eps-squad-avatar-stack">{group.members.map(member => <Avatar key={member.id} member={member} />)}</div>
          <button type="button" className="eps-squad-hero-team" onClick={() => select("group")}>Squad-ul tău <span aria-hidden="true">↗</span></button>
        </div>}
      </div>
    </header> : <header className="eps-squad-heading"><h1>{group.name}</h1>
      {group.event && <p>{group.event.name} · {group.event.venue}</p>}</header>}
    {tab !== "group" && untilMeeting > 0 && untilMeeting <= 5 * 60_000 && <div className="eps-squad-panel">
      <p role="status">Întâlnirea începe în curând la {group.meeting?.place}.</p>
      <button className="eps-squad-link" type="button" onClick={() => select("group")}>Deschide punctul de întâlnire</button>
    </div>}
    {!group.event && (group.ownerId === group.viewerId ? <EventPicker group={group} run={run} refresh={refresh} pending={pending} />
      : <p>Organizatorul grupului va alege evenimentul.</p>)}
    <nav aria-label="Secțiunile grupului" className="eps-squad-tabs">{visibleTabs.map(key => <button key={key}
      type="button" aria-pressed={tab === key || Boolean(archive && key === "wristband" && moneyTab)}
      className="eps-squad-pill" onClick={() => select(key)}>{archive && key === "wristband" ? "Bani" : tabs[key]}</button>)}</nav>
    <div className="eps-squad-content" ref={content} tabIndex={-1}>
    {tab === "overview" && archive && <SquadOverview group={group} show={select} />}
    {tab === "program" && (archive ? <ArchiveProgramme group={group} entry={archiveEntry} onChange={(entry, focus) => select("program", entry, focus ?? false)} pending={pending} changeVote={async input => {
      if (!await run(detailPath(group.id, "/votes"), input, "PATCH")) return false;
      return refresh();
    }} chooseSet={async input => {
      if (!await run(detailPath(group.id, "/route"), input, "PATCH")) { await refresh(); return false; }
      return refresh();
    }} /> : <Programme group={group} run={run} refresh={refresh} pending={pending} />)}
    {tab === "tickets" && (group.demo ? <DemoTickets group={group} run={run} pending={pending} refresh={refresh} />
      : <GroupTickets group={group} run={run} pending={pending} />)}
    {tab === "group" && <GroupDetails group={group} run={run} pending={pending} refresh={refresh} />}
    {archive && group.demo && moneyTab && <div className="eps-squad-mode" aria-label="Brățară și decont">
      <button type="button" className="eps-squad-pill" aria-pressed={tab === "wristband"} onClick={() => select("wristband")}>Brățară și fond comun</button>
      <button type="button" className="eps-squad-pill" aria-pressed={tab === "expenses"} onClick={() => select("expenses")}>Cheltuieli și decont</button>
    </div>}
    {tab === "expenses" && <Expenses group={group} run={run} pending={pending} refresh={refresh} />}
    {tab === "wristband" && group.demo && <Wristband demo={group.demo} run={run} pending={pending} refresh={refresh} />}
    </div>
    {archive && <footer className="eps-squad-credits">
      <a href={archive.editionUrl}>Arhiva ediției</a>
      <a href={archive.programmeUrl}>Sursa programului</a>
      {archive.photo && <span>Foto <a href={archive.photo.url}>{archive.photo.author}</a> · <a href={archive.photo.licenseUrl}>CC BY-SA 4.0</a> · decupată</span>}
    </footer>}
  </>;
}

export function SquadPage() {
  const [state, setState] = useState<{ id?: string; token?: string }>();
  const [groups, setGroups] = useState<Groups>();
  const [group, setGroup] = useState<Group>();
  const [guest, setGuest] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const working = useRef(false);
  const latest = useRef<{ signature: string; key: string } | undefined>(undefined);
  const abort = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    abort.current = controller;
    const fragment = clearFragment();
    let token = fragment && /^[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/u.test(fragment) ? fragment : undefined;
    try {
      if (token) sessionStorage.setItem(tokenKey, token);
      else token = sessionStorage.getItem(tokenKey) ?? undefined;
    } catch { /* The fragment can still be used by a signed-in user. */ }
    const id = new URLSearchParams(window.location.search).get("id") ?? undefined;
    setState({ id, token });
    return () => controller.abort();
  }, []);
  const refresh = useCallback(async () => {
    if (!state || !abort.current) return false;
    const signal = abort.current.signal;
    try {
      if (state.id) setGroup(await request<Group>(detailPath(state.id), signal));
      else setGroups(await request<Groups>("/squads", signal));
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      if (error instanceof ApiError && error.status === 401) setGuest(true);
      else setError(note(error));
      return false;
    }
  }, [state]);
  useEffect(() => {
    void refresh();
    if (!state?.id || guest) return;
    const interval = window.setInterval(() => { if (!document.hidden && !working.current) void refresh(); }, 20_000);
    return () => window.clearInterval(interval);
  }, [refresh, state?.id, guest]);

  const run: Run = async <T,>(path: string, payload: unknown, method: "PATCH" | "POST" = "POST"): Promise<T | undefined> => {
    if (working.current) return;
    working.current = true;
    setPending(true);
    setError("");
    const signature = JSON.stringify([path, payload]);
    if (latest.current?.signature !== signature) latest.current = { signature, key: idempotencyKey() };
    try {
      const result = await mutate<T>(path, payload, { method, key: latest.current.key, signal: abort.current?.signal });
      latest.current = undefined;
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setGuest(true);
      else setError(note(error));
    } finally { working.current = false; setPending(false); }
  };

  async function submit(event: FormEvent<HTMLFormElement>, token?: string) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const firstName = String(data.get("firstName"));
    const lastName = String(data.get("lastName"));
    const result = token
      ? await run<ApiResult<"joinSquad">>("/squads/join", { token, firstName, lastName })
      : await run<ApiResult<"createSquad">>("/squads", { name: String(data.get("name")), firstName, lastName });
    if (result) {
      try { sessionStorage.removeItem(tokenKey); } catch { /* Storage can be disabled. */ }
      window.location.assign(link(result.id));
    }
  }

  return <main className="eps-squad">
    {!group || guest ? <header className="eps-squad-heading"><h1>Squad</h1></header> : null}
    {error && <p className="eps-squad-feedback" role="alert">{error}</p>}
    {guest ? panel("Intră în cont", <>
      <p>Conectează-te pentru a crea sau a intra într-un grup.</p>
      <a className="eps-squad-button" href={resourceLink("/v1/auth/login", { returnTo: state?.id ? link(state.id) : "/squad/" })}>Conectează-te</a>
    </>) : group ? <GroupWorkspace key={group.id} group={group} run={run} refresh={refresh} pending={pending} />
      : groups && state ? <>
        {state.token && panel("Intră în Squad", <form onSubmit={event => void submit(event, state.token)}>
          <PersonFields /><div className="eps-squad-actions"><button className="eps-squad-button" disabled={pending}>Acceptă invitația</button>
            <button type="button" className="eps-squad-link" onClick={() => {
              try { sessionStorage.removeItem(tokenKey); } catch { /* Storage can be disabled. */ }
              setError(""); setState({ ...state, token: undefined });
            }}>Înapoi la grupurile mele</button></div>
        </form>)}
        {!state.token && <div className="eps-squad-grid">
          {groups.length > 0 && panel("Squad-urile mele", <ul className="eps-squad-list">{groups.map(item => <li key={item.id}>
            <a href={link(item.id)}>{item.name}</a><span>{item.memberCount} {item.memberCount === 1 ? "membru" : "membri"}</span>
          </li>)}</ul>)}
          {panel("Creează un Squad", <form onSubmit={event => void submit(event)}>
            <label>Numele grupului<input name="name" maxLength={100} required /></label>
            <PersonFields /><button className="eps-squad-button" disabled={pending}>Creează grupul</button>
          </form>)}
        </div>}
      </> : !error && <p role="status">Încărcăm Squad…</p>}
    {error && !guest && !group && !groups && <a className="eps-squad-link" href="/squad/">Înapoi la Squad</a>}
  </main>;
}
