import { mutate, request, type ApiBody, type ApiResult } from "./api";

type MutationOptions = Parameters<typeof mutate>[2];
const itemPath = (collection: "orders" | "reservations" | "tickets", id: string) =>
  `/${collection}/${encodeURIComponent(id)}`;

export const publicApi = {
  events(query: URLSearchParams, signal: AbortSignal) {
    return request<ApiResult<"events">>(`/events${query.size ? "?" + query : ""}`, signal);
  },
  event(slug: string, signal: AbortSignal) {
    return request<ApiResult<"event">>(`/events/${encodeURIComponent(slug)}`, signal);
  },
  recommendations(payload: ApiBody<"recommend">, signal: AbortSignal) {
    return request<ApiResult<"recommend">>("/discovery/recommendations", signal, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  },
};

export const gateApi = {
  events(signal: AbortSignal) {
    return request<ApiResult<"gateEvents">>("/admin/gate/events", signal);
  },
  scan(eventId: string, payload: ApiBody<"scan">, signal: AbortSignal) {
    return mutate<ApiResult<"scan">>(`/admin/events/${encodeURIComponent(eventId)}/scans`, payload,
      { signal, key: payload.scanId });
  },
  reportWait(eventId: string, payload: ApiBody<"reportGateWait">) {
    return mutate<ApiResult<"reportGateWait">>(`/admin/events/${encodeURIComponent(eventId)}/gate-wait`, payload, { method: "PATCH" });
  },
};

export const queueControlApi = {
  events(signal: AbortSignal) {
    return request<ApiResult<"queueControlEvents">>("/admin/admission/events", signal);
  },
  update(eventId: string, payload: ApiBody<"updateQueueControl">, key: string) {
    return mutate<ApiResult<"updateQueueControl">>(`/admin/events/${encodeURIComponent(eventId)}/admission`, payload, { method: "PATCH", key });
  },
};

export const commerceApi = {
  reserve(payload: ApiBody<"reserve">, options: MutationOptions) {
    return mutate<ApiResult<"reserve">>("/reservations", payload, options);
  },
  reservation(id: string, signal: AbortSignal) {
    return request<ApiResult<"reservation">>(itemPath("reservations", id), signal);
  },
  replace(id: string, payload: ApiBody<"replace">, options: MutationOptions) {
    return mutate<ApiResult<"replace">>(itemPath("reservations", id), payload, { ...options, method: "PATCH" });
  },
  startOrder(payload: ApiBody<"startOrder">, options: MutationOptions) {
    return mutate<ApiResult<"startOrder">>("/orders", payload, options);
  },
  order(id: string, signal: AbortSignal) {
    return request<ApiResult<"order">>(itemPath("orders", id), signal);
  },
  retry(id: string, payload: ApiBody<"retryPayment">, options: MutationOptions) {
    return mutate<ApiResult<"retryPayment">>(`${itemPath("orders", id)}/payment-attempts`, payload, options);
  },
  orderTickets(id: string, signal: AbortSignal) {
    return request<ApiResult<"orderTickets">>(`${itemPath("orders", id)}/tickets`, signal);
  },
  ticket(id: string, signal: AbortSignal, statusOnly = false) {
    return request<ApiResult<"ticket">>(itemPath("tickets", id) + (statusOnly ? "?view=status" : ""), signal);
  },
};
