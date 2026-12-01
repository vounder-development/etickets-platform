"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, idempotencyKey, resourceLink, type ApiResult } from "./api";
import { queueControlApi } from "./api-client";

type Queue = ApiResult<"queueControlEvents">[number];
type QueueChange = ApiResult<"updateQueueControl">;
type Load = { state: "loading" | "guest" | "error" } | { state: "ready"; queues: Queue[]; stale?: boolean };
const login = resourceLink("/v1/auth/login", { returnTo: "/operator/admission/" });
const date = new Intl.DateTimeFormat("ro-RO", { dateStyle: "short", timeStyle: "short" });
const time = new Intl.DateTimeFormat("ro-RO", { timeStyle: "medium" });

function QueueForm({ queue, onSaved, onRefresh }: { queue: Queue; onSaved: (change: QueueChange) => void; onRefresh: () => void }) {
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  const attempt = useRef<{ payload: string; key: string }>(null);
  const action = queue.paused ? "Reia admiterea" : "Pune admiterea pe pauză";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !reason.trim()) return;
    const data = { saleId: queue.saleId, version: queue.version, paused: !queue.paused, reason: reason.trim() };
    const payload = JSON.stringify(data);
    if (attempt.current?.payload !== payload) attempt.current = { payload, key: idempotencyKey() };
    setPending(true);
    setMessage(undefined);
    try {
      const saved = await queueControlApi.update(queue.eventId, data, attempt.current.key);
      onSaved(saved);
      attempt.current = null;
      setReason("");
      setMessage({ text: saved.paused ? "Admiterea a fost pusă pe pauză." : "Admiterea a fost reluată.", error: false });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onRefresh();
      else {
        if (error instanceof ApiError && error.code === "QUEUE_CONTROL_CHANGED") onRefresh();
        setMessage({ text: error instanceof ApiError ? error.message : "Starea nu a putut fi confirmată. Încearcă din nou.", error: true });
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="eps-gate-panel eps-admission-queue" aria-label={queue.name}>
      <div>
        <h2>{queue.name}</h2>
        <p><strong>{queue.paused ? "Admitere în pauză" : "Admitere activă"}</strong></p>
        {queue.updatedAt && <p>Ultima schimbare la <time dateTime={queue.updatedAt}>{date.format(new Date(queue.updatedAt))}</time></p>}
        {queue.reason && <p className="eps-admission-reason">{queue.reason}</p>}
      </div>
      {queue.activity && <dl className="eps-admission-activity">
        <div><dt>Permise în ultimele {queue.activity.windowSeconds / 60} minute</dt>
          <dd>{queue.activity.permitsIssued.toLocaleString("ro-RO")}</dd></div>
        {queue.activity.lastPermitAt && <div><dt>Ultimul permis emis</dt>
          <dd><time dateTime={queue.activity.lastPermitAt}>{time.format(new Date(queue.activity.lastPermitAt))}</time></dd></div>}
      </dl>}
      <form className="eps-admission-form" onSubmit={submit}>
        <label>Motivul schimbării
          <input value={reason} onChange={(event) => setReason(event.target.value)} required maxLength={240} disabled={pending} />
        </label>
        <button className="eps-gate-button" type="submit" disabled={pending || !reason.trim()}>{pending ? "Se salvează…" : action}</button>
        {message && <p role={message.error ? "alert" : "status"}>{message.text}</p>}
      </form>
    </section>
  );
}

export function AdmissionOperator() {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [revision, setRevision] = useState(0);
  const hasQueues = load.state === "ready" && load.queues.length > 0;

  function refresh() { setRevision(value => value + 1); }

  useEffect(() => {
    const controller = new AbortController();
    queueControlApi.events(controller.signal).then(queues => {
      if (controller.signal.aborted) return;
      setLoad(current => ({ state: "ready", queues: queues.map(queue => {
        const shown = current.state === "ready" ? current.queues.find(value => value.eventId === queue.eventId && value.saleId === queue.saleId) : undefined;
        return shown && shown.version > queue.version ? { ...shown, activity: queue.activity } : queue;
      }) }));
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) setLoad({ state: "guest" });
      else setLoad(current => current.state === "ready" ? { ...current, stale: true } : { state: "error" });
    });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    if (!hasQueues) return;
    function refreshVisible() { if (!document.hidden) setRevision(value => value + 1); }
    const timer = window.setInterval(refreshVisible, 30_000);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [hasQueues]);

  function onSaved(saved: QueueChange) {
    setLoad(current => current.state === "ready" ? { ...current, queues: current.queues.map(queue =>
      queue.eventId === saved.eventId && queue.saleId === saved.saleId && queue.version < saved.version ? { ...queue, ...saved } : queue) } : current);
  }

  return (
    <main className="eps-gate">
      <h1>Admitere la vânzare</h1>
      <p>Pauza păstrează locurile din coadă. Vizitatorii care au deja acces pot continua cumpărarea.</p>
      <div className="eps-gate-controls">
        <a className="eps-gate-link" href="/operator/">Scanare bilete</a>
        {load.state === "ready" && <button className="eps-gate-link" type="button" onClick={refresh}>Reîncarcă starea</button>}
      </div>
      {load.state === "loading" && <p role="status">Se încarcă evenimentele…</p>}
      {load.state === "guest" && <div><a className="eps-gate-button" href={login}>Conectează-te ca operator</a></div>}
      {load.state === "error" && <section className="eps-gate-panel"><p role="alert">Evenimentele nu au putut fi încărcate.</p>
        <button className="eps-gate-link" type="button" onClick={refresh}>Încearcă din nou</button></section>}
      {load.state === "ready" && load.stale && <p role="status">Actualizarea a eșuat. Sunt afișate datele de la ultima verificare reușită.</p>}
      {load.state === "ready" && (load.queues.length ? load.queues.map(queue => <QueueForm key={`${queue.eventId}/${queue.saleId}`}
        queue={queue} onSaved={onSaved} onRefresh={refresh} />) : <p>Contul tău nu are evenimente cu o coadă de vânzare disponibilă.</p>)}
    </main>
  );
}
