"use client";

import { useRef, useState, type MouseEvent } from "react";
import type { ApiResult } from "./api";

type Group = ApiResult<"squad">;
type Action = "topUp" | "contribute";
const activityDate = new Intl.DateTimeFormat("ro-RO", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Bucharest" });
const balanceNumber = new Intl.NumberFormat("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function parseLei(value: string) {
  const match = /^(\d+)(?:[.,](\d{0,2}))?$/u.exec(value.trim());
  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : NaN;
}

export function SquadWallet({ demo, expenses, pending, move, split, money }: {
  demo: NonNullable<Group["demo"]>; expenses: Group["expenses"]; pending: boolean;
  move: (action: Action, amountMinor: number) => Promise<boolean>; split: () => void; money: (minor: number) => string;
}) {
  const { reference, balanceMinor, poolMinor } = demo.wristband;
  const [action, setAction] = useState<Action>();
  const [amount, setAmount] = useState("");
  const [receipt, setReceipt] = useState("");
  const [failed, setFailed] = useState(false);
  const [posting, setPosting] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const sheet = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const busy = posting || pending;
  const contribution = action === "contribute";
  const amountMinor = parseLei(amount);
  const limit = contribution ? Math.min(balanceMinor, 100000) : 100000;
  const valid = Number.isSafeInteger(amountMinor) && amountMinor >= 1 && amountMinor <= limit;
  const personalAfter = balanceMinor + (contribution ? -amountMinor : amountMinor);

  const activity = [
    ...(demo.movements ?? []).map(item => ({ ...item, title: item.action === "contribute" ? "Transfer în fond" : "Alimentare",
      details: item.action === "contribute" ? "Brățară → fond comun" : "Credit adăugat pe brățară", mark: item.action === "contribute" ? "→" : "+",
    })),
    ...expenses.map(item => ({ ...item, details: item.funding === "pool" ? "Fond comun" : "Brățară", title: item.description, mark: "−" })),
  ].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

  function compose(next: Action, event: MouseEvent<HTMLButtonElement>) {
    trigger.current = event.currentTarget;
    setAction(next);
    setAmount("");
    setFailed(false);
    setReceipt("");
    window.requestAnimationFrame(() => { if (!sheet.current?.open) sheet.current?.showModal(); });
  }

  return <div className="eps-wallet">
    <div className="eps-wallet-dashboard">
      <div className="eps-wallet-primary">
        <section className="eps-wallet-pass" aria-labelledby="eps-wallet-title">
          <div className="eps-wallet-fabric" aria-hidden="true"><i /><i /><i /></div>
          <div className="eps-wallet-pass-content">
            <header><h2 id="eps-wallet-title">Brățara mea</h2><span>Bani demo</span></header>
            <p className="eps-wallet-balance" aria-label={money(balanceMinor)}>{balanceNumber.format(balanceMinor / 100)}<small>lei</small></p>
            <div className="eps-wallet-pass-foot"><span>Sold disponibil</span><code>{reference}</code></div>
          </div>
        </section>
        <div className="eps-wallet-actions" aria-label="Acțiuni portofel">
          <button type="button" aria-haspopup="dialog" disabled={busy} onClick={event => compose("topUp", event)}>
            <span aria-hidden="true">+</span>Alimentează
          </button>
          <button type="button" aria-haspopup="dialog" disabled={busy} onClick={event => compose("contribute", event)}>
            <span aria-hidden="true">↗</span>Transferă
          </button>
          <button type="button" onClick={split}><span aria-hidden="true">÷</span>Decont</button>
        </div>
        <p className="eps-wallet-receipt" role="status">{receipt}</p>
      </div>
      <section className="eps-wallet-fund" aria-labelledby="eps-wallet-fund-title">
        <div>
          <h2 id="eps-wallet-fund-title">Fondul Squad</h2>
          <p aria-label={money(poolMinor)}>{balanceNumber.format(poolMinor / 100)}<small>lei</small></p>
        </div>
        <button type="button" className="eps-squad-link" aria-haspopup="dialog" disabled={busy}
          onClick={event => compose("contribute", event)}>Adaugă în fond <span aria-hidden="true">↗</span></button>
      </section>
    </div>

    <section className="eps-wallet-activity" aria-labelledby="eps-wallet-activity">
      <h2 id="eps-wallet-activity">Activitate</h2>
      {activity.length === 0 ? <p className="eps-squad-muted">Alimentările, transferurile și cheltuielile salvate apar aici.</p>
        : <ol>{(showAll ? activity : activity.slice(0, 6)).map(item => <li key={item.id}>
          <span className="eps-wallet-mark" data-kind={item.mark} aria-hidden="true">{item.mark}</span>
          <div><strong>{item.title}</strong><small>{item.details}{item.at !== undefined && ` · ${activityDate.format(item.at)}`}</small></div>
          <strong>{item.mark === "→" ? "" : item.mark}{money(item.amountMinor)}</strong>
        </li>)}</ol>}
      {activity.length > 6 && <button type="button" className="eps-squad-link" onClick={() => setShowAll(!showAll)}>
        {showAll ? "Arată primele 6" : "Vezi toate operațiunile"}
      </button>}
    </section>

    <dialog ref={sheet} className="eps-sheet eps-wallet-sheet" aria-labelledby="eps-wallet-sheet-title"
      onClose={() => trigger.current?.focus({ preventScroll: true })}
      onCancel={event => { if (busy) event.preventDefault(); }}
      onClick={event => { if (!busy && event.target === event.currentTarget) sheet.current?.close(); }}>
      <div className="eps-sheet-surface">
        <header className="eps-sheet-header">
          <h2 id="eps-wallet-sheet-title">{contribution ? "Transferă în fond" : "Alimentează brățara"}</h2>
          <button type="button" className="eps-sheet-close" aria-label="Închide" disabled={busy} onClick={() => sheet.current?.close()}>×</button>
        </header>
        <form onSubmit={async event => {
          event.preventDefault();
          if (!action || !valid || busy) return;
          setPosting(true);
          try {
            if (await move(action, amountMinor)) {
              setReceipt(contribution ? `${money(amountMinor)} au intrat în fondul Squad.` : `Brățara a fost alimentată cu ${money(amountMinor)}.`);
              sheet.current?.close();
              setAmount("");
            } else setFailed(true);
          } finally { setPosting(false); }
        }}>
          <div className="eps-wallet-route">
            <span>{contribution ? "Brățara mea" : "Credit demo"}</span><span aria-hidden="true">→</span>
            <strong>{contribution ? "Fondul Squad" : "Brățara mea"}</strong>
          </div>
          <label className="eps-wallet-amount">Sumă în lei
            <span><input name="amount" type="text" inputMode="decimal" autoComplete="off" maxLength={9}
              placeholder="0,00" required disabled={busy} value={amount} aria-describedby="eps-wallet-amount-hint"
              aria-invalid={Boolean(amount && !valid)} onChange={event => { setAmount(event.target.value); setFailed(false); }} /><span>lei</span></span>
          </label>
          <p className="eps-wallet-amount-hint" id="eps-wallet-amount-hint">
            {contribution ? `Disponibil de pe brățară · ${money(limit)}` : `Maxim per alimentare · ${money(limit)}`}
          </p>
          <div className="eps-squad-actions" aria-label="Sume rapide">{[25, 50, 100].filter(value => value * 100 <= limit).map(value =>
            <button key={value} type="button" className="eps-squad-pill" disabled={busy} aria-pressed={amountMinor === value * 100}
              onClick={() => { setAmount(String(value)); setFailed(false); }}>{value} lei</button>)}</div>
          {valid && <dl className="eps-wallet-after" aria-label="Solduri după operațiune">
            <div><dt>Brățară după {contribution ? "transfer" : "alimentare"}</dt><dd>{money(personalAfter)}</dd></div>
            {contribution && <div><dt>Fond după transfer</dt><dd>{money(poolMinor + amountMinor)}</dd></div>}
          </dl>}
          {failed && <p role="alert">Operațiunea nu a putut fi confirmată. Poți reîncerca.</p>}
          <button className="eps-squad-button" disabled={busy || !valid}>
            {busy ? "Se salvează…" : contribution ? "Confirmă transferul" : "Confirmă alimentarea"}
          </button>
        </form>
      </div>
    </dialog>
  </div>;
}
