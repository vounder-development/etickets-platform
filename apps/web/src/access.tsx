"use client";

import { useEffect, useRef, useState } from "react";
import { clearFragment, mutate, resourceLink, type ApiBody, type ApiResult } from "./api";

export function AccessPage({ resource }: { resource: "order" | "ticket" }) {
  const token = useRef<string | null>(null);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("Deschide linkul din e-mailul EPS.");

  useEffect(() => {
    token.current ??= clearFragment();
    setReady(Boolean(token.current));
  }, []);

  async function confirm() {
    if (!token.current || pending) return;
    setPending(true);
    try {
      if (resource === "order") {
        const payload = { mode: "VIEW", token: token.current } satisfies ApiBody<"claimOrder">;
        const result = await mutate<ApiResult<"claimOrder">>("/session/order-claims", payload);
        window.location.assign(resourceLink("/order/", { id: result.orderId }));
      } else {
        const payload = { token: token.current } satisfies ApiBody<"claimTicket">;
        const result = await mutate<ApiResult<"claimTicket">>("/session/ticket-access-claims", payload);
        window.location.assign(resourceLink("/ticket/", { id: result.ticketId }));
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Linkul nu a putut fi deschis.");
      setReady(false);
    } finally {
      setPending(false);
    }
  }

  const order = resource === "order";
  return (
    <main className="eps-message">
      <h1>{order ? "Accesează comanda" : "Accesează biletul"}</h1>
      {ready ? (
        <button type="button" onClick={confirm} disabled={pending}>
          {order ? "Deschide comanda" : "Deschide biletul"}
        </button>
      ) : (
        <>
          <p role="status">{message}</p>
          <a href="/find-order/">Cere un link nou</a>
        </>
      )}
    </main>
  );
}
