import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { accountHandler } from '../../apps/api/src/account-lambda.ts';
import { createDynamoAccountStore, type AccountSession, type AccountSignIn, type AccountStore } from '../../packages/adapters/dynamo/src/accounts.ts';

const config = {
  origin: 'https://eps.test', clientId: 'accountclient1', issuer: 'https://cognito-idp.eu-central-1.amazonaws.com/eu-central-1_Pool123',
  domain: 'https://eps-test.auth.eu-central-1.amazoncognito.com',
};
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { CognitoJwtVerifier } = require('aws-jwt-verify') as typeof import('aws-jwt-verify');
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyId = 'contract-key';
const verifier = CognitoJwtVerifier.create({ userPoolId: 'eu-central-1_Pool123', clientId: config.clientId, tokenUse: 'id' });
verifier.cacheJwks({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: keyId, use: 'sig', alg: 'RS256' }] });

function jwt(claims: Record<string, unknown>) {
  const encode = (object: object) => Buffer.from(JSON.stringify(object)).toString('base64url');
  const body = `${encode({ alg: 'RS256', kid: keyId, typ: 'JWT' })}.${encode(claims)}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
}

function memoryStore(): AccountStore {
  const signIns = new Map<string, AccountSignIn>();
  const sessions = new Map<string, AccountSession>();
  const identities = new Map<string, string>();
  const profiles = new Map<string, NonNullable<AccountSession['profile']>>();
  return {
    async saveSignIn(state, flow) { signIns.set(state, flow); },
    async takeSignIn(state, binding, now) {
      const flow = signIns.get(state);
      if (!flow || flow.bindingHash !== binding || flow.expiresAt <= now) return undefined;
      signIns.delete(state);
      return flow;
    },
    async readSession(key, now) {
      const session = sessions.get(key);
      return session && session.expiresAt > now ? session : undefined;
    },
    async createSession(key, session, now, previous) {
      if (sessions.has(key) || (previous && (sessions.get(previous)?.expiresAt ?? 0) <= now)) return false;
      if (previous) sessions.delete(previous);
      sessions.set(key, session);
      return true;
    },
    async revokeSession(key) { sessions.delete(key); },
    async readProfile(id) { return profiles.get(id); },
    async saveProfile(id, profile) { profiles.set(id, profile); },
    async resolveCustomer(identity, proposedId) {
      const customerId = identities.get(identity) ?? proposedId;
      identities.set(identity, customerId);
      return customerId;
    },
  };
}

function fixture() {
  const store = memoryStore();
  let now = Date.now();
  let exchanges = 0;
  const grants = new Map<string, { params: URLSearchParams; claims: Record<string, unknown> }>();
  const options = {
    clock: () => now,
    verifyIdToken: (token: string) => verifier.verify(token),
    request: async (url: URL | RequestInfo, init?: RequestInit) => {
      exchanges++;
      assert.equal(String(url), `${config.domain}/oauth2/token`);
      assert.equal(init?.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.ok(init.body instanceof URLSearchParams);
      assert.equal(init.body.get('grant_type'), 'authorization_code');
      assert.equal(init.body.get('client_id'), config.clientId);
      assert.equal(init.body.get('redirect_uri'), `${config.origin}/v1/auth/callback`);
      const grant = grants.get(init.body.get('code')!);
      assert.ok(grant);
      assert.equal(digest(init.body.get('code_verifier')!), grant.params.get('code_challenge'));
      return Response.json({ id_token: jwt({
        iss: config.issuer, aud: config.clientId, sub: 'alice', nonce: grant.params.get('nonce'),
        exp: Math.ceil(now / 1000) + 300, token_use: 'id', email_verified: true, email: 'ALICE@example.test',
        ...grant.claims,
      }), access_token: 'opaque-to-eps', refresh_token: 'kept-out-of-eps' });
    },
  };
  const handler = accountHandler(config, store, options);
  type Event = Parameters<typeof handler>[0];
  const invoke = (path: string, cookies: string[] = [], init: Partial<Event> = {}, fresh = false) => {
    const url = new URL(path, config.origin);
    const call = fresh ? accountHandler(config, store, options) : handler;
    return call({ rawPath: url.pathname, rawQueryString: url.search.slice(1), requestContext: { http: { method: 'GET' } }, cookies, ...init });
  };
  async function start(continuation = '/cont/', cookies: string[] = [], signup = false) {
    const start = await invoke(`/v1/auth/login?${new URLSearchParams({ returnTo: continuation, ...(signup ? { mode: 'signup' } : {}) })}`, cookies);
    assert.equal(start.statusCode, 303);
    assert.equal(start.headers['cache-control'], 'no-store');
    assert.equal(start.headers['referrer-policy'], 'no-referrer');
    const location = new URL(start.headers.location!);
    assert.equal(location.origin, config.domain);
    assert.equal(location.pathname, signup ? '/signup' : '/oauth2/authorize');
    assert.equal(location.searchParams.get('scope'), 'openid email profile phone');
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    const state = location.searchParams.get('state')!;
    for (const key of ['state', 'nonce', 'code_challenge']) assert.match(location.searchParams.get(key)!, /^[A-Za-z0-9_-]{43}$/u);
    assert.notEqual(location.searchParams.get('nonce'), state);
    const login = start.cookies?.[0];
    assert.match(login!, /^__Host-eps_login=[A-Za-z0-9_-]{43}; Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600$/u);
    const code = randomUUID();
    return {
      login: login!.split(';')[0],
      callback(claims: Record<string, unknown> = {}) {
        grants.set(code, { params: location.searchParams, claims });
        return `/v1/auth/callback?${new URLSearchParams({ code, state })}`;
      },
      cancelled: `/v1/auth/callback?${new URLSearchParams({ error: 'access_denied', error_description: 'provider-private', state })}`,
    };
  }
  return { store, invoke, start, get exchanges() { return exchanges; }, advance(ms: number) { now += ms; } };
}

function accountCookie(response: Awaited<ReturnType<ReturnType<typeof accountHandler>>>) {
  assert.equal(response.statusCode, 303);
  assert.match(response.cookies?.[0] ?? '', /^__Host-eps_login=;.*Max-Age=0$/u);
  const session = response.cookies?.[1] ?? '';
  assert.match(session, /^__Host-eps_session=[A-Za-z0-9_-]{43}; Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=28800$/u);
  return session.split(';')[0];
}

test('authorized code exchange creates a durable account session and logout revokes it with CSRF protection', async () => {
  const app = fixture();
  for (const path of ['/v1/session', '/v1/me', '/v1/me/orders', '/v1/me/tickets']) {
    const guest = await app.invoke(path);
    assert.equal(guest.statusCode, 401);
    assert.equal(guest.cookies, undefined);
  }
  const flow = await app.start('/order/?id=example', [], true);
  const url = flow.callback();
  const [result, duplicate] = await Promise.all([app.invoke(url, [flow.login], {}, true), app.invoke(url, [flow.login])]);
  const accepted = [result, duplicate].find(response => response.headers.location === '/order/?id=example')!;
  assert.equal([result, duplicate].filter(response => response.headers.location === '/cont/?auth=failed').length, 1);
  assert.equal(app.exchanges, 1);
  const session = accountCookie(accepted);
  const status = await app.invoke('/v1/session', [session]);
  const { csrfToken } = JSON.parse(status.body);
  assert.equal(status.headers['cache-control'], 'no-store');
  assert.match(csrfToken, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(csrfToken, session.split('=')[1]);
  const profile = JSON.parse((await app.invoke('/v1/me', [session])).body);
  assert.match(profile.customerId, /^[A-Za-z0-9_-]+$/u);
  assert.equal(profile.email, 'alice@example.test');
  assert.deepEqual(JSON.parse((await app.invoke('/v1/me/orders', [session])).body), []);
  assert.deepEqual(JSON.parse((await app.invoke('/v1/me/tickets', [session])).body), []);

  const logout = (origin: string, proof: string) => app.invoke('/v1/auth/logout', [session], {
    requestContext: { http: { method: 'POST' } }, body: '{}',
    headers: { Origin: origin, 'X-CSRF-Token': proof, 'Idempotency-Key': 'request-123', 'Content-Type': 'application/json' },
  });
  assert.equal((await logout('https://other.test', csrfToken)).statusCode, 403);
  assert.equal((await logout(config.origin, 'wrong')).statusCode, 403);
  const end = await logout(config.origin, csrfToken);
  assert.equal(end.statusCode, 200);
  const provider = new URL(JSON.parse(end.body).redirectUrl);
  assert.equal(provider.href, `${config.domain}/logout?client_id=accountclient1&logout_uri=https%3A%2F%2Feps.test%2F`);
  assert.ok(end.cookies?.every(value => /Max-Age=0$/u.test(value)));
  assert.equal((await app.invoke('/v1/me', [session])).statusCode, 401);
});

test('callback checks the originating browser, nonce, verified email, issuer, audience and token use', async () => {
  const app = fixture();
  const original = await app.start('/\\evil.invalid');
  const another = await app.start('//evil.invalid');
  assert.equal((await app.invoke(original.callback(), [another.login])).headers.location, '/cont/?auth=failed');
  assert.equal(app.exchanges, 0);
  assert.equal((await app.invoke(original.callback(), [original.login])).headers.location, '/cont/');
  const cancelled = await app.invoke(another.cancelled, [another.login]);
  assert.equal(cancelled.headers.location, '/cont/?auth=failed');
  assert.equal(cancelled.body, '');
  for (const invalid of [
    { nonce: 'replayed' }, { email_verified: false }, { aud: 'different-client' }, { token_use: 'access' },
    { iss: 'https://issuer.invalid' }, { exp: Math.floor(Date.now() / 1000) - 60 },
  ]) {
    const flow = await app.start();
    const result = await app.invoke(flow.callback(invalid), [flow.login]);
    assert.equal(result.headers.location, '/cont/?auth=failed');
    assert.equal(result.cookies?.length, 1);
    assert.match(result.cookies![0], /Max-Age=0$/u);
  }
  const expired = await app.start();
  app.advance(600_000);
  assert.equal((await app.invoke(expired.callback(), [expired.login])).headers.location, '/cont/?auth=failed');
});

test('reauthentication rotates credentials, shares identity by subject and rejects browser identity substitution', async () => {
  const app = fixture();
  const first = await app.start();
  const session = accountCookie(await app.invoke(first.callback(), [first.login]));
  const initial = JSON.parse((await app.invoke('/v1/me', [session])).body);
  const initialId = (await app.store.readSession(digest(session.split('=')[1]), Date.now()))?.sessionId;
  const second = await app.start('/cont/', [session]);
  assert.equal((await app.invoke(second.callback(), [second.login])).headers.location, '/cont/?auth=failed');
  const sameActor = await app.start('/cont/', [session]);
  const rotated = accountCookie(await app.invoke(sameActor.callback(), [sameActor.login, session]));
  assert.notEqual(rotated, session);
  assert.equal((await app.invoke('/v1/me', [session])).statusCode, 401);
  assert.deepEqual(JSON.parse((await app.invoke('/v1/me', [rotated])).body), initial);
  assert.equal((await app.store.readSession(digest(rotated.split('=')[1]), Date.now()))?.sessionId, initialId);
  const nextActor = await app.start('/cont/', [rotated]);
  const different = accountCookie(await app.invoke(nextActor.callback({ sub: 'another' }), [nextActor.login, rotated]));
  assert.notEqual(JSON.parse((await app.invoke('/v1/me', [different])).body).customerId, initial.customerId);
  assert.notEqual((await app.store.readSession(digest(different.split('=')[1]), Date.now()))?.sessionId, initialId);
  app.advance(28_800_000);
  assert.equal((await app.invoke('/v1/me', [different])).statusCode, 401);
});

test('buyer profile reads Cognito fields and persists edits for the verified account only', async () => {
  const app = fixture();
  const flow = await app.start();
  const buyer = accountCookie(await app.invoke(flow.callback({ given_name: ' Ana ', family_name: 'Pop', phone_number: '+40722444111' }), [flow.login]));
  const me = async (cookie: string) => JSON.parse((await app.invoke('/v1/me', [cookie])).body);
  assert.deepEqual((await me(buyer)).profile, { firstName: 'Ana', lastName: 'Pop', phone: '+40722444111' });
  const session = JSON.parse((await app.invoke('/v1/session', [buyer])).body);
  const body = JSON.stringify({ firstName: 'Mara', lastName: 'Dobre', phone: '0722 000 111' });
  const update = { requestContext: { http: { method: 'POST' } },
    headers: { Origin: config.origin, 'Content-Type': 'application/json', 'Idempotency-Key': 'edit-profile-1', 'X-CSRF-Token': session.csrfToken }, body };
  assert.equal((await app.invoke('/v1/me/profile', [], update)).statusCode, 401);
  assert.equal((await app.invoke('/v1/me/profile', [buyer], { ...update, headers: { ...update.headers, Origin: 'https://other.test' } })).statusCode, 403);
  assert.equal((await app.invoke('/v1/me/profile', [buyer], { ...update,
    body: JSON.stringify({ firstName: null, lastName: null, phone: '555' }) })).statusCode, 400);
  const saved = await app.invoke('/v1/me/profile', [buyer], update);
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(saved.body), { firstName: 'Mara', lastName: 'Dobre', phone: '+40722000111' });
  const newFlow = await app.start();
  const reauth = accountCookie(await app.invoke(newFlow.callback(), [newFlow.login]));
  assert.deepEqual((await me(reauth)).profile, JSON.parse(saved.body));
  const otherFlow = await app.start();
  const other = accountCookie(await app.invoke(otherFlow.callback({ sub: 'another-account', email: 'other@example.test' }), [otherFlow.login]));
  assert.equal((await me(other)).profile, undefined);
});

const endpoint = process.env.EPS_DYNAMODB_TEST_ENDPOINT;
test('DynamoDB Local consumes sign-in once, resolves one customer and rotates credentials atomically', { skip: !endpoint }, async t => {
  const url = new URL(endpoint!);
  assert.ok(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
  'EPS_DYNAMODB_TEST_ENDPOINT must be a loopback HTTP origin');
  const dynamoRequire = createRequire(new URL('../../packages/adapters/dynamo/package.json', import.meta.url));
  const { CreateTableCommand, DeleteTableCommand, DynamoDBClient } = dynamoRequire('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, GetCommand } = dynamoRequire('@aws-sdk/lib-dynamodb');
  const db = new DynamoDBClient({ endpoint: url.origin, region: 'eu-central-1',
    credentials: { accessKeyId: 'epslocal', secretAccessKey: 'account-contract-local-only' } });
  const tableName = `eps-account-contract-${randomUUID()}`;
  let created = false;
  t.after(async () => {
    try {
      if (created) await db.send(new DeleteTableCommand({ TableName: tableName }));
    } finally {
      db.destroy();
    }
  });
  await db.send(new CreateTableCommand({
    TableName: tableName, BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }],
  }));
  created = true;
  const client = DynamoDBDocumentClient.from(db, { marshallOptions: { removeUndefinedValues: true } });
  const a = createDynamoAccountStore({ tableName, client });
  const b = createDynamoAccountStore({ tableName, client });
  const now = 1001;
  const flow = { bindingHash: 'browser', nonce: 'nonce', verifier: 'verifier', returnTo: '/cont/', expiresAt: 2600 };
  await a.saveSignIn('proof', flow);
  assert.equal(await a.takeSignIn('proof', 'wrong', now), undefined);
  assert.equal((await client.send(new GetCommand({ TableName: tableName, Key: { pk: 'SIGNIN#proof', sk: 'CURRENT' } }))).Item?.ttlAt, 3);
  const used = await Promise.all([a.takeSignIn('proof', 'browser', now), b.takeSignIn('proof', 'browser', now)]);
  assert.deepEqual(used.filter(Boolean), [flow]);
  const [customerId, peerId] = await Promise.all([a.resolveCustomer('identifier', 'customer-a'), b.resolveCustomer('identifier', 'customer-b')]);
  assert.equal(customerId, peerId);
  await a.saveProfile(customerId, { firstName: 'Ana', phone: '+40700000000' });
  assert.deepEqual(await b.readProfile(customerId), { firstName: 'Ana', phone: '+40700000000' });
  assert.equal(await a.readProfile('different-customer'), undefined);
  const first = { sessionId: 'session-id', customerId, email: 'alice@example.test', expiresAt: 60_001 };
  assert.equal(await a.createSession('original', first, now), true);
  const rotations = await Promise.all([a.createSession('a', first, now, 'original'), b.createSession('b', first, now, 'original')]);
  assert.equal(rotations.filter(Boolean).length, 1);
  assert.equal(await a.readSession('original', now), undefined);
  assert.deepEqual(await a.readSession(rotations[0] ? 'a' : 'b', now), first);
  assert.equal(await a.readSession(rotations[0] ? 'a' : 'b', first.expiresAt), undefined);
  await a.revokeSession(rotations[0] ? 'a' : 'b');
  assert.equal(await b.readSession(rotations[0] ? 'a' : 'b', now), undefined);
});
