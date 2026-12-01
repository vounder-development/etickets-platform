"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, idempotencyKey, request, resourceLink, type ApiBody, type ApiResult } from "./api";
import { gateApi } from "./api-client";
import { openGateCamera } from "./gate-camera";

type Event = ApiResult<"gateEvents">[number];
type Attempt = ApiBody<"scan">;
type Feedback = { tone: "success" | "warning" | "error"; message: string; retry?: Attempt; signIn?: boolean };
type Access =
  | { state: "loading" | "guest" | "error" }
  | { state: "ready"; events: Event[]; customerId?: string };

const login = resourceLink("/v1/auth/login", { returnTo: "/operator/" });

function eventInfo(event: Event) {
  const date = new Intl.DateTimeFormat("ro-RO", { dateStyle: "medium", timeZone: event.timeZone }).format(new Date(event.startAt));
  return `${date} · ${event.venue}`;
}

function feedbackFor(result: ApiResult<"scan">): Feedback {
  if (result.accepted) return { tone: "success", message: "Intrare validată" };
  if (result.status === "CHECKED_IN") return { tone: "warning", message: "Bilet deja folosit" };
  if (result.status === "VOID") return { tone: "error", message: "Bilet anulat" };
  return { tone: "warning", message: "Check-in necesar" };
}

function scanError(error: unknown, attempt: Attempt): Feedback {
  if (error instanceof ApiError) {
    if (error.status === 401) return { tone: "warning", message: "Sesiunea operatorului a expirat.", signIn: true };
    if (error.status === 403) return { tone: "error", message: "Accesul la scanare nu mai este disponibil. Verifică din nou contul și evenimentul." };
    if (error.status === 404) return { tone: "error", message: "Cod invalid pentru acest eveniment" };
    if (!error.retryable && error.status < 500) return { tone: "error", message: error.message };
  }
  return { tone: "warning", message: "Rezultatul scanării nu a putut fi confirmat.", retry: attempt };
}

function cameraError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError") return "Permite accesul la cameră în setările browserului și încearcă din nou.";
    if (error.name === "NotFoundError" || error.name === "NotSupportedError") return "Camera nu este disponibilă pe acest dispozitiv sau în acest browser.";
  }
  return "Camera nu a putut fi pornită. Încearcă din nou.";
}

