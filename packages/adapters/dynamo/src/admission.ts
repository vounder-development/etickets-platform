import { GetCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient, type PutCommandInput } from '@aws-sdk/lib-dynamodb';
import type { AdmissionEntry, AdmissionStore, AdmissionWrite, BatchProgress, WaitingCandidate, WaitingEntry } from '@eps/core/admission/application/persistent-admission';
import type { QueueControl, QueueControlStore, QueueScope } from '@eps/core/admission/application/queue-control';
import { admissionTickWindowMs, type AdmissionBatch } from '@eps/core/admission/domain/queue';
import type { AdmissionHealth } from '@eps/core/admission/domain/rate';
import { publishedKey, type Key } from './catalog-items.ts';
import { catalogClient } from './catalog-read.ts';
import { commitReservationWrite, createDynamoReservationStore, holdKey, permitKey } from './reservations.ts';

const absent = { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };
const padded = (time: number) => String(time).padStart(16, '0');
const waitingShard = (eventId: string, saleId: string) => `WAIT#${eventId}#${saleId}`;
const waitingSort = (entry: WaitingEntry) => `${padded(entry.joinedAt)}#${entry.sessionId}`;
const controlKey = ({ eventId, saleId }: QueueScope): Key => ({ pk: `ADMISSION#${eventId}#${saleId}`, sk: 'CONTROL' });
const progressKey = (scope: QueueScope): Key => ({ ...controlKey(scope), sk: 'PROGRESS' });
const tickPartition = ({ eventId, saleId }: QueueScope) => `TICK#${eventId}#${saleId}`;
const tickSort = (window: number) => `WINDOW#${padded(window)}`;
const operatorKey = (operatorId: string, eventId: string): Key => ({ pk: `SALES_OPERATOR#${operatorId}`, sk: `EVENT#${eventId}` });
const changeKey = (key: QueueScope & { operatorId: string; requestKey: string }): Key => ({
  pk: controlKey(key).pk, sk: `CHANGE#${key.operatorId}#${key.requestKey}`,
});

function controlVersion(version: number) {
  return version === 0 ? absent : {
    ConditionExpression: '#version = :version', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': version },
  };
}

function publishedSale(TableName: string, { eventId, saleId }: QueueScope, { revision, tenantId }: { revision: number; tenantId: string }) {
  return {
    TableName, Key: publishedKey(eventId),
    ConditionExpression: '#kind = :published AND #revision = :revision AND #event.#tenant = :tenant AND #event.#sale = :sale',
    ExpressionAttributeNames: { '#kind': 'kind', '#revision': 'revision', '#event': 'event', '#tenant': 'tenantId', '#sale': 'saleId' },
    ExpressionAttributeValues: { ':published': 'PUBLISHED', ':revision': revision, ':tenant': tenantId, ':sale': saleId },
  };
}

function previousGuard(previous: AdmissionEntry | undefined, now: number): Pick<PutCommandInput,
  'ConditionExpression' | 'ExpressionAttributeNames' | 'ExpressionAttributeValues'> {
  if (!previous) return absent;
  if (previous.kind === 'QUEUE_ENTRY') return {
    ConditionExpression: '#kind = :kind AND #entry = :entry AND #joinedAt = :joinedAt',
    ExpressionAttributeNames: { '#kind': 'kind', '#entry': 'entryId', '#joinedAt': 'joinedAt' },
    ExpressionAttributeValues: { ':kind': previous.kind, ':entry': previous.entryId, ':joinedAt': previous.joinedAt },
  };
  if (previous.consumedAt !== undefined && previous.reservationId) return {
    ConditionExpression: '#kind = :kind AND #permit = :permit AND #expires = :expires AND #consumed = :consumed AND #hold = :hold',
    ExpressionAttributeNames: { '#kind': 'kind', '#permit': 'permitId', '#expires': 'expiresAt', '#consumed': 'consumedAt', '#hold': 'reservationId' },
    ExpressionAttributeValues: {
      ':kind': previous.kind, ':permit': previous.permitId, ':expires': previous.expiresAt,
      ':consumed': previous.consumedAt, ':hold': previous.reservationId,
    },
  };
  return {
    ConditionExpression: '#kind = :kind AND #permit = :permit AND #expires = :expires AND #expires <= :now'
      + ' AND attribute_not_exists(#consumed) AND attribute_not_exists(#hold)',
    ExpressionAttributeNames: { '#kind': 'kind', '#permit': 'permitId', '#expires': 'expiresAt', '#consumed': 'consumedAt', '#hold': 'reservationId' },
    ExpressionAttributeValues: { ':kind': previous.kind, ':permit': previous.permitId, ':expires': previous.expiresAt, ':now': now },
  };
}

