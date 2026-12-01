import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { isPublishable, validProgrammeTicketAllocations, type EventDetails, type Offer, type ProgrammeTicketAllocation } from '@eps/core/catalog/domain/event';
import {
  aliasKey, catalogEvent, headKey, publicProjection, publishedAliasKey, publishedEvent, releaseKey, tenantKey,
  type CatalogHead, type Key, type Repeat,
} from './catalog-items.ts';
import { inventoryItem, inventoryKey, programmeInventoryItem } from './inventory.ts';
import { readReservationStock, reservationStockCondition } from './reservations.ts';

export type CatalogMutation = Readonly<{ actorId: string; reason: string; idempotencyKey: string }>;
export type PrototypeOfferPrice = Readonly<{ offerId: string; unitPriceMinor: number }>;

type CatalogFailure = 'NOT_FOUND' | 'EVENT_CONFLICT' | 'INVALID_EVENT' | 'INVALID_SALE_STATE' | 'IDEMPOTENCY_CONFLICT'
  | 'INVENTORY_NOT_CONFIGURED' | 'INVENTORY_HELD' | 'INVALID_PRICES';

export class DynamoCatalogError extends Error {
  readonly code: CatalogFailure;

  constructor(code: CatalogFailure) {
    super(code);
    this.code = code;
    this.name = 'DynamoCatalogError';
  }
}

type Write = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Put = NonNullable<Write['Put']>;
type MutationPlan = { writes: Write[]; result: EventDetails; revision: number };
type CatalogSnapshot = { event: EventDetails; revision: number };
type PrototypeMutation = 'REPRICE_PROTOTYPE' | 'WITHDRAW_PROTOTYPE_SALE';
type MutationOperation = 'SAVE_DRAFT' | 'PUBLISH' | 'PAUSE' | 'RESUME' | 'ADD_IMAGE' | 'CONFIGURE_PROGRAMME_TICKETS' | PrototypeMutation;
type WriterOptions = {
  tableName: string;
  inventoryTableName?: string;
  client: DynamoDBDocumentClient;
  readHead: (eventId: string) => Promise<CatalogHead | undefined>;
  now: () => number;
};

const IDEMPOTENCY_SECONDS = 7 * 24 * 60 * 60;
const MAX_PUBLISHED_OFFERS = 25;
const MAX_TOTAL_MINOR = 10_000_000;
const prototypeTenantId = 'eps-purchase-demo';
const centerStageVenue = 'Nibiru Center Stage, Promenada Nibiru';
const officialHosts = new Set(['nibiru.net', 'www.nibiru.net', 'beach-please.ro', 'www.beach-please.ro']);
const catalogImage = /^\/assets\/[\w-]+(?:\.[\w-]+)*\.webp$/u;

export function isOfficialCatalogSource(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && officialHosts.has(url.hostname) && !url.port && !url.username && !url.password;
}

export function canAddPublishedImage(event: EventDetails, image: string): boolean {
  return event.image === '' && isOfficialCatalogSource(event.officialUrl) && isPublishable(event)
    && image.length <= 500 && image.trim() === image && catalogImage.test(image);
}

function hash(input: unknown) {
  const payload = JSON.stringify(input, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1));
  });
  return createHash('sha256').update(payload).digest('base64url');
}

function absent(): Pick<Put, 'ConditionExpression' | 'ExpressionAttributeNames'> {
  return { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };
}

function currentRevision(item: CatalogHead): Pick<Put, 'ConditionExpression' | 'ExpressionAttributeNames' | 'ExpressionAttributeValues'> {
  return {
    ConditionExpression: '#tenant = :tenant AND #revision = :revision AND #state = :state',
    ExpressionAttributeNames: { '#tenant': 'tenantId', '#revision': 'revision', '#state': 'state' },
    ExpressionAttributeValues: { ':tenant': item.tenantId, ':revision': item.revision, ':state': item.state },
  };
}

