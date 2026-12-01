import type { operations } from "@eps/contracts/client";

type JsonContent<T> = T extends { content: { "application/json": infer Content } } ? Content : never;

export type ApiBody<K extends keyof operations> = operations[K] extends { requestBody: infer Body } ? JsonContent<Body> : undefined;

export type ApiResult<K extends keyof operations> = JsonContent<
  operations[K]["responses"][Extract<200 | 201 | 202, keyof operations[K]["responses"]>]
>;

type ResponseError = {
  code?: string;
  message?: string;
  retryable?: boolean;
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(status: number, code: string, message: string, retryable: boolean, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export function readRetryAfter(value: string | null, now = Date.now()): number | undefined {
  const header = value?.trim();
  if (!header) return;
  if (/^\d+$/u.test(header)) {
    const milliseconds = Number(header) * 1000;
    return Number.isSafeInteger(milliseconds + now) ? milliseconds : undefined;
  }
  if (!/^[A-Za-z]/u.test(header)) return;
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - now);
}

export async function request<T>(
  path: string,
  signal?: AbortSignal,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (typeof init?.body === "string" && headers.get("Content-Type")?.includes("application/json") && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(init.body));
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    headers.set("X-Amz-Content-Sha256", hash);
  }
  const response = await fetch(`/v1${path}`, {
    ...init,
    headers,
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    const data: ResponseError = await response.json().catch(() => undefined) ?? {};
    throw new ApiError(
      response.status,
      data.code ?? "UNAVAILABLE",
      data.message ?? "Serviciul este momentan indisponibil.",
      data.retryable ?? response.status >= 500,
      readRetryAfter(response.headers.get("Retry-After")),
    );
  }
  if (response.status === 204) return undefined as T;
  if (!response.headers.get("Content-Type")?.includes("application/json")) {
    throw new ApiError(503, "UNAVAILABLE", "Serviciul este momentan indisponibil.", true);
  }
  return response.json() as Promise<T>;
}

type Session = ApiResult<"session">;
let activeSession: Promise<Session> | undefined;
let activeCheckoutSession: Promise<Session> | undefined;

export function session(): Promise<Session> {
  activeSession ??= request<Session>("/session").catch((error: unknown) => {
    activeSession = undefined;
    throw error;
  });
  return activeSession;
}

function checkoutSession(): Promise<Session> {
  activeCheckoutSession ??= request<Session>("/checkout/session").catch((error: unknown) => {
    activeCheckoutSession = undefined;
    throw error;
  });
  return activeCheckoutSession;
}

export function resetCheckoutSession() {
  activeCheckoutSession = undefined;
}

export async function mutate<T>(
  path: string,
  body: unknown,
  options: {
    signal?: AbortSignal;
    method?: "POST" | "PATCH" | "DELETE";
    key?: string;
    account?: boolean;
  } = {},
): Promise<T> {
  if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
  const { csrfToken } = await (options.account ? session() : checkoutSession());
  return request<T>(path, options.signal, {
    method: options.method ?? "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
      "Idempotency-Key": options.key ?? idempotencyKey(),
    },
    body: JSON.stringify(body),
  });
}

// randomUUID is absent in some loopback and embedded browser contexts.
export function idempotencyKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
    value.toString(16).padStart(2, "0")).join("");
}

export function resourceLink(path: string, data: Record<string, string | number | undefined> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return query.size ? `${path}?${query}` : path;
}

export function clearFragment(): string | null {
  const hash = window.location.hash.slice(1);
  if (!hash) return null;
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  try {
    return new URLSearchParams(hash).get("token") ?? decodeURIComponent(hash);
  } catch {
    return null;
  }
}
