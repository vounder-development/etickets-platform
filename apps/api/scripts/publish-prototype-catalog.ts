import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDynamoCatalog, DynamoCatalogError } from '@eps/dynamo/catalog';
import { purchaseDemoEvents, purchaseDemoPrices, purchaseDemoTenantId } from '../../../packages/bootstrap/src/purchase-demo-catalog.ts';
import { publishCatalog } from './publish-catalog.ts';

const [mode, tableName, inventoryTableName, actorId] = process.argv.slice(2);
if (process.env.AWS_PROFILE !== 'vounder-prod' || process.env.AWS_REGION !== 'eu-central-1' ||
  tableName !== 'eps-prototype-catalog' || inventoryTableName !== 'eps-prototype-commerce' || !actorId?.trim() ||
  (mode !== 'plan' && mode !== 'apply')) {
  throw new Error('Publicarea prototipului cere profilul vounder-prod și tabelele AWS dedicate.');
}

const catalog = createDynamoCatalog({ tableName, inventoryTableName });
type Event = ReturnType<typeof purchaseDemoEvents>[number];
type Existing = NonNullable<Awaited<ReturnType<typeof catalog.inspectEvent>>>;

function checkIdentity(current: Existing, event: Event) {
  if (current.event.eventId !== event.eventId || current.event.tenantId !== purchaseDemoTenantId || current.event.slug !== event.slug) {
    throw new Error(`${event.eventId} are o identitate diferită în catalogul prototipului.`);
  }
}

function changes(current: Existing, event: Event) {
  if (event.officialUrl) return { withdraw: !current.event.officialUrl, prices: [] };
  const previous = new Map(current.event.offers.map(offer => [offer.offerId, offer]));
  if (previous.size !== event.offers.length || event.offers.some(offer => !previous.has(offer.offerId))) {
    throw new Error(`${event.eventId} are alte categorii publicate. Revizuiește lista înainte de publicare.`);
  }
  return { withdraw: false, prices: event.offers.filter(offer => previous.get(offer.offerId)!.unitPriceMinor !== offer.unitPriceMinor)
    .map(({ offerId, unitPriceMinor }) => ({ offerId, unitPriceMinor })) };
}

const draft = { priced: [] as Event[], programme: [] as Event[] };
const updates: Event[] = [];
let priceCount = 0;
let withdrawals = 0;
const desired = purchaseDemoEvents();
for (let offset = 0; offset < desired.length; offset += 8) {
  const batch = desired.slice(offset, offset + 8);
  const records = await Promise.all(batch.map(event => catalog.inspectEvent(event.eventId)));
  for (const [index, event] of batch.entries()) {
    const current = records[index];
    if (current) checkIdentity(current, event);
    if (!current || current.state === 'DRAFT') {
      draft[event.officialUrl ? 'programme' : 'priced'].push(event);
      continue;
    }
    const { withdraw, prices } = changes(current, event);
    if (withdraw || prices.length) updates.push(event);
    if (withdraw) withdrawals++;
    priceCount += prices.length;
  }
}
console.log(`Catalog prototip ${mode} · tarife actualizate ${priceCount} · pagini fără oferte ${withdrawals}`);
for (const kind of ['priced', 'programme'] as const) {
  if (draft[kind].length) await publishCatalog(draft[kind].map(event => ({ ...event, reason: 'Catalogul de cumpărare al prototipului' })), {
    catalog, actorId, mode, kind,
  });
}

if (mode === 'apply') {
  let pending = updates;
  const deadline = Date.now() + 12 * 60_000;
  while (pending.length) {
    const retry: Event[] = [];
    for (let offset = 0; offset < pending.length; offset += 4) {
      await Promise.all(pending.slice(offset, offset + 4).map(async event => {
        const current = await catalog.inspectEvent(event.eventId);
        if (!current || current.state !== 'PUBLISHED') throw new Error(`${event.eventId} nu mai este publicat.`);
        checkIdentity(current, event);
        const { withdraw, prices } = changes(current, event);
        if (!withdraw && !prices.length) return;
        const reason = withdraw ? `Sursa oficială nu publică oferte active: ${event.officialUrl}`
          : `Tarife verificate în checkout: ${purchaseDemoPrices[event.eventId].source}`;
        const digest = createHash('sha256').update(JSON.stringify([event.eventId, current.revision, prices, withdraw])).digest('hex');
        const mutation = { actorId, reason: reason.slice(0, 250), idempotencyKey: `prototype-prices:${digest}` };
        try {
          if (withdraw) await catalog.withdrawPrototypeSale(current, event.officialUrl!, mutation);
          else await catalog.repricePrototypeOffers(current, prices, mutation);
        } catch (failure) {
          if (failure instanceof DynamoCatalogError && ['INVENTORY_HELD', 'EVENT_CONFLICT'].includes(failure.code)) retry.push(event);
          else throw failure;
        }
      }));
    }
    pending = retry;
    if (!pending.length) break;
    if (Date.now() >= deadline) throw new Error(`Revizii în așteptare pentru ${pending.map(event => event.eventId).join(', ')}.`);
    console.log(`Așteptăm finalizarea rezervărilor pentru ${pending.length} evenimente.`);
    await sleep(15_000);
  }
  console.log('Catalogul prototipului corespunde tarifelor publicate.');
}
