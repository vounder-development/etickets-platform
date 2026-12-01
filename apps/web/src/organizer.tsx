"use client";

import { useEffect, useState, type FormEvent } from "react";
import { ApiError, idempotencyKey, mutate, request, resourceLink, type ApiBody, type ApiResult } from "./api";

type EventPage = ApiResult<"organizerEvents">;
type Entry = EventPage["items"][number];
type Draft = ApiBody<"saveOrganizerDraft">["event"];
type Offer = Draft["offers"][number];
const endpoint = "/admin/organizer/events";
const login = resourceLink("/v1/auth/login", { returnTo: "/organizer/" });
const types = { FESTIVAL: "Festival", CONCERT: "Concert", SHOW: "Spectacol", SPORT: "Sport", EXPERIENCE: "Experiență" } as const;
const access = { STANDARD: "Standard", GOLDEN: "Golden", VIP: "VIP", DAY: "O zi" } as const;
const sales = { OPEN: "Vânzare deschisă", PAUSED: "Vânzare în pauză", QUEUED: "Vânzare cu coadă", CLOSED: "Vânzare închisă",
  SCHEDULED: "Vânzare programată", SOLD_OUT: "Epuizat" } as const;

function emptyOffer(): Offer {
  return { offerId: idempotencyKey(), name: "", description: "", accessType: "STANDARD", version: 1,
    unitPriceMinor: 0, capacity: 100, maxQuantity: 4 };
}

