import { GetCommand, QueryCommand, type DynamoDBDocumentClient, type PutCommandInput } from '@aws-sdk/lib-dynamodb';
import type { AdmissionEntry, AdmissionStore, AdmissionWrite, WaitingCandidate, WaitingEntry } from '@eps/core/admission/application/persistent-admission';
import { publishedKey } from './catalog-items.ts';
import { catalogClient } from './catalog-read.ts';
import { commitReservationWrite, createDynamoReservationStore, holdKey, permitKey } from './reservations.ts';

const absent = { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };
const padded = (time: number) => String(time).padStart(16, '0');
const waitingShard = (eventId: string, saleId: string) => `WAIT#${eventId}#${saleId}`;
const waitingSort = (entry: WaitingEntry) => `${padded(entry.joinedAt)}#${entry.sessionId}`;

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
}): AdmissionStore {
  if (!waitingIndexName.trim()) throw new Error('A DynamoDB waiting index is required');
  const { readSale, readStock, readReservation } = createDynamoReservationStore({ catalogTableName, commerceTableName, client });

  return {
    readSale, readStock, readReservation,
    async readEntry({ eventId, saleId, sessionId }) {
      const { Item } = await client.send(new GetCommand({
        TableName: commerceTableName, Key: permitKey(eventId, saleId, sessionId), ConsistentRead: true,
      }));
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
    async findWaiting(eventId, saleId) {
      const { Items = [] } = await client.send(new QueryCommand({
        TableName: commerceTableName, IndexName: waitingIndexName, Limit: 25,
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
    writeEntry({ entry, previous, previousHoldState, revision, tenantId, now, tickWindow }: AdmissionWrite) {
      const { eventId, saleId, sessionId } = entry;
      const Item = { ...permitKey(eventId, saleId, sessionId), ...entry, ...(entry.kind === 'QUEUE_ENTRY' ? {
        waitingShard: waitingShard(eventId, saleId), waitingSort: waitingSort(entry),
      } : {}) };
      const released = previous?.kind === 'PERMIT' && previous.consumedAt !== undefined ? previous.reservationId : undefined;
      return commitReservationWrite(client, [
        { ConditionCheck: {
          TableName: catalogTableName, Key: publishedKey(eventId),
          ConditionExpression: '#kind = :published AND #revision = :revision AND #event.#tenant = :tenant AND #event.#sale = :sale',
          ExpressionAttributeNames: { '#kind': 'kind', '#revision': 'revision', '#event': 'event', '#tenant': 'tenantId', '#sale': 'saleId' },
          ExpressionAttributeValues: { ':published': 'PUBLISHED', ':revision': revision, ':tenant': tenantId, ':sale': saleId },
        } },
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
          Item: { pk: `TICK#${eventId}#${saleId}`, sk: `WINDOW#${padded(tickWindow)}`, kind: 'ADMISSION_TICK', ttlAt: tickWindow / 1000 + 86_400 },
          ...absent,
        } }]),
      ]);
    },
  };
}
