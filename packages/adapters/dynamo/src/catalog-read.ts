import { setTimeout as sleep } from 'node:timers/promises';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand, DynamoDBDocumentClient, GetCommand, QueryCommand,
  type BatchGetCommandInput, type QueryCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { eventFacets, searchText, type EventQuery } from '@eps/core/catalog/application/catalog';
import { normalizeGenre, type EventDetails } from '@eps/core/catalog/domain/event';
import {
  aliasKey, catalogEvent, headKey, publicScope, publicSort, publishedAliasKey, publishedKey, tenantKey,
  type CatalogHead, type CatalogIndex, type Key, type PublishedEvent, type PublicAlias,
} from './catalog-items.ts';

export type DynamoCatalogOptions = Readonly<{ tableName: string; client?: DynamoDBDocumentClient }>;

export function catalogClient() {
  return DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
}

type DateFilter = Pick<QueryCommandInput, 'KeyConditionExpression' | 'FilterExpression'>;

function publicFilter(query: EventQuery, pk: string) {
  const names: NonNullable<QueryCommandInput['ExpressionAttributeNames']> = { '#pk': 'pk' };
  const values: NonNullable<QueryCommandInput['ExpressionAttributeValues']> = { ':pk': pk };
  const filters: string[] = [];
  const queryInput: DateFilter = { KeyConditionExpression: '#pk = :pk' };
  if (query.to) {
    const bound = Date.parse(query.to) + (query.to.length === 10 ? 86_399_999 : 0);
    names['#sk'] = 'sk';
    values[':to'] = `START#${new Date(bound).toISOString()}#\uffff`;
    queryInput.KeyConditionExpression += ' AND #sk <= :to';
  }
  if (query.from) {
    names['#end'] = 'endsAt';
    values[':from'] = Date.parse(query.from);
    filters.push('#end >= :from');
  }
  if (query.type) {
    names['#type'] = 'eventType';
    values[':type'] = query.type;
    filters.push('#type = :type');
  }
  if (query.city) {
    names['#city'] = 'city';
    values[':city'] = searchText(query.city);
    filters.push('#city = :city');
  }
  if (query.genre) {
    names['#genres'] = 'genres';
    values[':genre'] = normalizeGenre(query.genre);
    filters.push('contains(#genres, :genre)');
  }
  if (query.q) {
    names['#search'] = 'search';
    values[':search'] = searchText(query.q);
    filters.push('contains(#search, :search)');
  }
  return {
    ...queryInput,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    ...(filters.length ? { FilterExpression: filters.join(' AND ') } : {}),
  };
}

function limitFor(requestLimit: number | undefined) {
  const limit = requestLimit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError('Catalog page limit must be between 1 and 50');
  return limit;
}