function prototypeEvent({ event, revision }: CatalogSnapshot) {
  if (event.tenantId !== prototypeTenantId || event.officialUrl !== undefined || event.offers.length > MAX_PUBLISHED_OFFERS ||
    !Number.isSafeInteger(revision) || revision < 1 || !isPublishable(event)) throw new DynamoCatalogError('INVALID_EVENT');
  return event;
}

export function createCatalogWriter({ tableName, inventoryTableName, client, readHead, now }: WriterOptions) {
  const put = (item: Put['Item'], conditions: Partial<Put> = {}, destination = tableName): Write => ({
    Put: { TableName: destination, Item: item, ...conditions },
  });

  function initializeStock(event: EventDetails): Write[] {
    const { offers } = event;
    if (offers.length > MAX_PUBLISHED_OFFERS || offers.some(offer =>
      !Number.isSafeInteger(offer.capacity) || offer.capacity < 0 ||
      !Number.isSafeInteger(offer.version) || offer.version <= 0)) {
      throw new DynamoCatalogError('INVALID_EVENT');
    }
    if (!offers.length) return [];
    if (!inventoryTableName) throw new DynamoCatalogError('INVENTORY_NOT_CONFIGURED');
    return offers.map(offer => put(inventoryItem(event, offer), absent(), inventoryTableName));
  }

  function publishRevision(current: CatalogHead, prior: EventDetails, event: EventDetails, extraWrites: Write[] = []): MutationPlan {
    const { eventId, tenantId } = event;
    const revision = current.revision + 1;
    const { saleState: _state, resumeState: _resume, ...withoutSaleOverride } = current;
    const base = event.saleState === prior.saleState ? current : withoutSaleOverride;
    const head: CatalogHead = { ...base, event, revision, publishedVersion: revision };
    const guard = currentRevision(current);
    return {
      writes: [
        put(head, {
          ConditionExpression: `${guard.ConditionExpression} AND #event = :event`,
          ExpressionAttributeNames: { ...guard.ExpressionAttributeNames, '#event': 'event' },
          ExpressionAttributeValues: { ...guard.ExpressionAttributeValues, ':event': current.event },
        }),
        put({ ...releaseKey(eventId, revision), kind: 'RELEASE', tenantId, version: revision, event }, absent()),
        put(publishedEvent(head), {
          ConditionExpression: '#revision = :revision AND #event = :event',
          ExpressionAttributeNames: { '#revision': 'revision', '#event': 'event' },
          ExpressionAttributeValues: { ':revision': current.revision, ':event': prior },
        }),
        ...extraWrites,
      ],
      result: catalogEvent(head),
      revision,
    };
  }

  async function readOfferStock(destination: string, event: EventDetails, offer: Offer) {
    const stock = await readReservationStock(client, destination, {
      eventId: event.eventId, offerId: offer.offerId, offerVersion: offer.version,
    });
    if (!stock || stock.tenantId !== event.tenantId || stock.capacity !== offer.capacity) throw new DynamoCatalogError('EVENT_CONFLICT');
    if (stock.held > 0) throw new DynamoCatalogError('INVENTORY_HELD');
    return stock;
  }

  async function revisePrototypeSale(
    expected: CatalogSnapshot, updated: EventDetails, affected: readonly Offer[], operation: PrototypeMutation, mutation: CatalogMutation,
  ) {
    const { event, revision } = expected;
    const { eventId, tenantId } = event;
    const destination = inventoryTableName;
    if (!destination) throw new DynamoCatalogError('INVENTORY_NOT_CONFIGURED');
    try {
      return await mutate(tenantId, eventId, operation, mutation, { expected, updated }, async () => {
        const current = await tenantHead(tenantId, eventId);
        const prior = catalogEvent(current);
        if (current.state !== 'PUBLISHED' || current.revision !== revision || hash(prior) !== hash(event)) throw new DynamoCatalogError('EVENT_CONFLICT');
        const stockWrites = await Promise.all(affected.map(async offer => {
          const stock = await readOfferStock(destination, prior, offer);
          const writes: Write[] = [{ ConditionCheck: {
            TableName: destination, Key: inventoryKey(eventId, offer.offerId, offer.version), ...reservationStockCondition(stock),
          } }];
          const next = updated.offers.find(candidate => candidate.offerId === offer.offerId);
          if (next) {
            writes.push(put({ ...inventoryItem(updated, next), available: stock.available, sold: stock.sold }, absent(), destination));
          }
          return writes;
        }));
        return publishRevision(current, prior, updated, stockWrites.flat());
      });
    } catch (error) {
      if (error instanceof DynamoCatalogError && error.code === 'EVENT_CONFLICT') {
        const current = await readHead(eventId);
        if (current && current.revision === revision && current.state === 'PUBLISHED' && hash(catalogEvent(current)) === hash(event)) {
          // A reservation that won the transaction race is reported as an active hold.
          await Promise.all(affected.map(offer => readOfferStock(destination, event, offer)));
        }
      }
      throw error;
    }
  }

  function reserveAlias(name: string, event: EventDetails): Write {
    return put({
      ...aliasKey(name), kind: 'ALIAS', eventId: event.eventId, tenantId: event.tenantId,
    }, {
      ConditionExpression: 'attribute_not_exists(#pk) OR (#event = :event AND #tenant = :tenant)',
      ExpressionAttributeNames: { '#pk': 'pk', '#event': 'eventId', '#tenant': 'tenantId' },
      ExpressionAttributeValues: { ':event': event.eventId, ':tenant': event.tenantId },
    });
  }

  function releaseAlias(name: string, event: EventDetails): Write {
    return {
      Delete: {
        TableName: tableName, Key: aliasKey(name),
        ConditionExpression: '#event = :event AND #tenant = :tenant',
        ExpressionAttributeNames: { '#event': 'eventId', '#tenant': 'tenantId' },
        ExpressionAttributeValues: { ':event': event.eventId, ':tenant': event.tenantId },
      },
    };
  }

  async function tenantHead(tenantId: string, eventId: string) {
    const head = await readHead(eventId);
    if (head?.tenantId !== tenantId) throw new DynamoCatalogError('NOT_FOUND');
    return head;
  }

  async function repriceOffers(expected: CatalogSnapshot, prices: readonly PrototypeOfferPrice[], mutation: CatalogMutation) {
    const { event, revision } = expected;
    if (event.officialUrl !== undefined || event.offers.length > MAX_PUBLISHED_OFFERS ||
      !Number.isSafeInteger(revision) || revision < 1 || !isPublishable(event)) throw new DynamoCatalogError('INVALID_EVENT');
    const values = new Map(prices.map(({ offerId, unitPriceMinor }) => [offerId, unitPriceMinor]));
    if (!prices.length || prices.length > MAX_PUBLISHED_OFFERS || prices.length !== values.size) throw new DynamoCatalogError('INVALID_PRICES');
    for (const [offerId, price] of values) {
      const offer = event.offers.find(candidate => candidate.offerId === offerId);
      if (!offer || !Number.isSafeInteger(price) || price < 0 || price > MAX_TOTAL_MINOR || price * offer.maxQuantity > MAX_TOTAL_MINOR ||
        !Number.isSafeInteger(offer.version) || offer.version < 1 || offer.version === Number.MAX_SAFE_INTEGER) {
        throw new DynamoCatalogError('INVALID_PRICES');
      }
    }
    const changed = event.offers.filter(offer => values.has(offer.offerId) && values.get(offer.offerId) !== offer.unitPriceMinor);
    if (!changed.length) throw new DynamoCatalogError('INVALID_PRICES');
    const revised = new Map(changed.map(offer => [offer.offerId, {
      ...offer, version: offer.version + 1, unitPriceMinor: values.get(offer.offerId)!,
    }]));
    const updated = { ...event, offers: event.offers.map(offer => revised.get(offer.offerId) ?? offer) };
    return revisePrototypeSale(expected, updated, changed, 'REPRICE_PROTOTYPE', mutation);
  }

  async function replay(key: Key, fingerprint: string, seconds: number): Promise<EventDetails | undefined> {
    const { Item } = await client.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }));
    const previous = Item as Repeat | undefined;
    if (previous?.kind !== 'IDEMPOTENCY' || previous.expiresAt <= seconds) return undefined;
    if (previous.fingerprint !== fingerprint) throw new DynamoCatalogError('IDEMPOTENCY_CONFLICT');
    return previous.result;
  }

  async function mutate(
    tenantId: string, eventId: string, operation: MutationOperation, mutation: CatalogMutation,
    input: unknown, prepare: () => Promise<MutationPlan>,
  ) {
    const time = now();
    const seconds = Math.floor(time / 1000);
    const modifiedAt = new Date(time).toISOString();
    const operationScope = operation === 'PAUSE' || operation === 'RESUME' ? 'SALE_STATE' : operation;
    const key = {
      pk: `IDEMPOTENCY#${hash([tenantId, mutation.actorId])}`,
      sk: `${operationScope}#${hash(mutation.idempotencyKey)}`,
    };
    const fingerprint = hash([eventId, mutation.reason, operation, input]);
    const prior = await replay(key, fingerprint, seconds);
    if (prior) return prior;

    let plan: MutationPlan;
    try {
      plan = await prepare();
    } catch (error) {
      // A peer can commit between the replay read and the aggregate read.
      if (error instanceof DynamoCatalogError) {
        const result = await replay(key, fingerprint, seconds);
        if (result) return result;
      }
      throw error;
    }

    const auditId = randomUUID();
    const repeat: Repeat = {
      ...key, kind: 'IDEMPOTENCY', fingerprint, result: plan.result, expiresAt: seconds + IDEMPOTENCY_SECONDS,
    };
    const command = new TransactWriteCommand({
      ClientRequestToken: auditId,
      TransactItems: [
        put(repeat, {
          ConditionExpression: 'attribute_not_exists(#pk) OR #expires <= :now',
          ExpressionAttributeNames: { '#pk': 'pk', '#expires': 'expiresAt' },
          ExpressionAttributeValues: { ':now': seconds },
        }),
        ...plan.writes,
        put({
          pk: `AUDIT#${tenantId}`, sk: `${modifiedAt}#${auditId}`, kind: 'AUDIT', auditId,
          tenantId, actorId: mutation.actorId, eventId, reason: mutation.reason, operation,
          occurredAt: modifiedAt, revision: plan.revision,
        }, absent()),
      ],
    });
    for (let attempt = 0; ; attempt++) {
      try {
        await client.send(command);
        return plan.result;
      } catch (error) {
        const result = await replay(key, fingerprint, seconds);
        if (result) return result;
        if (!(error instanceof TransactionCanceledException)) throw error;
        const reasons = error.CancellationReasons ?? [];
        if (reasons.some(reason => reason.Code === 'ConditionalCheckFailed')) {
          throw new DynamoCatalogError('EVENT_CONFLICT');
        }
        if (attempt >= 2 || !reasons.some(reason => reason.Code === 'TransactionConflict')) throw error;
        await sleep(15 * 2 ** attempt + Math.floor(Math.random() * 15));
      }
    }
  }

  return {
    async saveDraft(event: EventDetails, mutation: CatalogMutation, { createOnly = false, expectedRevision }: { createOnly?: boolean; expectedRevision?: number } = {}): Promise<EventDetails> {
      if (event.ticketAllocations !== undefined) throw new DynamoCatalogError('INVALID_EVENT');
      const intent = expectedRevision === undefined ? createOnly ? { event, createOnly } : event : { event, expectedRevision };
      return mutate(event.tenantId, event.eventId, 'SAVE_DRAFT', mutation, intent, async () => {
        const existing = await readHead(event.eventId);
        if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) throw new DynamoCatalogError('EVENT_CONFLICT');
        if (existing && (createOnly || existing.tenantId !== event.tenantId || existing.state !== 'DRAFT')) {
          throw new DynamoCatalogError('EVENT_CONFLICT');
        }
        const revision = (existing?.revision ?? 0) + 1;
        const head: CatalogHead = {
          ...headKey(event.eventId), kind: 'EVENT', tenantId: event.tenantId, revision, event, state: 'DRAFT',
        };
        const writes = [put(head, existing ? currentRevision(existing) : absent())];
        if (!existing) {
          writes.push(reserveAlias(event.eventId, event));
          writes.push(put({ ...tenantKey(event.tenantId, event.eventId), kind: 'TENANT', eventId: event.eventId }, absent()));
        }
        if (event.slug !== event.eventId && event.slug !== existing?.event.slug) {
          writes.push(reserveAlias(event.slug, event));
        }
        if (existing && existing.event.slug !== event.slug && existing.event.slug !== event.eventId) {
          writes.push(releaseAlias(existing.event.slug, event));
        }
        return { writes, result: event, revision };
      });
    },
    async publishDraft(tenantId: string, eventId: string, mutation: CatalogMutation, expectedEvent?: EventDetails, expectedRevision?: number): Promise<EventDetails> {
      return mutate(tenantId, eventId, 'PUBLISH', mutation, expectedRevision === undefined ? expectedEvent ?? {} : { expectedRevision }, async () => {
        const draft = await tenantHead(tenantId, eventId);
        if (draft.state !== 'DRAFT' || (expectedRevision !== undefined && draft.revision !== expectedRevision) ||
          (expectedEvent && hash(draft.event) !== hash(expectedEvent))) {
          throw new DynamoCatalogError('EVENT_CONFLICT');
        }
        if (draft.event.ticketAllocations !== undefined || !isPublishable(draft.event)) throw new DynamoCatalogError('INVALID_EVENT');
        const stock = initializeStock(draft.event);
        const revision = draft.revision + 1;
        const head: CatalogHead = { ...draft, state: 'PUBLISHED', revision, publishedVersion: revision };
        const slug = draft.event.slug;
        return {
          writes: [
            put(head, currentRevision(draft)),
            put({ ...releaseKey(eventId, revision), kind: 'RELEASE', tenantId, version: revision, event: draft.event }, absent()),
            put(publishedEvent(head), absent()),
            ...(slug === eventId ? [] : [put({ ...publishedAliasKey(slug), kind: 'PUBLIC_ALIAS', eventId }, absent())]),
            ...publicProjection(draft.event).map(projection => put(projection, absent())),
            ...stock,
          ],
          result: draft.event,
          revision,
        };
      });
    },
    async revisePublishedImage(
      expected: { event: EventDetails; revision: number }, image: string, mutation: CatalogMutation,
    ): Promise<EventDetails> {
      const { tenantId, eventId } = expected.event;
      if (!Number.isSafeInteger(expected.revision) || expected.revision < 1 || !canAddPublishedImage(expected.event, image)) {
        throw new DynamoCatalogError('INVALID_EVENT');
      }
      return mutate(tenantId, eventId, 'ADD_IMAGE', mutation, { expected, image }, async () => {
        const current = await tenantHead(tenantId, eventId);
        const prior = catalogEvent(current);
        if (current.state !== 'PUBLISHED' || current.revision !== expected.revision || hash(prior) !== hash(expected.event)) {
          throw new DynamoCatalogError('EVENT_CONFLICT');
        }
        return publishRevision(current, prior, { ...prior, image });
      });
    },
    async configureProgrammeTickets(
      tenantId: string, eventId: string, allocations: readonly ProgrammeTicketAllocation[],
      expected: { event: EventDetails; revision: number }, mutation: CatalogMutation,
    ): Promise<EventDetails> {
      if (!Number.isSafeInteger(expected.revision) || expected.revision < 1 || expected.event.tenantId !== tenantId ||
        expected.event.eventId !== eventId || !isOfficialCatalogSource(expected.event.officialUrl) ||
        !isPublishable(expected.event) || expected.event.ticketAllocations !== undefined ||
        !validProgrammeTicketAllocations(allocations)) throw new DynamoCatalogError('INVALID_EVENT');

      const ticketAllocations = structuredClone([...allocations]);
      return mutate(tenantId, eventId, 'CONFIGURE_PROGRAMME_TICKETS', mutation, { expected, ticketAllocations }, async () => {
        const current = await tenantHead(tenantId, eventId);
        const prior = catalogEvent(current);
        if (current.state !== 'PUBLISHED' || current.revision !== expected.revision || hash(prior) !== hash(expected.event)) {
          throw new DynamoCatalogError('EVENT_CONFLICT');
        }
        if (!inventoryTableName) throw new DynamoCatalogError('INVENTORY_NOT_CONFIGURED');
        const event: EventDetails = { ...prior, ticketAllocations };
        return publishRevision(current, prior, event, ticketAllocations.map(allocation =>
          put(programmeInventoryItem(event, allocation), absent(), inventoryTableName)));
      });
    },
    async repricePrototypeOffers(
      expected: CatalogSnapshot, prices: readonly PrototypeOfferPrice[], mutation: CatalogMutation,
    ): Promise<EventDetails> {
      prototypeEvent(expected);
      return repriceOffers(expected, prices, mutation);
    },
    repriceManagedOffers: repriceOffers,
    async withdrawPrototypeSale(expected: CatalogSnapshot, officialUrl: string, mutation: CatalogMutation): Promise<EventDetails> {
      const event = prototypeEvent(expected);
      if (event.venue !== centerStageVenue || !/^[a-z0-9-]+$/u.test(event.slug) ||
        officialUrl !== `https://nibiru.net/event/${event.slug}`) {
        throw new DynamoCatalogError('INVALID_EVENT');
      }
      const { saleOpensAt: _saleOpensAt, ...metadata } = event;
      const updated: EventDetails = { ...metadata, officialUrl, offers: [], saleState: 'CLOSED' };
      return revisePrototypeSale(expected, updated, event.offers, 'WITHDRAW_PROTOTYPE_SALE', mutation);
    },
    async changeSaleState(tenantId: string, eventId: string, state: 'OPEN' | 'PAUSED', mutation: CatalogMutation, expectedRevision?: number): Promise<EventDetails> {
      return mutate(tenantId, eventId, state === 'PAUSED' ? 'PAUSE' : 'RESUME', mutation, { state, expectedRevision }, async () => {
        const current = await tenantHead(tenantId, eventId);
        if (current.state !== 'PUBLISHED') throw new DynamoCatalogError('NOT_FOUND');
        if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new DynamoCatalogError('EVENT_CONFLICT');
        const currentSale = current.saleState ?? current.event.saleState;
        if (currentSale !== 'OPEN' && currentSale !== 'QUEUED' && currentSale !== 'PAUSED') {
          throw new DynamoCatalogError('INVALID_SALE_STATE');
        }
        const { resumeState, ...priorHead } = current;
        const resume = resumeState ?? (currentSale === 'QUEUED' ? 'QUEUED' : 'OPEN');
        const head: CatalogHead = {
          ...priorHead, revision: current.revision + 1, saleState: state === 'PAUSED' ? 'PAUSED' : resume,
          ...(state === 'PAUSED' ? { resumeState: resume } : {}),
        };
        return {
          writes: [
            put(head, currentRevision(current)),
            put(publishedEvent(head), {
              ConditionExpression: '#revision = :revision', ExpressionAttributeNames: { '#revision': 'revision' },
              ExpressionAttributeValues: { ':revision': current.revision },
            }),
          ],
          result: catalogEvent(head),
          revision: head.revision,
        };
      });
    },
  };
}
