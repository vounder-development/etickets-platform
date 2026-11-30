import assert from 'node:assert/strict';

const [site, origin] = process.argv.slice(2).map(value => new URL(value));
const check = (base, path) => fetch(new URL(path, base), { redirect: 'manual', signal: AbortSignal.timeout(15_000) });

for (const path of ['/v1/me', '/v1/me/orders', '/v1/me/tickets']) {
  const response = await check(site, path);
  assert.equal(response.status, 401, path);
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/);
  assert.equal((await response.json()).code, 'SESSION_REQUIRED');
}

const login = await check(site, '/v1/auth/login?returnTo=%2Fcont%2F');
assert.equal(login.status, 303);
assert.match(login.headers.get('cache-control') ?? '', /\bno-store\b/);
assert.ok(login.headers.getSetCookie().some(cookie =>
  /^__Host-eps_login=[^;]+;/.test(cookie) && /; HttpOnly\b/i.test(cookie) && /; Secure\b/i.test(cookie)));
const authorization = new URL(login.headers.get('location'));
assert.equal(authorization.protocol, 'https:');
assert.match(authorization.hostname, /\.amazoncognito\.com$/);
assert.equal(authorization.pathname, '/oauth2/authorize');
assert.equal(authorization.searchParams.get('response_type'), 'code');
assert.equal(authorization.searchParams.get('redirect_uri'), new URL('/v1/auth/callback', site).href);
assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
for (const name of ['nonce', 'state', 'code_challenge']) assert.match(authorization.searchParams.get(name) ?? '', /^[\w-]{43}$/);

const direct = await check(origin, '/v1/me');
assert.equal(direct.status, 403, 'Direct account Function URL allowed unsigned traffic');
await direct.body?.cancel();
