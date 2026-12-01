import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveCustomer } from '../../core/src/accounts/domain/customer.ts';
import type { CustomerProfile, CustomerRepository } from '../../core/src/accounts/domain/customer.ts';
import type { StaffMembership } from '../../core/src/organizers/domain/staff.ts';

const sessionLifetime = 8 * 60 * 60 * 1000;
const signInLifetime = 10 * 60 * 1000;
const continuationPaths = new Set(['/', '/cont/', '/checkout/', '/order/', '/ticket/', '/order-access/', '/ticket-access/', '/ticket-invitation/', '/operator/', '/operator/admission/', '/organizer/', '/squad/']);
export const secret = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export interface LocalSession {
  sessionId: string;
  csrfToken: string;
  expiresAt: number;
  customerId?: string;
  verifiedEmail?: string;
}

interface SignIn {
  sessionId: string;
  returnTo: string;
  expiresAt: number;
  codeHash?: string;
  email?: string;
}

export function createLocalSessions(clock: () => number, { operatorEmail, purchaseDemo, queueDemo, squadDemo }: {
  operatorEmail?: string; purchaseDemo: boolean; queueDemo?: boolean; squadDemo?: boolean;
}) {
  // The demos run on separate HTTP loopback ports and keep separate sessions in Safari.
  const cookieName = purchaseDemo ? 'eps_purchase_demo_session' : queueDemo ? 'eps_queue_demo_session' : squadDemo ? 'eps_squad_demo_session' : '__Host-eps_session';
  const cookiePolicy = purchaseDemo || queueDemo || squadDemo ? 'HttpOnly; SameSite=Strict; Path=/' : 'Secure; HttpOnly; SameSite=Lax; Path=/';
  const sessionCookie = new RegExp(`(?:^|;\\s*)${cookieName}=([A-Za-z0-9_-]{43})(?:;|$)`);
  const sessions = new Map<string, LocalSession>();
  const sessionCookies = new Map<string, string>();
  const challenges = new Map<string, SignIn>();
  const customers = new Map<string, CustomerProfile>();
  const memberships = new Map<string, StaffMembership>();
  const repository: CustomerRepository = {
    findByIdentity: (issuer, subject) => customers.get(`${issuer}\n${subject}`),
    save(identity, customerId) {
      const profile = { customerId, verifiedEmail: identity.email };
      customers.set(`${identity.issuer}\n${identity.subject}`, profile);
      return profile;
    }
  };

  function deleteSession(session: LocalSession) {
    const previous = sessionCookies.get(session.sessionId);
    if (previous) sessions.delete(previous);
    sessionCookies.delete(session.sessionId);
  }

  function rotate(session: LocalSession): string {
    deleteSession(session);
    const credential = secret();
    const key = digest(credential);
    session.expiresAt = clock() + sessionLifetime;
    sessions.set(key, session);
    sessionCookies.set(session.sessionId, key);
    return `${cookieName}=${credential}; ${cookiePolicy}; Max-Age=${sessionLifetime / 1000}`;
  }

  return {
    read(request: Request) {
      const credential = request.headers.get('Cookie')?.match(sessionCookie)?.[1];
      const session = credential ? sessions.get(digest(credential)) : undefined;
      if (session && session.expiresAt <= clock()) {
        deleteSession(session);
        return undefined;
      }
      return session;
    },
    newSession() {
      const session: LocalSession = { sessionId: randomUUID(), csrfToken: secret(), expiresAt: 0 };
      return { session, cookie: rotate(session) };
    },
    rotate,
    revoke(session: LocalSession) {
      deleteSession(session);
      return `${cookieName}=; ${cookiePolicy}; Max-Age=0`;
    },
    validCsrf(request: Request, session: LocalSession, origin: string) {
      const given = request.headers.get('X-CSRF-Token');
      return request.headers.get('Origin') === origin && given !== null &&
        timingSafeEqual(Buffer.from(digest(given)), Buffer.from(digest(session.csrfToken)));
    },
    startSignIn(session: LocalSession, returnTo: string | undefined, origin: string) {
      let continuation = '/cont/';
      if (returnTo?.startsWith('/') && !returnTo.startsWith('//')) {
        const parsed = new URL(returnTo, origin);
        if (parsed.origin === origin && continuationPaths.has(parsed.pathname)) continuation = parsed.pathname + parsed.search;
      }
      const state = secret();
      challenges.set(digest(state), { sessionId: session.sessionId, returnTo: continuation, expiresAt: clock() + signInLifetime });
      return state;
    },
    sendChallenge(session: LocalSession, state: string, email: string) {
      const challenge = challenges.get(digest(state));
      if (!challenge || challenge.expiresAt <= clock() || challenge.sessionId !== session.sessionId) return undefined;
      const code = secret();
      challenge.codeHash = digest(code);
      challenge.email = email;
      return code;
    },
    verifyChallenge(session: LocalSession, state: string, code: string) {
      const key = digest(state);
      const challenge = challenges.get(key);
      if (!challenge?.email || challenge.expiresAt <= clock() ||
        challenge.sessionId !== session.sessionId || challenge.codeHash !== digest(code)) return undefined;
      challenges.delete(key);
      const profile = resolveCustomer(repository, { issuer: 'eps:local', subject: challenge.email, email: challenge.email }, randomUUID);
      Object.assign(session, profile);
      if (operatorEmail && operatorEmail === profile.verifiedEmail) {
        memberships.set(profile.customerId, { customerId: profile.customerId, tenantId: 'eps-demo', roles: ['SALES', 'GATE', 'FINANCE', 'SUPPORT'] });
      }
      return { returnTo: challenge.returnTo, cookie: rotate(session) };
    },
    membership: (customerId?: string) => customerId ? memberships.get(customerId) : undefined,
  };
}