function toInput(instant: string) {
  if (!instant) return "";
  const date = new Date(instant);
  return new Date(+date - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function splitList(value: FormDataEntryValue | null) {
  return String(value ?? "").split("\n").map(item => item.trim()).filter(Boolean);
}

function amount(value: FormDataEntryValue | null) {
  const parts = /^(\d+)(?:[.,](\d{1,2}))?$/u.exec(String(value ?? "").trim());
  if (!parts) throw new Error("Introdu un preț în lei, cu cel mult două zecimale.");
  return Number(parts[1]) * 100 + Number((parts[2] ?? "").padEnd(2, "0"));
}

function deliveryError(error: unknown) {
  return error instanceof Error ? error.message : "Schimbarea nu a putut fi confirmată.";
}

function DraftForm({ entry, busy, onCancel, onSave }: { entry?: Entry; busy: boolean; onCancel: () => void;
  onSave: (body: ApiBody<"saveOrganizerDraft">) => Promise<void> }) {
  const initial = entry?.event;
  const [programme, setProgramme] = useState(Boolean(initial?.officialUrl));
  const [offers, setOffers] = useState<Offer[]>(() => initial?.offers.length ? initial.offers : [emptyOffer()]);
  const [error, setError] = useState<string>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "").trim();
    setError(undefined);
    try {
      const slug = text("slug");
      const startAt = initial && text("startAt") === toInput(initial.startAt) ? initial.startAt : new Date(text("startAt")).toISOString();
      const endAt = initial && text("endAt") === toInput(initial.endAt) ? initial.endAt : new Date(text("endAt")).toISOString();
      if (Date.parse(endAt) <= Date.parse(startAt)) throw new Error("Evenimentul trebuie să se încheie după ora de început.");
      const draft: Draft = {
        ...initial, eventId: initial?.eventId ?? slug, slug, name: text("name"), type: text("type") as Draft["type"],
        city: text("city"), venue: text("venue"), startAt, endAt, timeZone: initial?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        image: text("image"), officialUrl: programme ? text("officialUrl") : undefined, saleId: initial?.saleId ?? `${slug}-sale`,
        saleState: programme ? "CLOSED" : "PAUSED", saleOpensAt: undefined, description: text("description"),
        policy: { ...initial?.policy, assignmentRequired: data.has("assignment"), onlineCheckInRequired: data.has("checkIn") },
        genres: splitList(data.get("genres")), lineup: splitList(data.get("lineup")), schedule: initial?.schedule ?? [],
        access: splitList(data.get("access")),
        offers: programme ? [] : offers.map((offer, index) => ({ ...offer, name: text(`name-${index}`),
          description: text(`description-${index}`), accessType: text(`access-${index}`) as Offer["accessType"],
          unitPriceMinor: amount(data.get(`price-${index}`)), capacity: Number(text(`capacity-${index}`)),
          maxQuantity: Number(text(`max-${index}`)) })),
      };
      await onSave({ event: draft, reason: text("reason"), revision: entry?.revision ?? 0 });
    } catch (failure) { setError(deliveryError(failure)); }
  }

  return <section className="eps-gate-panel" aria-label="Ciornă">
    <h2>{initial ? `Editează ${initial.name}` : "Eveniment nou"}</h2>
    <form className="eps-organizer-form" onSubmit={submit}>
      <fieldset disabled={busy}>
        <div className="eps-organizer-grid">
          <label>Nume<input name="name" defaultValue={initial?.name} required maxLength={250} /></label>
          <label>Adresă în catalog<input name="slug" defaultValue={initial?.slug} required maxLength={120} pattern="[A-Za-z0-9_\-]+" /></label>
          <label>Tip<select name="type" defaultValue={initial?.type}>{Object.entries(types).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
          <label>Publicare<select value={programme ? "programme" : "tickets"} onChange={event => setProgramme(event.target.value === "programme")}>
            <option value="tickets">Vânzare prin EPS</option><option value="programme">Prezență în program</option>
          </select></label>
          <label>Oraș<input name="city" defaultValue={initial?.city} required maxLength={250} /></label>
          <label>Locație<input name="venue" defaultValue={initial?.venue} required maxLength={250} /></label>
          <label>Început<input name="startAt" type="datetime-local" defaultValue={toInput(initial?.startAt ?? "")} required /></label>
          <label>Sfârșit<input name="endAt" type="datetime-local" defaultValue={toInput(initial?.endAt ?? "")} required /></label>
        </div>
        <p>Orele se introduc în fusul browserului.</p>
        <label>Calea afișului în EPS<input name="image" placeholder="/assets/afis.webp" defaultValue={initial?.image} maxLength={500} required={!programme} /></label>
        {programme && <label>Adresa oficială<input type="url" name="officialUrl" defaultValue={initial?.officialUrl} required maxLength={2048} /></label>}
        <label>Descriere<textarea name="description" defaultValue={initial?.description} maxLength={3000} /></label>
        <div className="eps-organizer-grid">
          <label>Genuri, unul pe rând<textarea name="genres" defaultValue={initial?.genres.join("\n")} /></label>
          <label>Artiști, unul pe rând<textarea name="lineup" defaultValue={initial?.lineup.join("\n")} /></label>
        </div>
        <label>Informații de acces, una pe rând<textarea name="access" defaultValue={initial?.access.join("\n")} /></label>
        {!programme && <>
          <label className="eps-organizer-check"><input name="assignment" type="checkbox" defaultChecked={initial?.policy.assignmentRequired} /> Bilete nominale</label>
          <label className="eps-organizer-check"><input name="checkIn" type="checkbox" defaultChecked={initial?.policy.onlineCheckInRequired} /> Check-in online obligatoriu</label>
          <h3>Oferte</h3>
          {offers.map((offer, index) => <fieldset className="eps-organizer-offer" key={offer.offerId}>
            <legend>Oferta {index + 1}</legend>
            <div className="eps-organizer-grid">
              <label>Nume<input name={`name-${index}`} defaultValue={offer.name} required maxLength={250} /></label>
              <label>Acces<select name={`access-${index}`} defaultValue={offer.accessType}>{Object.entries(access).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
              <label>Preț în lei<input name={`price-${index}`} type="number" min="0.01" max="100000" step="0.01" defaultValue={offer.unitPriceMinor ? offer.unitPriceMinor / 100 : undefined} required /></label>
              <label>Capacitate<input name={`capacity-${index}`} type="number" min="0" max="10000000" defaultValue={offer.capacity} required /></label>
              <label>Maximum pe comandă<input name={`max-${index}`} type="number" min="1" max="8" defaultValue={offer.maxQuantity} required /></label>
            </div>
            <label>Descrierea ofertei<textarea name={`description-${index}`} defaultValue={offer.description} maxLength={1500} /></label>
            {offers.length > 1 && <button className="eps-gate-link" type="button" onClick={() => setOffers(current => current.filter(item => item.offerId !== offer.offerId))}>Elimină oferta</button>}
          </fieldset>)}
          {offers.length < 25 && <button className="eps-gate-link" type="button" onClick={() => setOffers(current => [...current, emptyOffer()])}>Adaugă ofertă</button>}
        </>}
        <label>Motivul salvării<input name="reason" maxLength={250} required /></label>
        <div className="eps-gate-controls"><button className="eps-gate-button" type="submit">Salvează ciorna</button>
          <button className="eps-gate-link" type="button" onClick={onCancel}>Renunță</button></div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  </section>;
}

function PublishedActions({ entry, busy, update }: { entry: Entry; busy: boolean;
  update: (entry: Entry, operation: "publish" | "sale" | "offers", body: object) => Promise<void> }) {
  const [action, setAction] = useState<"publish" | "sale" | "offers">();
  const [error, setError] = useState<string>();
  const { event } = entry;
  const canSell = ["OPEN", "QUEUED", "PAUSED"].includes(event.saleState);
  const toggleLabel = event.saleState === "PAUSED" ? "Reia vânzarea" : "Pune vânzarea pe pauză";

  async function submit(form: FormEvent<HTMLFormElement>) {
    form.preventDefault();
    if (!action) return;
    const data = new FormData(form.currentTarget);
    const base = { revision: entry.revision, reason: String(data.get("reason") ?? "").trim() };
    setError(undefined);
    try {
      if (action === "publish") await update(entry, action, base);
      if (action === "sale") await update(entry, action, { ...base, state: event.saleState === "PAUSED" ? "OPEN" : "PAUSED" });
      if (action === "offers") {
        const prices = event.offers.map(offer => ({ offerId: offer.offerId, unitPriceMinor: amount(data.get(offer.offerId)) }))
          .filter((offer, index) => offer.unitPriceMinor !== event.offers[index].unitPriceMinor);
        if (!prices.length) throw new Error("Schimbă cel puțin un preț.");
        await update(entry, action, { ...base, prices });
      }
      setAction(undefined);
    } catch (failure) { setError(deliveryError(failure)); }
  }

  if (!action) return <div className="eps-gate-controls">
    {entry.state === "DRAFT" && <button className="eps-gate-link" type="button" onClick={() => setAction("publish")} disabled={busy}>Publică evenimentul</button>}
    {entry.state === "PUBLISHED" && canSell && <button className="eps-gate-link" type="button" onClick={() => setAction("sale")} disabled={busy}>{toggleLabel}</button>}
    {entry.state === "PUBLISHED" && event.offers.length > 0 && <button className="eps-gate-link" type="button" disabled={busy} onClick={() => setAction("offers")}>Editează prețuri</button>}
  </div>;
  return <form className="eps-organizer-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      {action === "offers" && event.offers.map(offer => <label key={offer.offerId}>{offer.name} · preț în lei
        <input name={offer.offerId} type="number" min="0.01" max="100000" step="0.01" defaultValue={offer.unitPriceMinor / 100} required />
      </label>)}
      <label>Motivul schimbării<input name="reason" maxLength={250} required /></label>
      <div className="eps-gate-controls"><button className="eps-gate-button" type="submit">{action === "sale" ? toggleLabel : action === "publish" ? "Confirmă publicarea" : "Confirmă prețurile"}</button>
        <button className="eps-gate-link" type="button" onClick={() => { setError(undefined); setAction(undefined); }}>Renunță</button></div>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </form>;
}