export function createDynamoAdmissionStore({ catalogTableName, commerceTableName, waitingIndexName, client = catalogClient() }: {
  catalogTableName: string; commerceTableName: string; waitingIndexName: string; client?: DynamoDBDocumentClient;
}): AdmissionStore & QueueControlStore {
  if (!waitingIndexName.trim()) throw new Error('A DynamoDB waiting index is required');
  const { readSale, readStock, readReservation } = createDynamoReservationStore({ catalogTableName, commerceTableName, client });
  const read = async (Key: Key) => (await client.send(new GetCommand({ TableName: commerceTableName, Key, ConsistentRead: true }))).Item;

  return {
    readSale, readStock, readReservation,
    async eventIds(operatorId) {
      const eventIds: string[] = [];
      let cursor: Record<string, unknown> | undefined;
      do {
        const page = await client.send(new QueryCommand({
          TableName: commerceTableName, ConsistentRead: true, ExclusiveStartKey: cursor,
          KeyConditionExpression: 'pk = :operator AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':operator': operatorKey(operatorId, '').pk, ':prefix': 'EVENT#' },
        }));
        for (const item of page.Items ?? []) {
          if (item.kind === 'SALES_OPERATOR' && typeof item.sk === 'string') eventIds.push(item.sk.slice('EVENT#'.length));
        }
        cursor = page.LastEvaluatedKey;
      } while (cursor);
      return eventIds;
    },
    async readControl(scope) {
      const item = await read(controlKey(scope));
      if (item?.kind !== 'QUEUE_CONTROL') return;
      const { paused, version, updatedAt, reason } = item as QueueControl;
      return { paused, version, updatedAt, reason };
    },
    async readProgress(scope) {
      const item = await read(progressKey(scope));
      if (item?.kind === 'QUEUE_PROGRESS') return item.progress as BatchProgress;
    },
    async findAdmissionBatches(scope, from, through) {
      const firstWindow = Math.max(0, Math.floor(from / admissionTickWindowMs) * admissionTickWindowMs);
      const { Items = [] } = await client.send(new QueryCommand({
        TableName: commerceTableName, ConsistentRead: true,
        KeyConditionExpression: '#pk = :pk AND #sk BETWEEN :first AND :last',
        ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
        ExpressionAttributeValues: { ':pk': tickPartition(scope), ':first': tickSort(firstWindow), ':last': tickSort(through) },
      }));
      return Items.flatMap((item): AdmissionBatch[] => {
        const key = typeof item.sk === 'string' ? /^WINDOW#(\d{16})$/u.exec(item.sk) : undefined;
        if ((item.kind !== 'ADMISSION_TICK' && item.kind !== 'ADMISSION_BATCH') || !key) return [];
        // Tick rows created before the issue timestamp was added retain their minute window.
        const issuedAt = Number.isSafeInteger(item.issuedAt) ? Number(item.issuedAt) : Number(key[1]);
        const permits = item.kind === 'ADMISSION_TICK' ? 1 : Number(item.permits);
        return issuedAt > from && issuedAt <= through && Number.isSafeInteger(permits) && permits > 0 ? [{ issuedAt, permits }] : [];
      });
    },
    async readChange(key) {
      const item = await read(changeKey(key));
      if (item?.kind === 'QUEUE_CONTROL_CHANGE') return item.change;
    },
    writeChange(key, change, sale) {
      return commitReservationWrite(client, [
        { ConditionCheck: publishedSale(catalogTableName, key, sale) },
        { ConditionCheck: {
          TableName: commerceTableName, Key: operatorKey(key.operatorId, key.eventId), ConditionExpression: '#kind = :operator',
          ExpressionAttributeNames: { '#kind': 'kind' }, ExpressionAttributeValues: { ':operator': 'SALES_OPERATOR' },
        } },
        { Put: { TableName: commerceTableName, Item: { ...controlKey(key), kind: 'QUEUE_CONTROL', ...change.result },
          ...controlVersion(change.input.version) } },
        { Put: { TableName: commerceTableName, Item: { ...changeKey(key), kind: 'QUEUE_CONTROL_CHANGE', change,
          eventId: key.eventId, saleId: key.saleId, tenantId: sale.tenantId, operatorId: key.operatorId }, ...absent } },
      ]);
    },
    async readEntry({ eventId, saleId, sessionId }) {
      const Item = await read(permitKey(eventId, saleId, sessionId));
      if (!Item || Item.eventId !== eventId || Item.saleId !== saleId || Item.sessionId !== sessionId) return undefined;
      const scope = { eventId, saleId, sessionId };
      if (Item.kind === 'QUEUE_ENTRY' && Number.isSafeInteger(Item.joinedAt) && typeof Item.entryId === 'string') {
        return { ...scope, kind: Item.kind, joinedAt: Item.joinedAt, entryId: Item.entryId };
      }
      if (Item.kind === 'PERMIT' && Number.isSafeInteger(Item.expiresAt) && typeof Item.permitId === 'string') {
        const { permitId, expiresAt, consumedAt, reservationId } = Item;
        return { ...scope, kind: Item.kind, permitId, expiresAt, ...(consumedAt === undefined ? {} : { consumedAt }),
          ...(reservationId === undefined ? {} : { reservationId }) };
      }
    },
    async findWaiting(eventId, saleId, limit = 25) {
      const { Items = [] } = await client.send(new QueryCommand({
        TableName: commerceTableName, IndexName: waitingIndexName, Limit: limit,
        KeyConditionExpression: '#shard = :shard', ExpressionAttributeNames: { '#shard': 'waitingShard' },
        ExpressionAttributeValues: { ':shard': waitingShard(eventId, saleId) },
      }));
      const prefix = `PERMIT#${eventId}#${saleId}#`;
      return Items.flatMap((item): WaitingCandidate[] => {
        if (item.sk !== 'CURRENT' || typeof item.pk !== 'string' || !item.pk.startsWith(prefix) || typeof item.waitingSort !== 'string') return [];
        const sessionId = item.pk.slice(prefix.length);
        const match = /^(\d{16})#([A-Za-z0-9_-]{1,128})$/u.exec(item.waitingSort);
        return match && match[2] === sessionId && Number.isSafeInteger(Number(match[1])) ? [{ sessionId, joinedAt: Number(match[1]) }] : [];
      });
    },
    writeBatch({ sale, revision, controlVersion: expectedControl, previous, progress, now, admissions }) {
      return commitReservationWrite(client, [
        { ConditionCheck: publishedSale(catalogTableName, sale, { revision, tenantId: sale.tenantId }) },
        { ConditionCheck: { TableName: commerceTableName, Key: controlKey(sale), ...controlVersion(expectedControl) } },
        { Put: { TableName: commerceTableName, Item: { ...progressKey(sale), kind: 'QUEUE_PROGRESS', progress },
          ...(previous ? { ConditionExpression: '#progress.#window = :window',
            ExpressionAttributeNames: { '#progress': 'progress', '#window': 'window' }, ExpressionAttributeValues: { ':window': previous.window } } : absent) } },
        ...admissions.map(({ entry, previous }) => ({ Put: { TableName: commerceTableName,
          Item: { ...permitKey(entry.eventId, entry.saleId, entry.sessionId), ...entry }, ...previousGuard(previous, now) } })),
        ...(admissions.length ? [{ Put: { TableName: commerceTableName, Item: {
          pk: tickPartition(sale), sk: tickSort(progress.window), kind: 'ADMISSION_BATCH', permits: admissions.length,
          issuedAt: now, ttlAt: Math.floor(now / 1000) + 86_400,
        }, ...absent } }] : []),
      ]);
    },
    writeEntry({ entry, previous, previousHoldState, revision, tenantId, now, tickWindow, controlVersion: expectedControl }: AdmissionWrite) {
      const { eventId, saleId, sessionId } = entry;
      const Item = { ...permitKey(eventId, saleId, sessionId), ...entry, ...(entry.kind === 'QUEUE_ENTRY' ? {
        waitingShard: waitingShard(eventId, saleId), waitingSort: waitingSort(entry),
      } : {}) };
      const released = previous?.kind === 'PERMIT' && previous.consumedAt !== undefined ? previous.reservationId : undefined;
      return commitReservationWrite(client, [
        { ConditionCheck: publishedSale(catalogTableName, entry, { revision, tenantId }) },
        ...(expectedControl === undefined ? [] : [{ ConditionCheck: {
          TableName: commerceTableName, Key: controlKey(entry), ...controlVersion(expectedControl),
        } }]),
        { Put: { TableName: commerceTableName, Item, ...previousGuard(previous, now) } },
        ...(released ? [{ ConditionCheck: {
          TableName: commerceTableName, Key: holdKey(released),
          ConditionExpression: '#kind = :kind AND #hold.#state = :state AND #hold.#id = :id AND #hold.#tenant = :tenant'
            + ' AND #hold.#event = :event AND #hold.#sale = :sale AND #hold.#session = :session',
          ExpressionAttributeNames: {
            '#kind': 'kind', '#hold': 'reservation', '#state': 'state', '#id': 'id', '#tenant': 'tenantId',
            '#event': 'eventId', '#sale': 'saleId', '#session': 'sessionId',
          },
          ExpressionAttributeValues: {
            ':kind': 'HOLD', ':state': previousHoldState ?? 'RELEASED', ':id': released, ':tenant': tenantId,
            ':event': eventId, ':sale': saleId, ':session': sessionId,
          },
        } }] : []),
        ...(tickWindow === undefined ? [] : [{ Put: {
          TableName: commerceTableName,
          Item: { pk: tickPartition(entry), sk: tickSort(tickWindow), kind: 'ADMISSION_TICK', issuedAt: now, ttlAt: tickWindow / 1000 + 86_400 },
          ...absent,
        } }]),
      ]);
    },
  };
}