export function createCatalogQueries({ tableName, client }: { tableName: string; client: DynamoDBDocumentClient }) {
  async function read<T>(key: Key): Promise<T | undefined> {
    const { Item } = await client.send(new GetCommand({
      TableName: tableName, Key: key, ConsistentRead: true,
    }));
    return Item as T | undefined;
  }

  async function readHead(eventId: string) {
    const head = await read<CatalogHead>(headKey(eventId));
    return head?.kind === 'EVENT' ? head : undefined;
  }

  async function inspectEvent(reference: string): Promise<{ state: CatalogHead['state']; event: EventDetails; revision: number } | undefined> {
    let head = await readHead(reference);
    if (!head) {
      const alias = await read<Key & { kind: 'ALIAS'; eventId: string }>(aliasKey(reference));
      if (alias?.kind === 'ALIAS') head = await readHead(alias.eventId);
    }
    if (head) return { state: head.state, event: catalogEvent(head), revision: head.revision };
  }

  async function readPublished(eventId: string) {
    const published = await read<PublishedEvent>(publishedKey(eventId));
    return published?.kind === 'PUBLISHED' ? published.event : undefined;
  }

  async function findPublished(idOrSlug: string): Promise<EventDetails | undefined> {
    const published = await readPublished(idOrSlug);
    if (published) return published;
    const alias = await read<PublicAlias>(publishedAliasKey(idOrSlug));
    return alias?.kind === 'PUBLIC_ALIAS' ? readPublished(alias.eventId) : undefined;
  }

  async function batch<T extends Key>(keys: Key[]): Promise<Map<string, T>> {
    const items = new Map<string, T>();
    if (!keys.length) return items;
    let pending: NonNullable<BatchGetCommandInput['RequestItems']> = {
      [tableName]: { Keys: keys, ConsistentRead: true },
    };
    for (let attempt = 0; ; attempt++) {
      const result = await client.send(new BatchGetCommand({ RequestItems: pending }));
      for (const item of (result.Responses?.[tableName] ?? []) as T[]) items.set(item.pk, item);
      if (!result.UnprocessedKeys?.[tableName]?.Keys?.length) return items;
      if (attempt >= 4) throw new Error('Catalog read exceeded retry budget');
      pending = result.UnprocessedKeys;
      await sleep(15 * 2 ** attempt + Math.floor(Math.random() * 15));
    }
  }

  async function pageKeys(
    select: Omit<QueryCommandInput, 'TableName'>, after: Key | undefined, limit: number, kind: CatalogIndex['kind'],
  ) {
    const eventIds: string[] = [];
    let next: QueryCommandInput['ExclusiveStartKey'] = after;
    do {
      const page = await client.send(new QueryCommand({
        ...select, TableName: tableName, ConsistentRead: true, ExclusiveStartKey: next,
        Limit: Math.max(25, limit + 1 - eventIds.length),
      }));
      for (const item of (page.Items ?? []) as CatalogIndex[]) {
        if (item.kind === kind) eventIds.push(item.eventId);
      }
      next = page.LastEvaluatedKey;
    } while (next && eventIds.length <= limit);
    return {
      eventIds: eventIds.slice(0, limit),
      ...(eventIds.length > limit ? { nextCursor: eventIds[limit - 1] } : {}),
    };
  }

  return {
    findPublished,
    readHead,
    inspectEvent,
    async getFacets(type?: EventDetails['type']) {
      const events: Pick<EventDetails, 'type' | 'genres'>[] = [];
      let next: QueryCommandInput['ExclusiveStartKey'];
      do {
        const page = await client.send(new QueryCommand({
          TableName: tableName, KeyConditionExpression: '#pk = :pk',
          ProjectionExpression: '#type, #genres',
          ExpressionAttributeNames: { '#pk': 'pk', '#type': 'eventType', '#genres': 'genres' },
          ExpressionAttributeValues: { ':pk': publicScope({}) },
          ExclusiveStartKey: next, ConsistentRead: true,
        }));
        for (const item of page.Items ?? []) events.push({ type: item.eventType, genres: item.genres ?? [] });
        next = page.LastEvaluatedKey;
      } while (next);
      return eventFacets(events, type);
    },
    async listPublished(query: EventQuery = {}): Promise<{ items: EventDetails[]; nextCursor?: string }> {
      const pk = publicScope(query);
      const cursor = query.cursor ? await readPublished(query.cursor) : undefined;
      if (query.cursor && !cursor) return { items: [] };
      const { eventIds, nextCursor } = await pageKeys(
        publicFilter(query, pk), cursor ? { pk, sk: publicSort(cursor) } : undefined, limitFor(query.limit), 'PUBLIC',
      );
      const keys = eventIds.map(publishedKey);
      const events = await batch<PublishedEvent>(keys);
      return {
        items: keys.flatMap(key => {
          const row = events.get(key.pk);
          return row?.kind === 'PUBLISHED' ? [row.event] : [];
        }),
        ...(nextCursor ? { nextCursor } : {}),
      };
    },
    async listTenant(tenantId: string, page: { cursor?: string; limit?: number } = {}): Promise<{
      items: EventDetails[]; nextCursor?: string;
    }> {
      if (page.cursor && (await readHead(page.cursor))?.tenantId !== tenantId) return { items: [] };
      const pk = tenantKey(tenantId, '').pk;
      const { eventIds, nextCursor } = await pageKeys({
        KeyConditionExpression: '#pk = :pk', ExpressionAttributeNames: { '#pk': 'pk' },
        ExpressionAttributeValues: { ':pk': pk },
      }, page.cursor ? tenantKey(tenantId, page.cursor) : undefined, limitFor(page.limit), 'TENANT');
      const keys = eventIds.map(headKey);
      const events = await batch<CatalogHead>(keys);
      return {
        items: keys.flatMap(key => {
          const row = events.get(key.pk);
          return row?.kind === 'EVENT' && row.tenantId === tenantId ? [catalogEvent(row)] : [];
        }),
        ...(nextCursor ? { nextCursor } : {}),
      };
    },
  };
}

export function createDynamoCatalogReader({ tableName, client = catalogClient() }: DynamoCatalogOptions) {
  if (!tableName.trim()) throw new Error('A DynamoDB catalog table is required');
  const { listPublished, findPublished, getFacets } = createCatalogQueries({ tableName, client });
  return { listPublished, findPublished, getFacets };
}
