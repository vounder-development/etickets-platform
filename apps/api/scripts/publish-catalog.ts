import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { routes } from '@eps/contracts/http';
import { isPublishable, type EventDetails } from '@eps/core/catalog/domain/event';
import { canAddPublishedImage, createDynamoCatalog, isOfficialCatalogSource, type CatalogMutation } from '@eps/dynamo/catalog';

type Mode = 'plan' | 'apply';
type ImportedEvent = { event: EventDetails; reason: string };
type PlannedEvent = ImportedEvent & (
  { action: 'CREATE' | 'RESUME' | 'SKIP' }
  | { action: 'ADD_IMAGE'; expected: { event: EventDetails; revision: number } }
);
type Publisher = Pick<ReturnType<typeof createDynamoCatalog>, 'inspectEvent' | 'saveDraft' | 'publishDraft' | 'revisePublishedImage'>;

function officialSource(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error('Lipsește URL-ul oficial.');
  if (!isOfficialCatalogSource(value)) {
    throw new Error('Sursa trebuie să fie un URL HTTPS de pe un domeniu oficial aprobat.');
  }
  return new URL(value);
}

function importedEvent(input: unknown, now: number): ImportedEvent {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Se așteaptă un obiect.');
  const { tenantId, ...record } = input as Record<string, unknown>;
  if (typeof tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(tenantId)) {
    throw new Error('Identificatorul tenantului este invalid.');
  }
  if (record.saleState !== 'CLOSED' || !Array.isArray(record.offers) || record.offers.length !== 0) {
    throw new Error('Importul acceptă doar evenimente informative, cu vânzarea EPS închisă și fără oferte.');
  }
  const source = officialSource(record.officialUrl);
  const reason = `Import informativ din sursa oficială ${source.origin}${source.pathname}`.slice(0, 250);
  const parsed = routes.draft.body.safeParse({ ...record, reason });
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => `${issue.path.join('.') || 'eveniment'}: ${issue.message}`);
    throw new Error(issues.join(', '));
  }
  const { reason: validatedReason, ...fields } = parsed.data;
  const event: EventDetails = { ...fields, tenantId };
  if (!isPublishable(event) || Date.parse(event.startAt) <= now) {
    throw new Error('Evenimentul trebuie să aibă un interval valid și să înceapă în viitor.');
  }
  return { event, reason: validatedReason };
}

function validateManifest(input: unknown, now: number) {
  if (!Array.isArray(input) || input.length === 0) throw new Error('Fișierul trebuie să conțină o listă de evenimente.');
  const rows: ImportedEvent[] = [];
  const conflicts: string[] = [];
  const seen = new Map<string, number>();
  for (const [index, inputRow] of input.entries()) {
    const rowNumber = index + 1;
    try {
      const row = importedEvent(inputRow, now);
      for (const reference of new Set([row.event.eventId, row.event.slug])) {
        const previous = seen.get(reference);
        if (previous) conflicts.push(`Rândurile ${previous} și ${rowNumber} folosesc aceeași referință ${reference}.`);
        else seen.set(reference, rowNumber);
      }
      rows.push(row);
    } catch (failure) {
      conflicts.push(`Rândul ${rowNumber} — ${failure instanceof Error ? failure.message : 'date invalide'}`);
    }
  }
  if (conflicts.length) throw new Error(`Import invalid (${conflicts.length})\n${conflicts.join('\n')}`);
  return rows;
}