export function Organizer() {
  const [page, setPage] = useState<EventPage>();
  const [failure, setFailure] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Entry | "new">();
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    request<EventPage>(endpoint, controller.signal).then(result => { if (!controller.signal.aborted) setPage(result); })
      .catch(error => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && [401, 403].includes(error.status)) { setPage(undefined); setEditing(undefined); }
        setFailure(error);
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision]);

  async function nextPage(cursor: string) {
    setBusy(true);
    setNotice("");
    try {
      const next = await request<EventPage>(resourceLink(endpoint, { cursor }));
      setPage(current => ({ ...next, items: [...(current?.items ?? []), ...next.items] }));
    } catch (error) { setFailure(error); }
    finally { setBusy(false); }
  }

  async function save(path: string, method: "POST" | "PATCH", body: object, message: string) {
    setBusy(true);
    setNotice("");
    try {
      const saved = await mutate<Entry>(path, body, { method });
      setPage(current => ({ ...current, items: current?.items.some(item => item.event.eventId === saved.event.eventId)
        ? current.items.map(item => item.event.eventId === saved.event.eventId ? saved : item) : [saved, ...(current?.items ?? [])] }));
      setNotice(message);
    } finally { setBusy(false); }
  }

  function refresh() { setFailure(undefined); setLoading(true); setRevision(value => value + 1); }

  return <main className="eps-gate eps-organizer">
    <h1>Portal organizator</h1>
    <div className="eps-gate-controls"><a className="eps-gate-link" href="/operator/">Instrumentele operatorului</a>
      {page && <><button className="eps-gate-button" type="button" onClick={() => setEditing("new")} disabled={busy}>Eveniment nou</button>
        <button className="eps-gate-link" type="button" onClick={refresh} disabled={loading || busy}>Reîncarcă evenimentele</button></>}
    </div>
    {loading && <p role="status">Se încarcă evenimentele…</p>}
    {failure instanceof ApiError && failure.status === 401 ? <div><a className="eps-gate-button" href={login}>Conectează-te ca organizator</a></div> :
      failure ? <div className="eps-gate-panel"><p role="alert">{deliveryError(failure)}</p>
        <button className="eps-gate-link" type="button" onClick={refresh}>Încearcă din nou</button></div> : null}
    {notice && <p role="status">{notice}</p>}
    {editing && <DraftForm key={editing === "new" ? "new" : `${editing.event.eventId}/${editing.revision}`} busy={busy}
      entry={editing === "new" ? undefined : editing} onCancel={() => setEditing(undefined)} onSave={async body => {
        await save(endpoint, "POST", body, "Ciorna a fost salvată."); setEditing(undefined);
      }} />}
    {page?.items.length === 0 && <p>Nu ai evenimente în acest cont.</p>}
    {page?.items.map(entry => <section key={entry.event.eventId} className="eps-gate-panel">
      <div><h2>{entry.event.name}</h2><p>{entry.state === "DRAFT" ? "Ciornă" : sales[entry.event.saleState]} · {entry.event.city}</p></div>
      {entry.state === "DRAFT" ? <div><button className="eps-gate-link" type="button" onClick={() => setEditing(entry)} disabled={busy}>Editează ciorna</button></div> :
        <div><a className="eps-gate-link" href={resourceLink("/event/", { slug: entry.event.slug })}>Vezi în catalog</a></div>}
      <PublishedActions entry={entry} busy={busy} update={(item, operation, input) =>
        save(`${endpoint}/${encodeURIComponent(item.event.eventId)}/${operation}`, operation === "publish" ? "POST" : "PATCH", input,
          operation === "publish" ? "Evenimentul a fost publicat." : "Schimbarea a fost salvată.")} />
    </section>)}
    {page?.nextCursor && <div><button className="eps-gate-link" type="button" disabled={busy} onClick={() => void nextPage(page.nextCursor!)}>Mai multe evenimente</button></div>}
  </main>;
}