const healthPartition = 'ADMISSION_HEALTH#CHECKOUT';

export function createDynamoAdmissionHealth({ tableName, indexName, client = catalogClient() }: {
  tableName: string; indexName: string; client?: DynamoDBDocumentClient;
}) {
  return {
    async record(checkout: { correlationId: string; at: number; latencyMs: number; failed: boolean }) {
      await client.send(new PutCommand({ TableName: tableName, Item: {
        pk: healthPartition, sk: `${padded(checkout.at)}#${checkout.correlationId}`, kind: 'CHECKOUT_SAMPLE',
        latencyMs: checkout.latencyMs, failed: checkout.failed, ttlAt: Math.floor(checkout.at / 1000) + 3600,
      } }));
    },
    async read(now: number): Promise<AdmissionHealth> {
      const since = Math.max(0, now - 30_000);
      const [samples, ...pressure] = await Promise.all([
        client.send(new QueryCommand({ TableName: tableName, ConsistentRead: true, Limit: 400, ScanIndexForward: false,
          KeyConditionExpression: 'pk = :key AND sk >= :since',
          ExpressionAttributeValues: { ':key': healthPartition, ':since': padded(since) },
        })),
        ...['WORK#AMBIGUOUS', 'WORK#PAYMENT'].map(shard => client.send(new QueryCommand({ TableName: tableName, IndexName: indexName, Limit: 50,
          KeyConditionExpression: 'holdShard = :shard AND holdDueAt <= :due',
          ExpressionAttributeValues: { ':shard': shard, ':due': shard === 'WORK#PAYMENT' ? now - 65_000 : now - 15_000 },
        }))),
      ]);
      const recent = (samples.Items ?? []).filter(row => row.kind === 'CHECKOUT_SAMPLE' && Number.isFinite(row.latencyMs));
      const latencies = recent.map(row => Number(row.latencyMs)).sort((a, b) => a - b);
      const pending = pressure.flatMap(page => page.Items ?? []).filter(row => Number.isSafeInteger(row.holdDueAt));
      return { observedAt: now, checkoutErrorRate: recent.filter(row => row.failed === true).length / Math.max(1, recent.length),
        checkoutP95Ms: latencies[Math.ceil(latencies.length * .95) - 1] ?? 0,
        unclearOrders: pending.length, oldestUnclearMs: pending.reduce((age, row) => Math.max(age, now - Number(row.holdDueAt)), 0) };
    },
  };
}
