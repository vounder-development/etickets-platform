import { createHash } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import groups from '../../../catalog/ticket-options.json' with { type: 'json' };
import { isPublishable, validProgrammeTicketAllocations, type ProgrammeTicketAllocation } from '@eps/core/catalog/domain/event';
import { createDynamoCatalog, isOfficialCatalogSource } from '@eps/dynamo/catalog';
import { createDynamoInventoryReader } from '@eps/dynamo/inventory';

const capacity = 1_000;
const reason = 'Configurează alocarea EPS de 1.000 de bilete pentru fiecare categorie din registrul evenimentului.';
const catalogueTable = 'eps-prod-catalog';
const inventoryTable = 'eps-prod-commerce';

type Publisher = Pick<ReturnType<typeof createDynamoCatalog>, 'inspectEvent' | 'configureProgrammeTickets'>;
type Inventory = Pick<ReturnType<typeof createDynamoInventoryReader>, 'getProgrammeTicketCapacities'>;

function manifest() {
  const targets = new Map<string, ProgrammeTicketAllocation[]>();
  for (const group of groups) {
    const allocations = group.options.map(option => ({ ...option, version: 1, capacity }));
    if (!validProgrammeTicketAllocations(allocations) || !isOfficialCatalogSource(group.source)) {
      throw new Error(`Categorii invalide pentru ${group.eventIds.join(', ')}.`);
    }
    for (const eventId of group.eventIds) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(eventId) || targets.has(eventId)) throw new Error(`Eveniment duplicat sau invalid ${eventId}.`);
      targets.set(eventId, allocations);
    }
  }
  return targets;
}

export async function configureTicketStock({ catalog, inventory, actor, mode }: {
  catalog: Publisher; inventory: Inventory; actor: string; mode: 'plan' | 'apply';
}) {
  const targets = manifest();
  const pending = [];
  let categories = 0;
  for (const [eventId, allocations] of targets) {
    const existing = await catalog.inspectEvent(eventId);
    if (!existing || existing.state !== 'PUBLISHED' || existing.event.eventId !== eventId ||
        !isOfficialCatalogSource(existing.event.officialUrl) || !isPublishable(existing.event)) {
      throw new Error(`${eventId} trebuie să fie un eveniment de program publicat, cu vânzarea închisă.`);
    }
    categories += allocations.length;
    const current = existing.event.ticketAllocations;
    if (current?.length) {
      if (!isDeepStrictEqual(current, allocations)) throw new Error(`${eventId} are deja o alocare diferită.`);
      const available = await inventory.getProgrammeTicketCapacities(existing.event);
      if (!allocations.every(allocation => available.get(allocation.offerId) === allocation.capacity)) {
        throw new Error(`${eventId} are alocări lipsă sau inconsistente în inventar.`);
      }
      continue;
    }
    pending.push({ eventId, allocations, existing });
  }
  console.log(`Stoc program · ${mode} · evenimente ${targets.size} · categorii ${categories} · bilete alocate ${categories * capacity} · de configurat ${pending.length}`);
  if (mode === 'plan') return;

  let updated = 0;
  for (const { eventId, allocations, existing } of pending) {
    const fingerprint = createHash('sha256').update(JSON.stringify([eventId, allocations])).digest('hex');
    try {
      const event = await catalog.configureProgrammeTickets(existing.event.tenantId, eventId, allocations, existing, {
        actorId: actor, reason, idempotencyKey: `programme-stock:${fingerprint}`,
      });
      const persisted = await inventory.getProgrammeTicketCapacities(event);
      if (!allocations.every(allocation => persisted.get(allocation.offerId) === allocation.capacity)) {
        throw new Error('Inventarul scris nu a putut fi confirmat.');
      }
      updated++;
    } catch (error) {
      throw new Error(`Publicarea s-a oprit la ${eventId} după ${updated} evenimente verificate.`, { cause: error });
    }
  }
  console.log(`Alocări publicate și verificate pentru ${updated} evenimente.`);
}

async function main() {
  const { values } = parseArgs({ options: {
    mode: { type: 'string' }, table: { type: 'string' }, 'inventory-table': { type: 'string' }, actor: { type: 'string' },
  } });
  const { mode, table, 'inventory-table': inventory, actor } = values;
  if ((mode !== 'plan' && mode !== 'apply') || table !== catalogueTable || inventory !== inventoryTable || !actor?.trim() ||
      process.env.AWS_PROFILE !== 'vounder-prod' || process.env.AWS_REGION !== 'eu-central-1') {
    throw new Error('Folosește make ticket-stock-plan sau make publish-ticket-stock cu profilul vounder-prod.');
  }
  await configureTicketStock({
    catalog: createDynamoCatalog({ tableName: table, inventoryTableName: inventory }),
    inventory: createDynamoInventoryReader({ tableName: inventory }), actor, mode,
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Configurarea alocărilor a eșuat.');
    if (error instanceof Error && error.cause instanceof Error) console.error(error.cause.message);
    process.exitCode = 1;
  }
}
