import { sleep } from 'k6';
import execution from 'k6/execution';
import http from 'k6/http';
import { Counter, Rate, Trend } from 'k6/metrics';

const profile = __ENV.EPS_LOAD_PROFILE ?? 'smoke';
const origin = __ENV.EPS_LOAD_TARGET ?? 'http://localhost:3000';
const local = /^http:\/\/localhost:[1-9][0-9]{0,4}$/.test(origin) && Number(origin.split(':')[2]) <= 65535;
const staging = /^https:\/\/(?:eps-)?staging(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(origin);
const eventId = __ENV.EPS_LOAD_EVENT ?? (local ? 'tideline' : '');
const runId = __ENV.EPS_LOAD_RUN_ID ?? (profile === 'smoke' ? 'smoke' : '');

if (!['smoke', 'local-burst', 'normal', 'burst'].includes(profile)) throw new Error('Choose smoke, local-burst, normal or burst.');
const localRun = profile === 'smoke' || profile === 'local-burst';
if (profile === 'local-burst' ? !local : !(local && localRun) && !staging) {
  throw new Error('Use loopback for local-burst or a dedicated HTTPS staging hostname for full-scale tests.');
}
if (!/^[a-zA-Z0-9_-]{1,80}$/.test(eventId) || (staging && !eventId.startsWith('load-'))) {
  throw new Error('Supply an EPS synthetic load event ID starting with load- for staging.');
}
if (!/^[a-zA-Z0-9_-]{4,40}$/.test(runId)) throw new Error('Supply an EPS_LOAD_RUN_ID of 4 to 40 letters, digits, hyphens or underscores.');

function arrival(rate, timeUnit, duration, preAllocatedVUs, maxVUs, startTime = '0s') {
  return { executor: 'constant-arrival-rate', rate, timeUnit, duration, startTime,
    preAllocatedVUs, maxVUs, gracefulStop: '75s' };
}

const scenarios = {
  smoke: { smoke: { executor: 'per-vu-iterations', vus: 3, iterations: 1, maxDuration: '15s' } },
  'local-burst': { burst: { executor: 'per-vu-iterations', vus: 25, iterations: 20, maxDuration: '20s' } },
  normal: { steady: arrival(10_000, '1m', '10m', 300, 650) },
  burst: { opening: arrival(50_000, '1m', '1m', 1500, 3000), remainder: arrival(50_000, '9m', '9m', 220, 400, '1m') },
};

const sessions = new Counter('eps_new_sessions');
const accepted = new Counter('eps_join_accepted');
const admitted = new Counter('eps_admitted');
const outcomes = new Counter('eps_request_outcomes');
const challengedRequests = new Counter('eps_challenges');
const blockedRequests = new Counter('eps_blocked');
const rateLimitedRequests = new Counter('eps_rate_limited');
const duplicateJoins = new Counter('eps_duplicate_joins');
const polls = new Counter('eps_polls');
const joinLatency = new Trend('eps_join_duration', true);
const joinUpstreamErrors = new Rate('eps_join_5xx');
const upstreamErrors = new Rate('eps_upstream_5xx');
const networkErrors = new Rate('eps_network_errors');

export const options = {
  scenarios: scenarios[profile],
  maxRedirects: 0,
  ...(local && { hosts: { localhost: '127.0.0.1' } }),
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    eps_join_accepted: [profile === 'smoke' ? 'count==3' : profile === 'local-burst' ? 'count==500' : 'count>=100000'],
    eps_join_duration: ['p(95)<=750'],
    eps_join_5xx: ['rate<0.005'],
    eps_upstream_5xx: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '20s' }],
    eps_network_errors: [{ threshold: 'rate<0.02', abortOnFail: true, delayAbortEval: '20s' }],
    ...(!localRun && { dropped_iterations: ['count==0'] }),
  },
};

const eventPath = '/v1/events/' + eventId;
const queuePath = eventPath + '/queue';
const openStates = ['OPEN', 'QUEUED'];
const acceptedStates = ['WAITING', 'ADMITTED', 'PAUSED'];
const queueStates = [...acceptedStates, 'SOLD_OUT', 'CLOSED', 'EXPIRED'];
const stageMarker = 'aws-staging';
const sessionCookie = '__Host-eps_session';

function request(stage, method, path, body = null, headers = {}, cookies = undefined) {
  return http.request(method, origin + path, body, {
    headers, cookies, redirects: 0, timeout: '5s', tags: { name: 'eps.' + stage },
  });
}

