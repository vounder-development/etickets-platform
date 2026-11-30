"use client";

import { useState, type FormEvent } from "react";
import { mutate, type ApiBody, type ApiResult } from "./api";
import { Sheet } from "./sheet";

type Profile = ApiResult<"saveProfile">;

export function BuyerProfile({ profile, onSave }: { profile?: Profile; onSave: (profile: Profile) => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const field = (key: string) => values.get(key)?.toString().trim() || null;
    const input: ApiBody<"saveProfile"> = { firstName: field("firstName"), lastName: field("lastName"), phone: field("phone") };
    setPending(true);
    setError("");
    try {
      onSave(await mutate<Profile>("/me/profile", input, { account: true }));
      form.closest("dialog")?.close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Datele nu au putut fi salvate.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Sheet title="Datele de cumpărător" trigger="Editează datele" triggerClassName="eps-account-edit-profile">
      <form className="eps-account-profile-form" onSubmit={save}>
        <label>Prenume<input name="firstName" autoComplete="given-name" maxLength={100} defaultValue={profile?.firstName} /></label>
        <label>Nume<input name="lastName" autoComplete="family-name" maxLength={100} defaultValue={profile?.lastName} /></label>
        <label>Telefon<input name="phone" type="tel" autoComplete="tel" maxLength={32} defaultValue={profile?.phone} /></label>
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={pending}>{pending ? "Se salvează…" : "Salvează datele"}</button>
      </form>
    </Sheet>
  );
}
