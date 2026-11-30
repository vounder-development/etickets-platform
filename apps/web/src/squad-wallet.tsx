"use client";

import { useState } from "react";
import type { ApiResult } from "./api";

type Group = ApiResult<"squad">;
type Action = "topUp" | "contribute";
const activityDate = new Intl.DateTimeFormat("ro-RO", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Bucharest" });

export function SquadWallet({ demo, expenses, pending, move, split, money }: {
  demo: NonNullable<Group["demo"]>; expenses: Group["expenses"]; pending: boolean;
  move: (action: Action, amountMinor: number) => Promise<boolean>; split: () => void; money: (minor: number) => string;
}) {
  const { reference, balanceMinor, poolMinor } = demo.wristband;
  const [action, setAction] = useState<Action>("topUp");
  const [amount, setAmount] = useState("");
  const [message, setMessage] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [posting, setPosting] = useState(false);
  const busy = posting || pending;
  const contribution = action === "contribute";
  const amountMinor = Math.round(Number(amount) * 100);
  const cap = contribution ? Math.min(balanceMinor, 100000) : 100000;
  const valid = Number.isSafeInteger(amountMinor) && amountMinor >= 1 && amountMinor <= cap;
  const personalAfter = balanceMinor + (contribution ? -amountMinor : amountMinor);
  const poolAfter = poolMinor + (contribution ? amountMinor : 0);
  const activity = [
    ...(demo.movements ?? []).map(item => ({ ...item, details: item.action === "contribute" ? "Brățară → fond comun" : "Credit adăugat pe brățară",
      title: item.action === "contribute" ? "Transfer în fond" : "Alimentare", mark: item.action === "contribute" ? "→" : "+",
    })),
    ...expenses.map(item => ({ ...item, details: item.funding === "pool" ? "Fond comun" : "Brățară",
      title: item.description, mark: "−",
    })),
  ].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

  return <div className="eps-wallet">
    <section className="eps-wallet-balances" aria-labelledby="eps-wallet-title">
      <header><div><span className="eps-squad-overline">Bani demo</span><h2 id="eps-wallet-title">Brățară și fond comun</h2></div><code>{reference}</code></header>
      <dl className="eps-wallet-vaults">
        <div className="eps-wallet-vault" data-account="personal">
          <dt>Brățara mea</dt><dd>{money(balanceMinor)}</dd>
          {valid && <dd className="eps-wallet-preview" aria-live="polite">După operațiune · <strong>{money(personalAfter)}</strong></dd>}
        </div>
        <div className="eps-wallet-vault" data-account="pool">
          <dt>Fondul Squad</dt><dd>{money(poolMinor)}</dd>
          {valid && contribution && <dd className="eps-wallet-preview" aria-live="polite">După transfer · <strong>{money(poolAfter)}</strong></dd>}
        </div>
      </dl>
    </section>
    <div className="eps-wallet-work">
      <section className="eps-squad-panel" aria-labelledby="eps-wallet-operation">
        <h2 id="eps-wallet-operation">Mută bani</h2>
        <form onSubmit={async event => {
          event.preventDefault();
          if (!valid || busy) return;
          setPosting(true);
          try {
            if (await move(action, amountMinor)) {
              setAmount("");
              setMessage(contribution ? `${money(amountMinor)} au intrat în fondul Squad.` : `Brățara a fost alimentată cu ${money(amountMinor)}.`);
            } else setMessage("Operațiunea nu a putut fi confirmată. Poți reîncerca.");
          } finally { setPosting(false); }
        }}>
          <div className="eps-squad-mode" aria-label="Operațiune">
            <button type="button" className="eps-squad-pill" aria-pressed={!contribution} disabled={busy}
              onClick={() => { setAction("topUp"); setAmount(""); setMessage(""); }}>Alimentează</button>
            <button type="button" className="eps-squad-pill" aria-pressed={contribution} disabled={busy}
              onClick={() => { setAction("contribute"); setAmount(""); setMessage(""); }}>Mută în fond</button>
          </div>
          <div className="eps-wallet-flow" aria-label="De unde pleacă și unde ajunge suma">
            <span>{contribution ? "Brățara mea" : "Credit demo"}</span>
            <span aria-hidden="true">→</span>
            <strong>{contribution ? "Fondul Squad" : "Brățara mea"}</strong>
          </div>
          <div className="eps-squad-actions" aria-label="Sume rapide">{[25, 50, 100].filter(value => value * 100 <= cap).map(value =>
            <button key={value} type="button" className="eps-squad-pill" disabled={busy} aria-pressed={Number(amount) === value}
              onClick={() => { setAmount(String(value)); setMessage(""); }}>{value} lei</button>)}</div>
          <label>Sumă în lei<input name="amount" type="number" step="0.01" min="0.01" max={cap / 100} required inputMode="decimal"
            disabled={busy} value={amount} onChange={event => { setAmount(event.target.value); setMessage(""); }} /></label>
          {contribution && cap === 0 && <p className="eps-squad-muted">Alimentează brățara ca să poți transfera în fond.</p>}
          <button className="eps-squad-button" disabled={busy || !valid}>
            {busy ? "Se salvează…" : contribution ? "Transferă în fond" : "Alimentează brățara"}
          </button>
          {message && <p role="status">{message}</p>}
        </form>
      </section>
      <section className="eps-squad-panel eps-wallet-activity" aria-labelledby="eps-wallet-activity">
        <header><h2 id="eps-wallet-activity">Activitate</h2>
          <button type="button" className="eps-squad-link" onClick={split}>Împarte o cheltuială</button></header>
        {activity.length === 0 ? <p className="eps-squad-muted">Alimentările, transferurile și cheltuielile salvate apar aici.</p>
          : <ul>{(showAll ? activity : activity.slice(0, 6)).map(item => <li key={item.id}>
            <span className="eps-wallet-mark" aria-hidden="true">{item.mark}</span>
            <div><strong>{item.title}</strong><small>{item.details}{item.at !== undefined && ` · ${activityDate.format(item.at)}`}</small></div>
            <strong>{item.mark === "→" ? "" : item.mark}{money(item.amountMinor)}</strong>
          </li>)}</ul>}
        {activity.length > 6 && <button type="button" className="eps-squad-text-button" onClick={() => setShowAll(!showAll)}>
          {showAll ? "Arată primele 6" : "Vezi toate operațiunile"}
        </button>}
      </section>
    </div>
  </div>;
}
