import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createDynamoCatalog, DynamoCatalogError } from '../../packages/adapters/dynamo/src/catalog.ts';
import { createDynamoCatalogReader, type DynamoCatalogOptions } from '../../packages/adapters/dynamo/src/catalog-read.ts';
import { inventoryItem, inventoryKey, programmeInventoryItem } from '../../packages/adapters/dynamo/src/inventory.ts';
import { createDynamoReservationStore } from '../../packages/adapters/dynamo/src/reservations.ts';
import { publicEvent } from '../../packages/core/src/catalog/application/catalog.ts';
import { isPublishable, validProgrammeTicketAllocations, type EventDetails } from '../../packages/core/src/catalog/domain/event.ts';

function fixture(overrides: Partial<EventDetails> = {}): EventDetails {
  return {
    eventId: 'event-a', tenantId: 'tenant-a', slug: 'livada-din-brasov',
    name: 'Livada din Brașov', type: 'FESTIVAL', city: 'Brașov', venue: 'Piața Centrală',
    startAt: '2027-07-09T16:00:00+03:00', endAt: '2027-07-11T19:00:00Z', timeZone: 'Europe/Bucharest',
    image: '/assets/test.webp', genres: ['el', 'Hip-Hop'], saleId: 'summer', saleState: 'QUEUED',
    policy: { assignmentRequired: false, onlineCheckInRequired: false },
    lineup: ['Trupa din Mureș'], schedule: [], access: ['Acces general'], description: 'Festival de vară.',
    offers: [{
      offerId: 'pass', version: 1, name: 'Abonament', accessType: 'STANDARD',
      unitPriceMinor: 15900, maxQuantity: 4, capacity: 20, description: 'Toate zilele.',
    }],
    ...overrides,
  };
}

function informativeFixture(): EventDetails {
  return fixture({
    tenantId: 'tenant-info', eventId: 'published-festival', slug: 'public-festival',
    officialUrl: 'https://www.nibiru.net/', image: '', saleState: 'CLOSED', offers: [],
  });
}

const programmeAllocations = [
  { offerId: 'acces-general', version: 1, name: 'Acces General', description: 'Acces în zona generală.', capacity: 1000 },
  { offerId: 'vip', version: 1, name: 'VIP', description: 'Acces pe platforma VIP.', capacity: 1000 },
];

function mutation(idempotencyKey: string, actorId = 'operator') {
  return { idempotencyKey, actorId, reason: 'Verificare de contract' };
}

function failure(code: string) {
  return (error: unknown) => error instanceof DynamoCatalogError && error.code === code;
}

type RecordedCommand = { constructor: { name: string }; input: Record<string, unknown> };

function clientMock(respond: (command: RecordedCommand) => unknown) {
  return { async send(command: RecordedCommand) { return respond(command); } } as unknown as DynamoCatalogOptions['client'];
}