function json(response) {
  if (response.status !== 200 || !response.headers['Content-Type']?.includes('application/json')) return undefined;
  try {
    return response.json();
  } catch {
    return undefined;
  }
}

export function setup() {
  if (staging && execution.test.options.insecureSkipTLSVerify) {
    execution.test.abort('The staging TLS certificate must be verified.');
  }
  const response = request('preflight', 'GET', eventPath);
  const fixture = json(response);
  if ((staging && response.headers['X-Eps-Load-Environment'] !== stageMarker) ||
    fixture?.eventId !== eventId || typeof fixture.saleId !== 'string' || !openStates.includes(fixture.saleState)) {
    execution.test.abort('EPS target verification failed. Expected the open EPS test event and staging runtime marker.');
  }
  accepted.add(0);
  sessions.add(0);
  return { origin, saleId: fixture.saleId };
}

function track(response, stage, success) {
  const upstream = response.status >= 500 && response.status <= 599;
  const wafAction = response.headers['X-Amzn-Waf-Action'];
  const blocked = wafAction === 'challenge' || wafAction === 'captcha' ? wafAction :
    response.status === 429 ? 'rate_limited' :
    response.status === 403 ? 'blocked' : undefined;
  const outcome = blocked ?? (success ? 'ok' : upstream ? 'upstream_error' : response.status === 0 ? 'network_error' : 'unexpected');
  outcomes.add(1, { stage, outcome });
  if (blocked === 'challenge' || blocked === 'captcha') challengedRequests.add(1);
  if (blocked === 'blocked') blockedRequests.add(1);
  if (blocked === 'rate_limited') rateLimitedRequests.add(1);
  upstreamErrors.add(upstream);
  networkErrors.add(response.status === 0);
  if (stage === 'join') joinUpstreamErrors.add(upstream);
}

function readQueue(response, saleId) {
  const queue = json(response);
  return queue?.saleId === saleId && queueStates.includes(queue.state) ? queue : undefined;
}

export default function (target) {
  if (target?.origin !== origin) {
    execution.test.abort('Run the EPS staging verification before starting iterations.');
  }
  const iteration = execution.scenario.iterationInTest;
  if (profile === 'smoke' && iteration >= 3) return;

  http.cookieJar().clear(origin);
  const session = request('session', 'GET', '/v1/session');
  const csrf = json(session)?.csrfToken;
  const cookieName = local && session.cookies.eps_queue_demo_session ? 'eps_queue_demo_session' : sessionCookie;
  const cookie = session.cookies[cookieName]?.[0]?.value;
  const sessionCreated = typeof csrf === 'string' && typeof cookie === 'string' && cookie.length > 0;
  track(session, 'session', sessionCreated);
  if (!sessionCreated) return;
  sessions.add(1);

  // Model the browser's localhost exception for Secure cookies in the loopback simulator.
  const cookies = local ? { [cookieName]: { value: cookie, replace: true } } : undefined;
  const headers = {
    'Origin': origin,
    'Content-Type': 'application/json',
    'X-CSRF-Token': csrf,
    'Idempotency-Key': `load-${runId}-${execution.scenario.name}-${iteration}`,
  };

  const response = request('join', 'POST', queuePath, '{}', headers, cookies);
  let queue = readQueue(response, target.saleId);
  track(response, 'join', Boolean(queue));
  if (!queue || !acceptedStates.includes(queue.state)) return;

  accepted.add(1);
  joinLatency.add(response.timings.duration);
  if (queue.state === 'ADMITTED') admitted.add(1);
  if (iteration % 100 === 0) {
    const duplicate = request('duplicate', 'POST', queuePath, '{}', headers, cookies);
    track(duplicate, 'duplicate', Boolean(readQueue(duplicate, target.saleId)));
    duplicateJoins.add(1);
  }

  if (localRun || iteration % 100 !== 1) return;
  for (let poll = 0; poll < 2 && queue?.state === 'WAITING'; poll += 1) {
    if (!Number.isFinite(queue.nextPollMs) || queue.nextPollMs < 0 || queue.nextPollMs > 30_000) return;
    const seconds = Math.max(queue.nextPollMs / 1_000, 20 + (Math.floor(iteration / 100) % 11));
    sleep(seconds);
    const status = request('poll', 'GET', queuePath);
    queue = readQueue(status, target.saleId);
    track(status, 'poll', Boolean(queue));
    polls.add(1);
    if (queue?.state === 'ADMITTED') admitted.add(1);
  }
}
