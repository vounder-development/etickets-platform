import { randomUUID } from 'node:crypto';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { createDynamoAccountStore, type AccountStore } from '@eps/dynamo/accounts';
import { routes } from '@eps/contracts/http';
import { TicketingError } from '@eps/core/commerce/domain/ticketing';
import { buyerProfile, cognitoBuyerProfile } from './buyer-profile.ts';
import { apiHeaders } from './public-catalog.ts';
import { cookie, cookieProof, hash, opaque, randomProof, sameProof } from './session-proof.ts';

type AccountConfig = Readonly<{ origin: string; issuer: string; clientId: string; domain: string }>;
type FunctionEvent = Readonly<{
  rawPath: string;
  rawQueryString?: string;
  requestContext: { http: { method: string } };
  cookies?: string[];
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}>;

const loginCookie = '__Host-eps_login';
const sessionCookie = '__Host-eps_session';
const loginSeconds = 600;
const sessionSeconds = 28_800;
const callbackPath = '/v1/auth/callback';
const failedSignIn = '/cont/?auth=failed';
const continuations = new Set(['/', '/cont/', '/checkout/', '/order/', '/ticket/', '/order-access/', '/ticket-access/', '/ticket-invitation/', '/operator/', '/operator/admission/', '/organizer/', '/squad/']);

const csrf = (credential: string) => hash(`eps/account/csrf/v1:${credential}`);

function continuation(value: string | undefined, origin: string) {
  if (!value?.startsWith('/') || value.startsWith('//')) return '/cont/';
  const url = new URL(value, origin);
  return url.origin === origin && continuations.has(url.pathname) ? url.pathname + url.search : '/cont/';
}

function httpsOrigin(value: string) {
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value;
}

function cognitoPool(issuer: string) {
  const match = /^https:\/\/cognito-idp\.([a-z0-9-]+)\.amazonaws\.com\/([a-z0-9-]+_[A-Za-z0-9]+)$/u.exec(issuer);
  if (!match?.[2].startsWith(`${match[1]}_`)) throw new Error('A canonical Cognito user pool issuer is required');
  return match[2];
}