test('public catalog uses indexed paging, waits for unprocessed reads and preserves index sort order', async () => {
  const first = fixture();
  const second = fixture({ eventId: 'event-b', slug: 'alta-livada', startAt: '2027-07-10T13:00:00Z' });
  const third = fixture({ eventId: 'event-c', slug: 'ultima-livada', startAt: '2027-07-11T13:00:00Z' });
  const key = (event: EventDetails) => ({ pk: `PUBLISHED#${event.eventId}`, sk: 'CURRENT' });
  const published = (event: EventDetails) => ({ ...key(event), kind: 'PUBLISHED', event });
  const index = (event: EventDetails) => ({ kind: 'PUBLIC', eventId: event.eventId });
  const fromKey = { pk: 'PUBLIC#CITY#brasov', sk: 'START#2027-07-08T13:00:00.000Z#a' };
  let queries = 0;
  let batches = 0;
  const client = clientMock(({ constructor, input }) => {
    if (constructor.name === 'GetCommand') {
      assert.deepEqual(input.Key, key(second));
      return { Item: published(second) };
    }
    if (constructor.name === 'QueryCommand') {
      assert.equal(input.TableName, 'catalog');
      assert.equal(input.ConsistentRead, true);
      assert.equal(input.KeyConditionExpression, '#pk = :pk AND #sk <= :to');
      assert.match(String(input.FilterExpression), /#end >= :from.*contains\(#genres, :genre\).*contains\(#search, :search\)/);
      assert.deepEqual(input.ExpressionAttributeValues, {
        ':pk': 'PUBLIC#CITY#brasov', ':to': 'START#2027-07-11T23:59:59.999Z#\uffff',
        ':from': Date.parse('2027-07-10'), ':city': 'brasov', ':genre': 'el', ':search': 'mures',
      });
      switch (++queries) {
        case 1: {
          assert.equal(input.ExclusiveStartKey, undefined);
          return { LastEvaluatedKey: fromKey, Items: [] };
        }
        case 2: {
          assert.deepEqual(input.ExclusiveStartKey, fromKey);
          return { Items: [index(first), index(second), index(third)] };
        }
        case 3: {
          assert.deepEqual(input.ExclusiveStartKey, { pk: 'PUBLIC#CITY#brasov', sk: 'START#2027-07-10T13:00:00.000Z#event-b' });
          return { Items: [index(third)] };
        }
        default: assert.fail('unexpected Query');
      }
    }
    assert.equal(constructor.name, 'BatchGetCommand');
    const request = (input.RequestItems as Record<string, { Keys: unknown[] }>).catalog;
    switch (++batches) {
      case 1: {
        assert.deepEqual(request.Keys, [key(first), key(second)]);
        return { Responses: { catalog: [published(second)] }, UnprocessedKeys: { catalog: { Keys: [key(first)] } } };
      }
      case 2: {
        assert.deepEqual(request.Keys, [key(first)]);
        return { Responses: { catalog: [published(first)] } };
      }
      case 3: {
        assert.deepEqual(request.Keys, [key(third)]);
        return { Responses: { catalog: [published(third)] } };
      }
      default: assert.fail('unexpected BatchGet');
    }
  });
  const reader = createDynamoCatalogReader({ tableName: 'catalog', client });
  const filters = { city: 'Braşov', genre: 'Electronic', q: 'MUREȘ', from: '2027-07-10', to: '2027-07-11', limit: 2 };
  const page = await reader.listPublished(filters);
  assert.deepEqual(page, { items: [first, second], nextCursor: second.eventId });
  assert.deepEqual(await reader.listPublished({ ...filters, cursor: page.nextCursor }), { items: [third] });
});

test('a draft commits its identity, tenant index, audit and replay record without publishing', async () => {
  const sample = fixture();
  const rows = new Map<string, unknown>();
  const keyOf = ({ pk, sk }: { pk: string; sk: string }) => JSON.stringify([pk, sk]);
  let writes = 0;
  const client = clientMock(({ constructor, input }) => {
    if (constructor.name === 'GetCommand') return { Item: rows.get(keyOf(input.Key as { pk: string; sk: string })) };
    assert.equal(constructor.name, 'TransactWriteCommand');
    writes++;
    const transaction = input.TransactItems as {
      Put: { Item: { pk: string; sk: string; kind: string; actorId?: string; reason?: string }; ConditionExpression?: string };
    }[];
    assert.equal(new Set(transaction.map(({ Put }) => keyOf(Put.Item))).size, transaction.length);
    assert.deepEqual(transaction.map(({ Put }) => Put.Item.kind), ['IDEMPOTENCY', 'EVENT', 'ALIAS', 'TENANT', 'ALIAS', 'AUDIT']);
    assert.ok(transaction.every(({ Put }) => Put.ConditionExpression));
    const audit = transaction.at(-1)?.Put.Item;
    assert.equal(audit?.actorId, 'operator');
    assert.equal(audit?.reason, 'Verificare de contract');
    for (const { Put } of transaction) rows.set(keyOf(Put.Item), Put.Item);
    return {};
  });
  const catalog = createDynamoCatalog({ tableName: 'catalog', client });
  assert.deepEqual(await catalog.saveDraft(sample, mutation('draft-0001')), sample);
  assert.deepEqual(await catalog.saveDraft(structuredClone(sample), mutation('draft-0001')), sample);
  await assert.rejects(catalog.saveDraft({ ...sample, name: 'Alt eveniment' }, mutation('draft-0001')), failure('IDEMPOTENCY_CONFLICT'));
  assert.equal(await catalog.findPublished(sample.eventId), undefined);
  assert.equal(await catalog.findPublished(sample.slug), undefined);
  assert.equal(writes, 1);
});

test('priced publication requires an inventory target and valid stock for at most 25 offers', async () => {
  let draft = fixture();
  const client = clientMock(({ constructor, input }) => {
    assert.equal(constructor.name, 'GetCommand');
    const { pk, sk } = input.Key as { pk: string; sk: string };
    if (pk !== `EVENT#${draft.eventId}`) return {};
    return { Item: { pk, sk, kind: 'EVENT', tenantId: draft.tenantId, state: 'DRAFT', revision: 1, event: draft } };
  });
  const stockless = createDynamoCatalog({ tableName: 'catalog', client });
  const publish = (catalog: typeof stockless) => catalog.publishDraft(draft.tenantId, draft.eventId, mutation('initial-publish'));
  await assert.rejects(publish(stockless), failure('INVENTORY_NOT_CONFIGURED'));

  const catalog = createDynamoCatalog({ tableName: 'catalog', inventoryTableName: 'stock', client });
  const offer = draft.offers[0]!;
  for (const invalid of [
    { capacity: -1 }, { capacity: 0.5 }, { capacity: Number.MAX_SAFE_INTEGER + 1 },
    { version: 0 }, { version: 1.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    draft = fixture({ offers: [{ ...offer, ...invalid }] });
    await assert.rejects(publish(catalog), failure('INVALID_EVENT'));
  }
  draft = fixture({ offers: Array.from({ length: 26 }, (_, i) => ({ ...offer, offerId: `offer-${i}` })) });
  await assert.rejects(publish(catalog), failure('INVALID_EVENT'));
});

test('a published image revision checks expected snapshots and writes only head, release, public head and receipts', async () => {
  const sample = informativeFixture();
  const image = '/assets/festival-poster.webp';
  const expected = { event: sample, revision: 2 };
  const rows = new Map<string, unknown>();
  const keyOf = ({ pk, sk }: { pk: string; sk: string }) => JSON.stringify([pk, sk]);
  const head = {
    pk: `EVENT#${sample.eventId}`, sk: 'CURRENT', kind: 'EVENT', tenantId: sample.tenantId,
    revision: 2, publishedVersion: 2, state: 'PUBLISHED', event: sample,
  };
  rows.set(keyOf(head), head);
  let writes = 0;
  const client = clientMock(({ constructor, input }) => {
    if (constructor.name === 'GetCommand') return { Item: rows.get(keyOf(input.Key as { pk: string; sk: string })) };
    assert.equal(constructor.name, 'TransactWriteCommand');
    writes++;
    const transaction = input.TransactItems as {
      Put: { Item: typeof head & { operation?: string }; ConditionExpression: string; ExpressionAttributeValues?: Record<string, unknown> };
    }[];
    assert.deepEqual(transaction.map(({ Put }) => Put.Item.kind), ['IDEMPOTENCY', 'EVENT', 'RELEASE', 'PUBLISHED', 'AUDIT']);
    const [ , draft, release, publicRow, audit ] = transaction.map(row => row.Put);
    assert.match(draft!.ConditionExpression, /#revision = :revision.*#event = :event/);
    assert.equal(draft!.ExpressionAttributeValues?.[':revision'], 2);
    assert.deepEqual(draft!.ExpressionAttributeValues?.[':event'], sample);
    assert.equal(release!.Item.sk, 'RELEASE#0000000003');
    assert.equal(release!.ConditionExpression, 'attribute_not_exists(#pk)');
    assert.equal(publicRow!.Item.revision, 3);
    assert.equal(publicRow!.Item.event.image, image);
    assert.deepEqual(publicRow!.ExpressionAttributeValues, { ':revision': 2, ':event': sample });
    assert.equal(audit!.Item.operation, 'ADD_IMAGE');
    for (const { Put } of transaction) rows.set(keyOf(Put.Item), Put.Item);
    return {};
  });
  const catalog = createDynamoCatalog({ tableName: 'catalog', client });
  await assert.rejects(catalog.revisePublishedImage(expected, '/assets/../poster.webp', mutation('bad-path')), failure('INVALID_EVENT'));
  await assert.rejects(catalog.revisePublishedImage(expected, `${image}\n`, mutation('trailing-newline')), failure('INVALID_EVENT'));
  await assert.rejects(catalog.revisePublishedImage({ ...expected, revision: 1 }, image, mutation('old-rev')), failure('EVENT_CONFLICT'));
  await assert.rejects(catalog.revisePublishedImage({ ...expected, event: { ...sample, name: 'Other' } }, image, mutation('old-data')),
    failure('EVENT_CONFLICT'));
  const updated = { ...sample, image };
  assert.deepEqual(await catalog.revisePublishedImage(expected, image, mutation('image-0001')), updated);
  assert.deepEqual(await catalog.revisePublishedImage(expected, image, mutation('image-0001')), updated);
  await assert.rejects(catalog.revisePublishedImage(expected, '/assets/alternative.webp', mutation('image-0001')),
    failure('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(catalog.revisePublishedImage({ event: updated, revision: 3 }, '/assets/alternative.webp', mutation('replacement')),
    failure('INVALID_EVENT'));
  assert.equal(writes, 1);
});

test('programme allocations require a bounded unique list and never become public transactional offers', async () => {
  const informative = informativeFixture();
  const allocated = { ...informative, ticketAllocations: programmeAllocations };
  assert.equal(isPublishable(allocated), true);
  assert.equal(isPublishable({ ...allocated, officialUrl: undefined, offers: fixture().offers }), false);
  assert.equal(isPublishable({ ...allocated, saleState: 'OPEN' }), false);
  assert.equal(isPublishable({ ...allocated, offers: fixture().offers }), false);
  assert.deepEqual(publicEvent(allocated, () => 1000, 0), publicEvent(informative, () => undefined, 0));
  const selected = programmeAllocations[0]!;
  for (const invalid of [
    [], [selected, selected], [selected, { ...selected, offerId: 'second', name: 'acces general' }],
    [{ ...selected, capacity: -1 }], [{ ...selected, capacity: 0.5 }], [{ ...selected, capacity: Number.MAX_SAFE_INTEGER + 1 }],
    [{ ...selected, version: 0 }], [{ ...selected, offerId: 'invalid\n' }], [{ ...selected, name: ' ' }],
    [{ ...selected, unitPriceMinor: 0 }],
    Array.from({ length: 26 }, (_, i) => ({ ...selected, offerId: `category-${i}`, name: `Categorie ${i}` })),
  ]) assert.equal(validProgrammeTicketAllocations(invalid), false);
  const client = clientMock(() => assert.fail('invalid configuration must fail before any reads or writes'));
  const adapter = createDynamoCatalog({ tableName: 'catalog', inventoryTableName: 'inventory', client });
  await assert.rejects(adapter.saveDraft(allocated, mutation('allocated-draft')), failure('INVALID_EVENT'));
  await assert.rejects(adapter.configureProgrammeTickets(informative.tenantId, informative.eventId, [],
    { event: informative, revision: 2 }, mutation('invalid-config')), failure('INVALID_EVENT'));
});

const endpoint = process.env.EPS_DYNAMODB_TEST_ENDPOINT;

test('DynamoDB Local enforces catalog transactions and public/tenant query contracts', { skip: !endpoint }, async t => {
  const url = new URL(endpoint!);
  assert.ok(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
  'EPS_DYNAMODB_TEST_ENDPOINT must be a loopback HTTP origin');
  const require = createRequire(new URL('../../packages/adapters/dynamo/package.json', import.meta.url));
  const { CreateTableCommand, DeleteTableCommand, DynamoDBClient, waitUntilTableExists } = require('@aws-sdk/client-dynamodb');
  const { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
  const service = new DynamoDBClient({
    endpoint: url.origin, region: 'eu-central-1',
    credentials: { accessKeyId: 'catalogtest', secretAccessKey: 'catalog-test-local-only' },
  });
  const tableName = `eps-catalog-contract-${randomUUID()}`;
  const inventoryTableName = `${tableName}-inventory`;
  const createdTables: string[] = [];
  t.after(async () => {
    try {
      await Promise.all(createdTables.map(TableName => service.send(new DeleteTableCommand({ TableName }))));
    } finally {
      service.destroy();
    }
  });
  for (const TableName of [tableName, inventoryTableName]) {
    await service.send(new CreateTableCommand({
      TableName, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }],
    }));
    createdTables.push(TableName);
    await waitUntilTableExists({ client: service, maxWaitTime: 10, minDelay: 1 }, { TableName });
  }
  const client = DynamoDBDocumentClient.from(service, { marshallOptions: { removeUndefinedValues: true } });
  const catalog = createDynamoCatalog({ tableName, inventoryTableName, client });
  const reader = createDynamoCatalogReader({ tableName, client });
  const published = fixture();
  const oldSlug = 'old-livada';
  await catalog.saveDraft({ ...published, slug: oldSlug }, mutation('initial-draft'));
  assert.deepEqual(await reader.listPublished(), { items: [] });
  assert.equal(await reader.findPublished(oldSlug), undefined);
  assert.deepEqual(await catalog.listTenant('tenant-b'), { items: [] });
  await assert.rejects(
    catalog.publishDraft('tenant-b', published.eventId, mutation('other-publish', 'other-operator')), failure('NOT_FOUND'),
  );
  await catalog.saveDraft(published, mutation('updated-draft'));
  const second = fixture({
    eventId: 'event-b', tenantId: 'tenant-b', slug: oldSlug, startAt: '2027-07-10T13:00:00Z', name: 'A doua livadă',
  });
  await catalog.saveDraft(second, mutation('next-draft', 'other-operator'));
  const racing = await Promise.allSettled(['event-c', 'event-d'].map(eventId =>
    catalog.saveDraft(fixture({ eventId, slug: 'same-slug', tenantId: 'tenant-c' }), mutation(`save-${eventId}`))));
  assert.equal(racing.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = racing.find(result => result.status === 'rejected');
  assert.ok(rejected?.status === 'rejected' && failure('EVENT_CONFLICT')(rejected.reason));
  assert.equal((await catalog.listTenant('tenant-c')).items.length, 1);
  const racingPublish = await Promise.all([
    catalog.publishDraft('tenant-a', published.eventId, mutation('initial-publication')),
    catalog.publishDraft('tenant-a', published.eventId, mutation('initial-publication')),
  ]);
  assert.deepEqual(racingPublish, [published, published]);
  await assert.rejects(catalog.saveDraft(published, mutation('post-release-draft')), failure('EVENT_CONFLICT'));
  await assert.rejects(catalog.publishDraft('tenant-a', published.eventId, {
    ...mutation('initial-publication'), reason: 'Alt motiv',
  }), failure('IDEMPOTENCY_CONFLICT'));
  await catalog.publishDraft('tenant-b', second.eventId, mutation('second-publication', 'other-operator'));
  assert.deepEqual(await reader.findPublished(published.slug), published);
  assert.deepEqual(await reader.findPublished(published.eventId), published);
  const filters = {
    type: 'FESTIVAL' as const, city: 'brasov', genre: 'electronic', q: 'Mures', from: '2027-07-10', to: '2027-07-10', limit: 1,
  };
  const firstPage = await reader.listPublished(filters);
  assert.deepEqual(firstPage, { items: [published], nextCursor: published.eventId });
  assert.deepEqual(await reader.listPublished({ ...filters, cursor: firstPage.nextCursor }), { items: [second] });
  assert.deepEqual(await reader.listPublished({ genre: 'nonexistent' }), { items: [] });
  assert.equal((await catalog.changeSaleState('tenant-a', published.eventId, 'PAUSED', mutation('pause-001'))).saleState, 'PAUSED');
  assert.equal((await reader.findPublished(published.slug))?.saleState, 'PAUSED');
  assert.equal((await catalog.changeSaleState('tenant-a', published.eventId, 'OPEN', mutation('resume-001'))).saleState, 'QUEUED');
  assert.equal((await reader.listPublished({ city: 'BRASOV' })).items[0]?.saleState, 'QUEUED');
  await assert.rejects(catalog.changeSaleState('tenant-a', published.eventId, 'PAUSED', mutation('resume-001')),
    failure('IDEMPOTENCY_CONFLICT'));
  const release = await client.send(new GetCommand({
    TableName: tableName, Key: { pk: `EVENT#${published.eventId}`, sk: 'RELEASE#0000000003' }, ConsistentRead: true,
  }));
  assert.deepEqual(release.Item?.event, published);
  const audit = await client.send(new QueryCommand({
    TableName: tableName, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': 'AUDIT#tenant-a' },
  }));
  const entries = audit.Items as { operation: string; actorId: string }[];
  assert.deepEqual(entries.map(entry => entry.operation).sort(), ['PAUSE', 'PUBLISH', 'RESUME', 'SAVE_DRAFT', 'SAVE_DRAFT']);
  assert.ok(entries.every(entry => entry.actorId === 'operator'));

  const stockless = createDynamoCatalog({ tableName, client });
  const informative = informativeFixture();
  await stockless.saveDraft(informative, mutation('informative-draft'));
  await stockless.publishDraft(informative.tenantId, informative.eventId, mutation('informative-publish'));
  const expected = { event: informative, revision: 2 };
  const image = '/assets/festival-poster.webp';
  const publicKey = { pk: `PUBLISHED#${informative.eventId}`, sk: 'CURRENT' };
  const publishedHead = (await client.send(new GetCommand({ TableName: tableName, Key: publicKey }))).Item;
  await client.send(new PutCommand({
    TableName: tableName, Item: { ...publishedHead, event: { ...informative, name: 'Projection drift' } },
  }));
  await assert.rejects(catalog.revisePublishedImage(expected, image, mutation('informative-image')), failure('EVENT_CONFLICT'));
  assert.deepEqual((await catalog.inspectEvent(informative.eventId))?.event, informative);
  await client.send(new PutCommand({ TableName: tableName, Item: publishedHead }));
  const updated = { ...informative, image };
  assert.deepEqual(await Promise.all([
    catalog.revisePublishedImage(expected, image, mutation('informative-image')),
    catalog.revisePublishedImage(expected, image, mutation('informative-image')),
  ]), [updated, updated]);
  assert.deepEqual(await reader.findPublished(informative.slug), updated);
  assert.deepEqual((await reader.listPublished({ q: informative.name })).items.find(item => item.eventId === informative.eventId), updated);
  const releaseKeys = await client.send(new QueryCommand({
    TableName: tableName, KeyConditionExpression: 'pk = :pk AND begins_with(sk, :release)',
    ExpressionAttributeValues: { ':pk': `EVENT#${informative.eventId}`, ':release': 'RELEASE#' },
  }));
  assert.deepEqual(releaseKeys.Items?.map((row: { event: EventDetails }) => row.event), [informative, updated]);

  const programmeExpected = { event: updated, revision: 3 };
  const configure = (key = 'programme-stock') => catalog.configureProgrammeTickets(updated.tenantId, updated.eventId,
    programmeAllocations, programmeExpected, mutation(key));
  await assert.rejects(stockless.configureProgrammeTickets(updated.tenantId, updated.eventId,
    programmeAllocations, programmeExpected, mutation('without-inventory')), failure('INVENTORY_NOT_CONFIGURED'));

  const [standardAllocation, vipAllocation] = programmeAllocations;
  const programmeStock = (allocation: typeof standardAllocation) => programmeInventoryItem(updated, allocation);
  const getProgrammeStock = async (allocation: typeof standardAllocation) => {
    const { pk, sk } = programmeStock(allocation);
    return (await client.send(new GetCommand({ TableName: inventoryTableName, Key: { pk, sk }, ConsistentRead: true }))).Item;
  };
  const collision = { ...programmeStock(vipAllocation), capacity: 500, available: 500 };
  await client.send(new PutCommand({ TableName: inventoryTableName, Item: collision }));
  await assert.rejects(configure(), failure('EVENT_CONFLICT'));
  assert.equal(await getProgrammeStock(standardAllocation), undefined);
  assert.deepEqual(await getProgrammeStock(vipAllocation), collision);
  assert.deepEqual(await catalog.inspectEvent(updated.eventId), { ...programmeExpected, state: 'PUBLISHED' });
  assert.deepEqual(await reader.findPublished(updated.eventId), updated);
  const programmeRelease = { pk: `EVENT#${updated.eventId}`, sk: 'RELEASE#0000000004' };
  assert.equal((await client.send(new GetCommand({ TableName: tableName, Key: programmeRelease, ConsistentRead: true }))).Item, undefined);

  await client.send(new DeleteCommand({ TableName: inventoryTableName, Key: { pk: collision.pk, sk: collision.sk } }));
  const configured = { ...updated, ticketAllocations: programmeAllocations };
  assert.deepEqual(await Promise.all([configure(), configure()]), [configured, configured]);
  assert.deepEqual(await configure(), configured);
  await assert.rejects(configure('programme-stock-again'), failure('EVENT_CONFLICT'));
  assert.deepEqual(await reader.findPublished(updated.slug), configured);
  assert.deepEqual((await client.send(new GetCommand({ TableName: tableName, Key: programmeRelease, ConsistentRead: true }))).Item?.event, configured);
  assert.deepEqual(await getProgrammeStock(standardAllocation), {
    pk: `INVENTORY#${updated.eventId}`, sk: 'PROGRAMME#acces-general#1', kind: 'PROGRAMME_INVENTORY',
    eventId: updated.eventId, tenantId: updated.tenantId, offerId: standardAllocation.offerId, offerVersion: 1,
    capacity: 1000, available: 1000, held: 0, sold: 0,
  });
  const stock = createDynamoReservationStore({ catalogTableName: tableName, commerceTableName: inventoryTableName, client });
  assert.equal(await stock.readStock({ eventId: updated.eventId, offerId: standardAllocation.offerId, offerVersion: 1 }), undefined);
  await assert.rejects(catalog.changeSaleState(updated.tenantId, updated.eventId, 'OPEN', mutation('forbidden-open')),
    failure('INVALID_SALE_STATE'));
  const programmeAudit = await client.send(new QueryCommand({
    TableName: tableName, ConsistentRead: true, KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': `AUDIT#${updated.tenantId}` },
  }));
  assert.deepEqual(programmeAudit.Items?.map((row: { operation: string }) => row.operation).sort(),
    ['ADD_IMAGE', 'CONFIGURE_PROGRAMME_TICKETS', 'PUBLISH', 'SAVE_DRAFT']);

  const general = published.offers[0]!;
  const soldOut = { ...general, offerId: 'sold-out', version: 2, capacity: 0 };
  const sale = fixture({ eventId: 'inventory-event', slug: 'inventory-slug', tenantId: 'inventory-tenant', offers: [general, soldOut] });
  const getStock = async (offer: typeof general) => (await client.send(new GetCommand({
    TableName: inventoryTableName, Key: inventoryKey(sale.eventId, offer.offerId, offer.version), ConsistentRead: true,
  }))).Item;
  const soldOutStock = inventoryItem(sale, soldOut);
  await catalog.saveDraft(sale, mutation('stock-draft'));
  await client.send(new PutCommand({ TableName: inventoryTableName, Item: soldOutStock }));
  const publishSale = () => catalog.publishDraft(sale.tenantId, sale.eventId, mutation('stock-publish'));
  await assert.rejects(publishSale(), failure('EVENT_CONFLICT'));
  assert.equal(await getStock(general), undefined);
  assert.deepEqual(await getStock(soldOut), soldOutStock);
  assert.equal((await catalog.inspectEvent(sale.eventId))?.state, 'DRAFT');
  assert.equal(await reader.findPublished(sale.slug), undefined);
  assert.equal((await client.send(new GetCommand({
    TableName: tableName, Key: { pk: `EVENT#${sale.eventId}`, sk: 'RELEASE#0000000002' }, ConsistentRead: true,
  }))).Item, undefined);
  const saleAudit = async () => (await client.send(new QueryCommand({
    TableName: tableName, ConsistentRead: true, KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': `AUDIT#${sale.tenantId}` },
  }))).Items.map((row: { operation: string }) => row.operation).sort();
  assert.deepEqual(await saleAudit(), ['SAVE_DRAFT']);

  await client.send(new DeleteCommand({
    TableName: inventoryTableName, Key: inventoryKey(sale.eventId, soldOut.offerId, soldOut.version),
  }));
  assert.deepEqual(await publishSale(), sale);
  assert.deepEqual(await reader.findPublished(sale.slug), sale);
  const generalStock = {
    pk: 'INVENTORY#inventory-event', sk: 'OFFER#pass#1', kind: 'INVENTORY',
    eventId: sale.eventId, tenantId: sale.tenantId, offerId: general.offerId, offerVersion: 1,
    capacity: 20, available: 20, held: 0, sold: 0,
  };
  assert.deepEqual(await getStock(general), generalStock);
  assert.deepEqual(await getStock(soldOut), soldOutStock);

  const heldStock = { ...generalStock, available: generalStock.available - 1, held: 1 };
  await client.send(new PutCommand({ TableName: inventoryTableName, Item: heldStock }));
  assert.deepEqual(await publishSale(), sale);
  await catalog.changeSaleState(sale.tenantId, sale.eventId, 'PAUSED', mutation('stock-pause'));
  assert.deepEqual(await getStock(general), heldStock);
  assert.deepEqual(await getStock(soldOut), soldOutStock);
  assert.deepEqual(await saleAudit(), ['PAUSE', 'PUBLISH', 'SAVE_DRAFT']);

  await t.test('repricing keeps sold counts and rolls back when a hold wins the stock race', async () => {
    const pass = { ...general, unitPriceMinor: 100 };
    const vip = { ...pass, offerId: 'vip', name: 'VIP', capacity: 5 };
    const prototype = fixture({ eventId: 'prototype-prices', slug: 'prototype-slug', tenantId: 'eps-purchase-demo', saleState: 'OPEN',
      offers: [pass, vip] });
    await catalog.saveDraft(prototype, mutation('prototype-draft'));
    await catalog.publishDraft(prototype.tenantId, prototype.eventId, mutation('prototype-publish'));
    const before = { event: prototype, revision: 2 };
    const prices = [{ offerId: pass.offerId, unitPriceMinor: 17_900 }, { offerId: vip.offerId, unitPriceMinor: 24_900 }];
    const updated = { ...prototype, offers: prototype.offers.map((offer, index) => ({
      ...offer, version: offer.version + 1, unitPriceMinor: prices[index].unitPriceMinor,
    })) };
    const [newPass, newVip] = updated.offers;
    const oldPassStock = { ...inventoryItem(prototype, pass), available: 17, sold: 3 };
    const oldVipStock = inventoryItem(prototype, vip);
    const oldPassWithHold = { ...oldPassStock, available: 16, held: 1 };
    const putStock = (Item: typeof oldPassStock) => client.send(new PutCommand({ TableName: inventoryTableName, Item }));
    const stock = async (offer: typeof pass) => (await client.send(new GetCommand({
      TableName: inventoryTableName, Key: inventoryKey(prototype.eventId, offer.offerId, offer.version), ConsistentRead: true,
    }))).Item;
    await putStock(oldPassWithHold);
    await assert.rejects(catalog.repricePrototypeOffers(before, prices, mutation('reprice-active-hold')), failure('INVENTORY_HELD'));
    await assert.rejects(catalog.repricePrototypeOffers({ event: published, revision: 5 }, prices, mutation('reprice-foreign')), failure('INVALID_EVENT'));
    await assert.rejects(catalog.repricePrototypeOffers(before, [prices[0], prices[0]], mutation('reprice-duplicates')), failure('INVALID_PRICES'));
    await putStock(oldPassStock);

    let raced = false;
    const racingClient = clientMock(async command => {
      if (command.constructor.name === 'TransactWriteCommand' && !raced) {
        raced = true;
        await putStock(oldPassWithHold);
      }
      return client.send(command);
    });
    const racingWriter = createDynamoCatalog({ tableName, inventoryTableName, client: racingClient });
    await assert.rejects(racingWriter.repricePrototypeOffers(before, prices, mutation('reprice-replay')), failure('INVENTORY_HELD'));
    assert.equal(raced, true);
    assert.deepEqual(await reader.findPublished(prototype.slug), prototype);
    assert.deepEqual(await stock(pass), oldPassWithHold);
    assert.deepEqual(await stock(vip), oldVipStock);
    assert.equal(await stock(newPass), undefined);
    assert.equal(await stock(newVip), undefined);
    const releaseV3 = { pk: `EVENT#${prototype.eventId}`, sk: 'RELEASE#0000000003' };
    const release = async () => (await client.send(new GetCommand({ TableName: tableName, Key: releaseV3, ConsistentRead: true }))).Item;
    assert.equal(await release(), undefined);

    await putStock(oldPassStock);
    const operation = mutation('reprice-replay');
    assert.deepEqual(await Promise.all([
      catalog.repricePrototypeOffers(before, prices, operation),
      catalog.repricePrototypeOffers(before, [...prices].reverse(), operation),
    ]), [updated, updated]);
    assert.deepEqual(await catalog.inspectEvent(prototype.slug), { state: 'PUBLISHED', revision: 3, event: updated });
    assert.deepEqual(await reader.findPublished(prototype.eventId), updated);
    assert.deepEqual(await stock(pass), oldPassStock);
    assert.deepEqual(await stock(vip), oldVipStock);
    assert.deepEqual(await stock(newPass), { ...inventoryItem(updated, newPass), available: 17, held: 0, sold: 3 });
    assert.deepEqual(await stock(newVip), inventoryItem(updated, newVip));
    assert.deepEqual((await release())?.event, updated);
    await assert.rejects(catalog.repricePrototypeOffers(before, prices, mutation('reprice-stale')), failure('EVENT_CONFLICT'));
    await assert.rejects(catalog.repricePrototypeOffers(before, [{ ...prices[0], unitPriceMinor: 20_000 }], operation), failure('IDEMPOTENCY_CONFLICT'));
    const audit = await client.send(new QueryCommand({
      TableName: tableName, ConsistentRead: true, KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': `AUDIT#${prototype.tenantId}` },
    }));
    assert.deepEqual(audit.Items?.map((row: { operation: string }) => row.operation).sort(), ['PUBLISH', 'REPRICE_PROTOTYPE', 'SAVE_DRAFT']);
  });

  await t.test('withdrawal publishes the official programme while keeping historical inventory and receipts', async () => {
    const offer = { ...general, offerId: 'general', name: 'Acces general', unitPriceMinor: 100 };
    const prototype = fixture({
      eventId: 'center-stage-catalogue-test', slug: 'center-stage-catalogue-test', tenantId: 'eps-purchase-demo',
      venue: 'Nibiru Center Stage, Promenada Nibiru', saleState: 'OPEN', saleOpensAt: '2027-07-01T00:00:00Z', offers: [offer],
    });
    await catalog.saveDraft(prototype, mutation('center-draft'));
    await catalog.publishDraft(prototype.tenantId, prototype.eventId, mutation('center-publish'));
    const paused = await catalog.changeSaleState(prototype.tenantId, prototype.eventId, 'PAUSED', mutation('center-pause'));
    const before = { event: paused, revision: 3 };
    const officialUrl = `https://nibiru.net/event/${prototype.slug}`;
    const changed = mutation('center-withdraw');
    const withdraw = () => catalog.withdrawPrototypeSale(before, officialUrl, changed);
    const initialStock = inventoryItem(prototype, offer);
    const historicalStock = { ...initialStock, available: 18, sold: 2 };
    const Key = inventoryKey(prototype.eventId, offer.offerId, offer.version);
    await client.send(new PutCommand({ TableName: inventoryTableName, Item: { ...historicalStock, available: 17, held: 1 } }));
    await assert.rejects(catalog.withdrawPrototypeSale(before, 'https://nibiru.net/event/wrong-event', changed), failure('INVALID_EVENT'));
    await assert.rejects(withdraw(), failure('INVENTORY_HELD'));
    assert.deepEqual(await reader.findPublished(prototype.slug), paused);
    await client.send(new PutCommand({ TableName: inventoryTableName, Item: historicalStock }));

    const { saleOpensAt: _opens, ...metadata } = prototype;
    const programme = { ...metadata, saleState: 'CLOSED', offers: [], officialUrl };
    assert.deepEqual(await Promise.all([withdraw(), withdraw()]), [programme, programme]);
    assert.deepEqual(await reader.findPublished(prototype.slug), programme);
    assert.deepEqual(await catalog.inspectEvent(prototype.eventId), { state: 'PUBLISHED', revision: 4, event: programme });
    const originalRelease = { pk: `EVENT#${prototype.eventId}`, sk: 'RELEASE#0000000002' };
    const withdrawalRelease = { ...originalRelease, sk: 'RELEASE#0000000004' };
    const get = async (Key: typeof originalRelease) => (await client.send(new GetCommand({ TableName: tableName, Key, ConsistentRead: true }))).Item;
    assert.deepEqual((await get(originalRelease))?.event, prototype);
    assert.deepEqual((await get(withdrawalRelease))?.event, programme);
    assert.deepEqual((await client.send(new GetCommand({ TableName: inventoryTableName, Key, ConsistentRead: true }))).Item, historicalStock);
    assert.deepEqual(await catalog.publishDraft(prototype.tenantId, prototype.eventId, mutation('center-publish')), prototype);
    assert.deepEqual(await reader.findPublished(prototype.slug), programme);
    await assert.rejects(catalog.changeSaleState(prototype.tenantId, prototype.eventId, 'OPEN', mutation('center-resume')), failure('INVALID_SALE_STATE'));
    const audit = await client.send(new QueryCommand({
      TableName: tableName, ConsistentRead: true, KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': `AUDIT#${prototype.tenantId}` },
    }));
    assert.deepEqual(audit.Items?.filter((row: {eventId: string}) => row.eventId === prototype.eventId)
      .map((row: { operation: string }) => row.operation).sort(), ['PAUSE', 'PUBLISH', 'SAVE_DRAFT', 'WITHDRAW_PROTOTYPE_SALE']);
  });
});