async function planImport(rows: ImportedEvent[], catalog: Publisher) {
  const plan: PlannedEvent[] = [];
  const conflicts: string[] = [];
  for (const row of rows) {
    const references = [...new Set([row.event.eventId, row.event.slug])];
    const existing = await Promise.all(references.map(reference => catalog.inspectEvent(reference)));
    if (existing.every(result => result === undefined)) {
      plan.push({ ...row, action: 'CREATE' });
      continue;
    }
    const [previous] = existing;
    if (previous && existing.every(result => isDeepStrictEqual(result, previous))) {
      if (isDeepStrictEqual(previous.event, row.event)) {
        plan.push({ ...row, action: previous.state === 'PUBLISHED' ? 'SKIP' : 'RESUME' });
        continue;
      }
      if (previous.state === 'PUBLISHED' && canAddPublishedImage(previous.event, row.event.image)
        && isDeepStrictEqual({ ...previous.event, image: row.event.image }, row.event)) {
        plan.push({ ...row, action: 'ADD_IMAGE', expected: { event: previous.event, revision: previous.revision } });
        continue;
      }
    }
    conflicts.push(`${row.event.eventId} (${row.event.slug}) are deja o referință sau o versiune diferită în catalog.`);
  }
  if (conflicts.length) throw new Error(`Conflicte în catalog (${conflicts.length})\n${conflicts.join('\n')}`);
  return plan;
}

export async function publishCatalog(
  input: unknown, { catalog, actorId, mode, now = Date.now(), log = console.log }: {
    catalog: Publisher; actorId: string; mode: Mode; now?: number; log?: (line: string) => void;
  },
) {
  const plan = await planImport(validateManifest(input, now), catalog);
  const counts = { CREATE: 0, RESUME: 0, SKIP: 0, ADD_IMAGE: 0 };
  for (const { action } of plan) counts[action]++;
  log(`Catalog ${mode} · total ${plan.length} · noi ${counts.CREATE} · drafturi ${counts.RESUME} · deja publicate ${counts.SKIP} · imagini noi ${counts.ADD_IMAGE}`);
  if (mode !== 'apply') return counts;

  let published = 0;
  let revised = 0;
  for (const row of plan) {
    const { action, event, reason } = row;
    if (action === 'SKIP') continue;
    const digest = createHash('sha256').update(JSON.stringify({ event, reason })).digest('hex');
    const metadata = (step: 'draft' | 'publish' | 'image'): CatalogMutation => ({
      actorId, reason, idempotencyKey: `catalog-import:${step}:${digest}`,
    });
    try {
      if (action === 'ADD_IMAGE') {
        await catalog.revisePublishedImage(row.expected, event.image, metadata('image'));
        revised++;
        continue;
      }
      if (action === 'CREATE') await catalog.saveDraft(event, metadata('draft'), { createOnly: true });
      await catalog.publishDraft(event.tenantId, event.eventId, metadata('publish'), event);
      published++;
    } catch (failure) {
      const reason = failure instanceof Error ? failure.message : 'eroare necunoscută';
      throw new Error(`Importul s-a oprit la ${event.eventId} după ${published} publicări și ${revised} imagini adăugate. ${reason}`);
    }
  }
  log(`Evenimente publicate · ${published} · imagini adăugate · ${revised}`);
  return counts;
}

async function main() {
  const { values } = parseArgs({ options: {
    input: { type: 'string' }, table: { type: 'string' }, actor: { type: 'string' }, mode: { type: 'string' },
  } });
  const { input, table, actor, mode } = values;
  if (!input || !table || !/^[A-Za-z0-9_.-]{3,255}$/.test(table) || !actor?.trim() || (mode !== 'plan' && mode !== 'apply')) {
    throw new Error('Utilizare: publish-catalog --input <fișier> --table <tabel> --actor <actor> --mode plan|apply');
  }
  if (process.env.AWS_PROFILE !== 'vounder-prod' || process.env.AWS_REGION !== 'eu-central-1') {
    throw new Error('Importul se execută prin Make cu profilul SSO vounder-prod în eu-central-1.');
  }
  const manifest: unknown = JSON.parse(await readFile(input, 'utf8'));
  await publishCatalog(manifest, { catalog: createDynamoCatalog({ tableName: table }), actorId: actor, mode });
}

if (import.meta.main) {
  try {
    await main();
  } catch (failure) {
    console.error(failure instanceof Error ? failure.message : 'Importul catalogului a eșuat.');
    process.exitCode = 1;
  }
}
