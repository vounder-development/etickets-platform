import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createLocalPlatform } from '../../../packages/bootstrap/src/local.ts';
import { browserServer } from './browser-server.ts';
import { createApi } from './http.ts';
import { createLocalTools } from './local-tools.ts';

const profile = process.env.EPS_PROFILE ?? 'local';
if (profile !== 'local') throw new Error('The local simulator can only start with EPS_PROFILE=local.');
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
const origin = `http://localhost:${port}`;
const purchaseDemo = process.env.EPS_LOCAL_PURCHASE_DEMO === '1';
const queueDemo = process.env.EPS_LOCAL_QUEUE_DEMO === '1';
if (queueDemo && purchaseDemo) throw new Error('Start the queue and checkout demos in separate processes.');
const options = { operatorEmail: process.env.EPS_LOCAL_OPERATOR_EMAIL, purchaseDemo, queueDemo };
let platform = createLocalPlatform(options);
let api = createApi(platform, origin);
let tools = createLocalTools(platform, origin, queueDemo ? startQueue : undefined);
let admissionTimer: ReturnType<typeof setInterval> | undefined;

function startQueue(visitors: number, admissions: number) {
  clearInterval(admissionTimer);
  platform = createLocalPlatform(options);
  api = createApi(platform, origin);
  tools = createLocalTools(platform, origin, startQueue);
  const event = platform.catalog.findPublished('tideline');
  if (!event || event.saleState !== 'QUEUED' || !event.offers[0]) throw new Error('A queued event fixture is required.');
  for (let index = 0; index < visitors; index++) platform.ticketing.joinQueue(randomUUID(), event.eventId);
  admissionTimer = setInterval(() => {
    platform.ticketing.expireReservations();
    platform.ticketing.tickAdmissions(event.eventId, admissions);
  }, 5000).unref();
  const offer = event.offers[0];
  const selection = new URLSearchParams({ eventId: event.eventId, slug: event.slug, offerId: offer.offerId,
    offerVersion: String(offer.version), quantity: '1' });
  return `/queue/?${selection}`;
}

const server = browserServer({
  origin,
  staticRoot: fileURLToPath(new URL('../../web/out/', import.meta.url)),
  api: request => api(request),
  localTools: request => tools(request),
});
server.listen(port, '127.0.0.1', () => {
  if (queueDemo) console.log(`EPS · Simulare coadă: ${origin}/__local/queue/`);
  else if (purchaseDemo) console.log(`EPS · Cumpărare simulată: ${origin}/evenimente/`);
  else console.log(`EPS local: ${origin}/ · inbox: ${origin}/__local/inbox/`);
});
if (!queueDemo) setInterval(() => platform.tick(), 5000).unref();