function CameraScanner({ event, onChange }: { event: Event; onChange?: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const camera = useRef<AbortController | null>(null);
  const activeScan = useRef<AbortController | null>(null);
  const armed = useRef(true);
  const [cameraState, setCameraState] = useState<"idle" | "opening" | "on">("idle");
  const [cameraMessage, setCameraMessage] = useState("");
  const [checking, setChecking] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>();

  function stopCamera() {
    camera.current?.abort();
    camera.current = null;
    setCameraState("idle");
  }

  useEffect(() => {
    function pauseWhenHidden() {
      if (document.hidden) stopCamera();
    }
    document.addEventListener("visibilitychange", pauseWhenHidden);
    return () => {
      document.removeEventListener("visibilitychange", pauseWhenHidden);
      camera.current?.abort();
      activeScan.current?.abort();
    };
  }, []);

  async function submit(attempt: Attempt) {
    if (activeScan.current) return;
    const controller = new AbortController();
    activeScan.current = controller;
    setChecking(true);
    setFeedback(undefined);
    let timedOut = false;
    const timeout = window.setTimeout(() => { timedOut = true; controller.abort(); }, 12_000);
    try {
      setFeedback(feedbackFor(await gateApi.scan(event.eventId, attempt, controller.signal)));
    } catch (error) {
      if (!controller.signal.aborted || timedOut) setFeedback(scanError(error, attempt));
    } finally {
      window.clearTimeout(timeout);
      activeScan.current = null;
      if (!controller.signal.aborted || timedOut) setChecking(false);
    }
  }

  async function startCamera() {
    if (!video.current || camera.current) return;
    const controller = new AbortController();
    camera.current = controller;
    setCameraMessage("");
    setCameraState("opening");
    try {
      await openGateCamera(video.current, controller.signal, credential => {
        if (!armed.current) return false;
        armed.current = false;
        if (!/^[A-Za-z0-9_-]{32,200}$/u.test(credential)) {
          setFeedback({ tone: "error", message: "Codul citit nu are formatul unui bilet EPS." });
        } else void submit({ credential, scanId: idempotencyKey() });
        return true;
      }, () => {
        stopCamera();
        setCameraMessage("Fluxul camerei s-a oprit. Pornește-l din nou.");
      });
      if (!controller.signal.aborted) setCameraState("on");
    } catch (error) {
      if (controller.signal.aborted) return;
      stopCamera();
      setCameraMessage(cameraError(error));
    }
  }

  function nextTicket() {
    armed.current = true;
    setFeedback(undefined);
  }

  return (
    <>
      <div className="eps-gate-current">
        <div><h2>{event.name}</h2><p>{eventInfo(event)}</p></div>
        {onChange && <button className="eps-gate-link" type="button" onClick={onChange} disabled={checking}>Schimbă evenimentul</button>}
      </div>
      <section className="eps-gate-panel" aria-label="Cameră pentru scanare">
        <div className="eps-gate-view" data-camera={cameraState}>
          <video ref={video} autoPlay muted playsInline aria-hidden="true" />
          <div className="eps-gate-viewfinder" aria-hidden="true"><i /><i /><i /><i /></div>
          {cameraState === "on" && !checking && !feedback && <span>Încadrează codul QR al biletului</span>}
          {cameraState === "opening" && <span role="status">Se deschide camera…</span>}
        </div>
        {cameraMessage && <p className="eps-gate-note" role="alert">{cameraMessage}</p>}
        {checking && <p className="eps-gate-feedback" role="status">Se verifică biletul…</p>}
        {feedback && <div className={`eps-gate-feedback eps-gate-${feedback.tone}`} role="status">
          <strong>{feedback.message}</strong>
        </div>}
        <div className="eps-gate-controls">
          {feedback?.signIn && <a className="eps-gate-button" href={login}>Conectează-te</a>}
          {feedback?.retry && <button className="eps-gate-button" type="button" onClick={() => void submit(feedback.retry!)}>Reîncearcă validarea</button>}
          {feedback && !feedback.signIn && <button className={feedback.retry ? "eps-gate-link" : "eps-gate-button"} type="button" onClick={nextTicket}>
            Scanează următorul bilet
          </button>}
          {cameraState === "idle" && !checking && !feedback && <button className="eps-gate-button" type="button" onClick={() => void startCamera()}>Pornește camera</button>}
          {cameraState !== "idle" && <button className="eps-gate-link" type="button" onClick={stopCamera}>
            {cameraState === "opening" ? "Anulează" : "Oprește camera"}
          </button>}
        </div>
      </section>
    </>
  );
}

function GateWaitForm({ event }: { event: Event }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  return <details className="eps-gate-panel eps-gate-wait">
    <summary>Actualizează coada la intrare</summary>
    <form onSubmit={async submit => {
      submit.preventDefault();
      if (pending) return;
      const fields = new FormData(submit.currentTarget);
      setPending(true);
      setMessage("");
      try {
        await gateApi.reportWait(event.eventId, { gate: String(fields.get("gate")), minutes: Number(fields.get("minutes")) });
        setMessage("Estimarea este vizibilă în Squad timp de zece minute.");
      } catch (error) {
        setMessage(error instanceof ApiError ? error.message : "Estimarea nu a putut fi publicată.");
      } finally { setPending(false); }
    }}>
      <label>Numele porții<input name="gate" maxLength={60} required /></label>
      <label>Minute de așteptare<input name="minutes" type="number" min={0} max={180} step={1} required /></label>
      <button className="eps-gate-button" disabled={pending}>Publică estimarea</button>
    </form>
    {message && <p role="status">{message}</p>}
  </details>;
}

export function GateOperator() {
  const [access, setAccess] = useState<Access>({ state: "loading" });
  const [selected, setSelected] = useState<string>();
  const [search, setSearch] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const events = await gateApi.events(controller.signal);
        if (controller.signal.aborted) return;
        if (events.length) {
          const requested = new URL(window.location.href).searchParams.get("eventId");
          setSelected(events.find(event => event.eventId === requested)?.eventId ?? (events.length === 1 ? events[0].eventId : undefined));
          setAccess({ state: "ready", events });
          return;
        }
        const account = await request<ApiResult<"me">>("/me", controller.signal);
        setAccess(account.customerId ? { state: "ready", events, customerId: account.customerId } : { state: "guest" });
      } catch (error) {
        if (controller.signal.aborted) return;
        setAccess({ state: error instanceof ApiError && error.status === 401 ? "guest" : "error" });
      }
    }
    void load();
    return () => controller.abort();
  }, [reload]);

  const events = access.state === "ready" ? access.events : [];
  const current = events.find(event => event.eventId === selected);
  const matches = events.filter(event => `${event.name} ${event.venue}`.toLocaleLowerCase("ro-RO").includes(search.trim().toLocaleLowerCase("ro-RO")));
  return (
    <main className="eps-gate">
      <h1>Scanează bilete</h1>
      <div className="eps-gate-controls"><a className="eps-gate-link" href="/operator/admission/">Admitere la vânzare</a>
        <a className="eps-gate-link" href="/organizer/">Portal organizator</a></div>
      {access.state === "loading" && <p role="status">Încărcăm accesul la evenimente…</p>}
      {access.state === "guest" && <div className="eps-gate-panel"><p>Intră în contul de operator pentru a scana biletele.</p>
        <a className="eps-gate-button" href={login}>Conectează-te</a></div>}
      {access.state === "error" && <div className="eps-gate-panel"><p role="alert">Evenimentele nu au putut fi încărcate.</p>
        <button className="eps-gate-button" type="button" onClick={() => { setAccess({ state: "loading" }); setReload(value => value + 1); }}>Reîncearcă</button></div>}
      {access.state === "ready" && events.length === 0 && <div className="eps-gate-panel">
        <h2>Acces la scanare</h2><p>Cere administratorului EPS să activeze scanarea pe contul tău.</p>
        {access.customerId && <div><span>ID-ul contului</span><code className="eps-gate-id">{access.customerId}</code></div>}
      </div>}
      {events.length > 0 && !current && <section className="eps-gate-chooser" aria-labelledby="gate-events">
        <h2 id="gate-events">Alege evenimentul</h2>
        {events.length > 5 && <label className="eps-gate-search"><span className="eps-sr-only">Caută un eveniment</span>
          <input type="search" placeholder="Caută un eveniment" value={search} onChange={event => setSearch(event.target.value)} /></label>}
        <ul>{matches.map(event => <li key={event.eventId}>
          <button type="button" onClick={() => setSelected(event.eventId)}><strong>{event.name}</strong><span>{eventInfo(event)}</span></button>
        </li>)}</ul>
        {matches.length === 0 && <p role="status">Nu există evenimente pentru această căutare.</p>}
      </section>}
      {current && <CameraScanner key={current.eventId} event={current} onChange={events.length > 1 ? () => setSelected(undefined) : undefined} />}
      {current && <GateWaitForm key={"wait-" + current.eventId} event={current} />}
    </main>
  );
}
