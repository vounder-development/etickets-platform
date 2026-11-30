"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, clearFragment, mutate, request, resourceLink, type ApiBody, type ApiResult } from "./api";

export function AccessPage({ resource }: { resource: "order" | "ticket" }) {
  const proof = useRef<ApiBody<"claimTicket"> | null>(null);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [message, setMessage] = useState("Deschide linkul din e-mailul EPS.");
  const order = resource === "order";

  useEffect(() => {
    if (!proof.current) {
      const token = clearFragment();
      const intent = new URLSearchParams(window.location.search).get("intent");
      proof.current = token ? { token } : intent ? { intent } : null;
    }
    setReady(Boolean(proof.current));
    if (proof.current) void request<ApiResult<"me">>("/me").then(value => setSignedIn(Boolean(value.customerId))).catch(() => {});
  }, []);

  async function confirm(mode: "VIEW" | "ATTACH") {
    if (!proof.current || pending) return;
    setPending(true);
    try {
      if (order) {
        const payload = { mode, ...proof.current } satisfies ApiBody<"claimOrder">;
        const result = await mutate<ApiResult<"claimOrder">>("/session/order-claims", payload);
        window.location.assign(resourceLink("/order/", { id: result.orderId }));
      } else {
        const result = await mutate<ApiResult<"claimTicket">>("/session/ticket-access-claims", proof.current);
        window.location.assign(resourceLink("/ticket/", { id: result.ticketId }));
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Linkul nu a putut fi deschis.");
      if (error instanceof ApiError && error.status === 404 && mode === "VIEW") setReady(false);
    } finally {
      setPending(false);
    }
  }

  async function signIn() {
    if (!proof.current || !("token" in proof.current) || pending) return;
    setPending(true);
    try {
      const { intent } = await mutate<ApiResult<"prepareAccess">>("/session/access-intents", {
        token: proof.current.token, purpose: order ? "ORDER_ACCESS" : "TICKET_ACCESS",
      });
      const returnTo = resourceLink(order ? "/order-access/" : "/ticket-access/", { intent });
      window.location.assign(resourceLink("/v1/auth/login", { returnTo }));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Conectarea nu a putut fi pornită.");
      setPending(false);
    }
  }

  return (
    <main className="eps-message">
      <h1>{order ? "Accesează comanda" : "Accesează biletul"}</h1>
      {ready ? (
        <>
          <button type="button" onClick={() => confirm("VIEW")} disabled={pending}>
            {order ? "Deschide comanda" : "Deschide biletul"}
          </button>
          {order && signedIn && <button type="button" onClick={() => confirm("ATTACH")} disabled={pending}>Adaugă comanda în cont</button>}
          {!signedIn && proof.current && "token" in proof.current && <button type="button" onClick={signIn} disabled={pending}>Am cont · mă conectez întâi</button>}
          {message !== "Deschide linkul din e-mailul EPS." && <p role="alert">{message}</p>}
        </>
      ) : (
        <>
          <p role="status">{message}</p>
          <a href={order ? "/find-order/" : "/find-order/?kind=ticket"}>Cere un link nou</a>
        </>
      )}
    </main>
  );
}