export function accountHandler(config: AccountConfig, store: AccountStore, {
  clock = Date.now, request = fetch, verifyIdToken, orderRecovery = false,
}: {
  clock?: () => number;
  request?: typeof fetch;
  verifyIdToken?: (token: string) => Promise<Record<string, unknown>>;
  orderRecovery?: boolean;
} = {}) {
  const pool = cognitoPool(config.issuer);
  if (!httpsOrigin(config.origin) || !httpsOrigin(config.domain) || !/^[A-Za-z0-9]{1,128}$/u.test(config.clientId)) {
    throw new Error('The account API requires canonical HTTPS origins and a Cognito app client ID');
  }
  const verifier = CognitoJwtVerifier.create({ userPoolId: pool, clientId: config.clientId, tokenUse: 'id' });
  const verify = verifyIdToken ?? ((token: string) => verifier.verify(token));
  const callback = config.origin + callbackPath;
  const logout = new URL('/logout', config.domain);
  logout.search = new URLSearchParams({ client_id: config.clientId, logout_uri: config.origin + '/' }).toString();

  async function authenticatedIdentity(code: string, codeVerifier: string, nonce: string) {
    try {
      const response = await request(new URL('/oauth2/token', config.domain), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', client_id: config.clientId, redirect_uri: callback, code, code_verifier: codeVerifier,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) return undefined;
      const { id_token: token } = await response.json() as { id_token?: unknown };
      if (typeof token !== 'string' || token.length > 16_384) return undefined;
      const claims = await verify(token);
      const { iss, sub, aud, exp, token_use, email_verified } = claims;
      const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
      if (iss !== config.issuer || aud !== config.clientId || token_use !== 'id' || typeof exp !== 'number' || exp * 1000 <= clock()
        || !sameProof(claims.nonce, nonce) || typeof sub !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sub)
        || email_verified !== true || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) return undefined;
      return { customerIdentity: hash(JSON.stringify([iss, sub])), email, profile: cognitoBuyerProfile(claims) };
    } catch {
      return undefined;
    }
  }

  return async (event: FunctionEvent) => {
    const correlationId = randomUUID();
    const responseHeaders = apiHeaders(correlationId);
    const json = (body: unknown, statusCode = 200, cookies?: string[]) => ({
      statusCode, headers: { ...Object.fromEntries(responseHeaders), 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body), ...(cookies?.length ? { cookies } : {}),
    });
    const redirect = (location: string, cookies?: string[]) => ({
      statusCode: 303, headers: { ...Object.fromEntries(responseHeaders), location }, body: '', ...(cookies?.length ? { cookies } : {}),
    });
    const error = (status: number, code: string, message: string, retryable = false) => json({ code, message, retryable, correlationId }, status);
    const path = event.rawPath;
    const method = event.requestContext.http.method;
    const query = new URLSearchParams(event.rawQueryString);
    const headers = new Headers(Object.entries(event.headers ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const suppliedCookies = event.cookies?.join('; ') ?? headers.get('Cookie') ?? '';
    const credential = cookieProof(suppliedCookies, sessionCookie);
    const credentialHash = credential ? hash(credential) : undefined;
    const findSession = () => credentialHash ? store.readSession(credentialHash, clock()) : Promise.resolve(undefined);

    try {
      if (method === 'GET' && path === '/v1/auth/login') {
        const input = routes.login.query.safeParse(Object.fromEntries(query));
        if (!input.success || query.getAll('returnTo').length > 1 || query.getAll('mode').length > 1) {
          return error(400, 'INVALID_INPUT', 'Parametrii cererii sunt invalizi.');
        }
        const previous = await findSession();
        const state = randomProof();
        const binding = randomProof();
        const nonce = randomProof();
        const codeVerifier = randomProof();
        await store.saveSignIn(hash(state), {
          bindingHash: hash(binding), nonce, verifier: codeVerifier, expiresAt: clock() + loginSeconds * 1000,
          returnTo: continuation(input.data.returnTo, config.origin), ...(previous ? { previousSessionHash: credentialHash } : {}),
        });
        const url = new URL(input.data.mode === 'signup' ? '/signup' : '/oauth2/authorize', config.domain);
        url.search = new URLSearchParams({
          response_type: 'code', client_id: config.clientId, redirect_uri: callback, scope: 'openid email profile phone', state, nonce,
          code_challenge_method: 'S256', code_challenge: hash(codeVerifier),
        }).toString();
        return redirect(url.href, [cookie(loginCookie, binding, loginSeconds)]);
      }

      if (method === 'GET' && path === callbackPath) {
        const state = query.get('state');
        const binding = cookieProof(suppliedCookies, loginCookie);
        if (!state || !opaque.test(state) || query.getAll('state').length !== 1 || !binding) return redirect(failedSignIn);
        const signIn = await store.takeSignIn(hash(state), hash(binding), clock());
        if (!signIn) return redirect(failedSignIn);
        const clearLogin = cookie(loginCookie, '', 0);
        const failed = () => redirect(failedSignIn, [clearLogin]);
        const code = query.get('code');
        if (query.has('error') || !code || code.length > 2048 || query.getAll('code').length !== 1) return failed();
        const previous = await findSession();
        if (signIn.previousSessionHash !== (previous ? credentialHash : undefined)) return failed();
        const identity = await authenticatedIdentity(code, signIn.verifier, signIn.nonce);
        if (!identity) return failed();
        const customerId = await store.resolveCustomer(identity.customerIdentity, randomUUID());
        const newCredential = randomProof();
        const now = clock();
        const sessionId = previous?.customerId === customerId ? previous.sessionId : randomUUID();
        if (!await store.createSession(hash(newCredential), {
          sessionId, customerId, email: identity.email, expiresAt: now + sessionSeconds * 1000,
          ...(identity.profile ? { profile: identity.profile } : {}),
        }, now, previous ? credentialHash : undefined)) return failed();
        return redirect(signIn.returnTo, [clearLogin, cookie(sessionCookie, newCredential, sessionSeconds)]);
      }

      const accountRead = method === 'GET' && ['/v1/session', '/v1/me', '/v1/me/orders', '/v1/me/tickets'].includes(path);
      const signOut = method === 'POST' && path === '/v1/auth/logout';
      const saveProfile = method === 'POST' && path === '/v1/me/profile';
      if (!accountRead && !signOut && !saveProfile) return error(404, 'NOT_FOUND', 'Resursa nu este disponibilă.');
      const current = await findSession();
      if (!credential || !credentialHash || !current) return error(401, 'SESSION_REQUIRED', 'Conectează-te pentru a continua.');
      if (path === '/v1/session') return json({ csrfToken: csrf(credential) });
      if (path === '/v1/me') {
        const profile = await store.readProfile(current.customerId) ?? current.profile;
        return json({ customerId: current.customerId, email: current.email, ...(profile ? { profile } : {}),
          ...(orderRecovery ? { orderRecoveryAvailable: true } : {}) });
      }
      if (accountRead) return json([]);

      if (headers.get('Origin') !== config.origin || !sameProof(headers.get('X-CSRF-Token'), csrf(credential))) {
        return error(403, 'FORBIDDEN', 'Acțiunea nu este permisă.');
      }
      const key = headers.get('Idempotency-Key') ?? '';
      const body = event.body ?? '';
      if (!/^[A-Za-z0-9_.:-]{8,128}$/u.test(key) || Buffer.byteLength(body) > 1024) {
        return error(400, 'INVALID_INPUT', 'Datele cererii sunt invalide.');
      }
      if (headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        return error(415, 'UNSUPPORTED_MEDIA_TYPE', 'Cererea trebuie să conțină JSON.');
      }
      let payload: unknown;
      try { payload = JSON.parse(event.isBase64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body); }
      catch { return error(400, 'INVALID_INPUT', 'Datele cererii sunt invalide.'); }
      if (saveProfile) {
        const result = routes.saveProfile.body.safeParse(payload);
        if (!result.success) return error(400, 'INVALID_INPUT', 'Datele profilului sunt invalide.');
        const profile = buyerProfile(result.data);
        await store.saveProfile(current.customerId, profile);
        return json(profile);
      }
      if (!routes.logout.body.safeParse(payload).success) return error(400, 'INVALID_INPUT', 'Datele cererii sunt invalide.');
      await store.revokeSession(credentialHash);
      return json({ accepted: true, redirectUrl: logout.href }, 200, [cookie(sessionCookie, '', 0), cookie(loginCookie, '', 0)]);
    } catch (failure) {
      if (failure instanceof TicketingError) return error(failure.status, failure.code, failure.message, failure.retryable);
      console.error('Account service error', { correlationId });
      return error(503, 'UNAVAILABLE', 'Serviciul este momentan indisponibil.', true);
    }
  };
}

let deployed: ReturnType<typeof accountHandler> | undefined;
export function handler(event: FunctionEvent) {
  if (!deployed) {
    const { EPS_PROFILE, ACCOUNT_ORIGIN, ACCOUNTS_TABLE, COGNITO_ISSUER, COGNITO_CLIENT_ID, COGNITO_DOMAIN } = process.env;
    if (EPS_PROFILE !== 'aws-prod' || !ACCOUNT_ORIGIN || !ACCOUNTS_TABLE || !COGNITO_ISSUER || !COGNITO_CLIENT_ID || !COGNITO_DOMAIN) {
      throw new Error('The production account API requires the AWS account and Cognito settings');
    }
    deployed = accountHandler({
      origin: ACCOUNT_ORIGIN, issuer: COGNITO_ISSUER, clientId: COGNITO_CLIENT_ID, domain: COGNITO_DOMAIN,
    }, createDynamoAccountStore({ tableName: ACCOUNTS_TABLE }), { orderRecovery: process.env.EPS_ORDER_RECOVERY === '1' });
  }
  return deployed(event);
}
