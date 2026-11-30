import type { SandboxObservation } from '@eps/core/commerce/application/sandbox-payments';
import { TicketingError } from '@eps/core/commerce/domain/ticketing';

export type SandboxCallbackEvent = Readonly<{
  version: '2.0'; routeKey: string; rawPath: string;
  requestContext: { http: { method: string } };
  headers?: Record<string, string | undefined>; body?: string; isBase64Encoded?: boolean;
}>;

const returnPath = /^\/return\/([A-Za-z0-9_-]{1,128})$/u;

export function netopiaCallback({ browserOrigin, verifyIpn, observe }: {
  browserOrigin: string;
  verifyIpn: (bytes: Uint8Array, token: string) => SandboxObservation | Promise<SandboxObservation>;
  observe: (observation: SandboxObservation) => Promise<void>;
}) {
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
  const response = (statusCode: number, errorCode: number) => ({
    statusCode, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ errorCode }),
  });

  return async (event: SandboxCallbackEvent) => {
    const method = event.requestContext.http.method;
    const orderId = returnPath.exec(event.rawPath)?.[1];
    if (method === 'GET' && event.routeKey === 'GET /return/{orderId}' && orderId) {
      const url = new URL('/payment-verification/', browserOrigin);
      url.searchParams.set('id', orderId);
      url.searchParams.set('pspReturn', '1');
      return { statusCode: 303, headers: { ...headers, Location: url.href }, body: '' };
    }
    if (method !== 'POST' || event.routeKey !== 'POST /ipn' || event.rawPath !== '/ipn') return response(404, 1);
    const supplied = new Headers(Object.entries(event.headers ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (supplied.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return response(415, 1);
    if (!event.body || Buffer.byteLength(event.body) > 48 * 1024) return response(event.body ? 413 : 400, 1);
    const bytes = Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
    if (!bytes.length || bytes.length > 32 * 1024) return response(413, 1);
    const authorization = supplied.get('Authorization')?.replace(/^Bearer\s+/iu, '');
    const verification = supplied.get('Verification-Token');
    const token = authorization ?? verification;
    if (!token || (authorization && verification && authorization !== verification) || token.length > 8192) return response(401, 1);

    let observation: SandboxObservation;
    try { observation = await verifyIpn(bytes, token); }
    catch { return response(401, 1); }
    try {
      await observe(observation);
      console.info('netopia.sandbox.ipn.accepted', { attemptId: observation.externalOrderId, status: observation.status });
      return response(200, 0);
    } catch (error) {
      if (error instanceof TicketingError && !error.retryable) return response(error.code === 'NOT_FOUND' ? 404 : 422, 1);
      console.error('Sandbox IPN could not be saved', { type: error instanceof Error ? error.name : 'unknown' });
      return response(503, 1);
    }
  };
}
