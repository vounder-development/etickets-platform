import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createDynamoCatalog } from '../../packages/adapters/dynamo/src/catalog.ts';
import { createDynamoAdmissionStore } from '../../packages/adapters/dynamo/src/admission.ts';
import { createDynamoGateStore } from '../../packages/adapters/dynamo/src/gate.ts';
import { createDynamoSquadStore } from '../../packages/adapters/dynamo/src/squads.ts';
import { createDynamoHoldExpiryStore } from '../../packages/adapters/dynamo/src/hold-expiry.ts';
import { createDynamoGuestSessions } from '../../packages/adapters/dynamo/src/guest-sessions.ts';
import { inventoryKey } from '../../packages/adapters/dynamo/src/inventory.ts';
import { createDynamoOrderStore, listPrototypeBuyerOrderIds, orderKey, paymentAttemptKey, prototypeTicketKey } from '../../packages/adapters/dynamo/src/orders.ts';
import { createDynamoReservationStore, holdKey, permitKey } from '../../packages/adapters/dynamo/src/reservations.ts';
import { createDynamoSandboxPaymentStore } from '../../packages/adapters/dynamo/src/sandbox-payments.ts';
import { createDynamoPurchaseAccess } from '../../packages/adapters/dynamo/src/purchase-access.ts';
import { createDynamoTicketMutationStore } from '../../packages/adapters/dynamo/src/tickets.ts';
import { demoEvents } from '../../packages/core/src/catalog/application/seed.ts';
import { publicEvent } from '../../packages/core/src/catalog/application/catalog.ts';
import type { EventDetails } from '../../packages/core/src/catalog/domain/event.ts';
import { createHoldExpiry, createPersistentReservations } from '../../packages/core/src/commerce/application/persistent-reservations.ts';
import { createPersistentOrders } from '../../packages/core/src/commerce/application/persistent-orders.ts';
import { accessHash, createPurchaseAccess } from '../../packages/core/src/commerce/application/persistent-access.ts';
import { createSandboxPayments, type SandboxGateway } from '../../packages/core/src/commerce/application/sandbox-payments.ts';
import { createPersistentAdmission } from '../../packages/core/src/admission/application/persistent-admission.ts';
import { createQueueControl, queueConfiguredSale } from '../../packages/core/src/admission/application/queue-control.ts';
import { createPersistentTicketActions } from '../../packages/core/src/fulfillment/application/persistent-tickets.ts';
import { createGateScanner } from '../../packages/core/src/fulfillment/application/gate.ts';
import { createSquads } from '../../packages/core/src/squads/application/squad.ts';
import { createAccessMailWorker } from '../../apps/api/src/access-mail-lambda.ts';
import { createOrganizerHandler } from '../../apps/api/src/organizer.ts';
import { privateSquadDemoEvent, privateSquadEvents } from '../../packages/bootstrap/src/squad-demo-event.ts';

const endpoint = process.env.EPS_DYNAMODB_TEST_ENDPOINT;
const indexName = 'hold-due';
const waitingIndexName = 'waiting';
const startTime = Date.parse('2027-07-08T12:00:00Z');

function fixture(eventId: string, capacity: [number, number]): EventDetails {
  const sample = demoEvents[0];
  return {
    ...sample, eventId, slug: eventId, saleId: `sale-${eventId}`, saleState: 'QUEUED',
    offers: capacity.map((count, index) => ({ ...sample.offers[index], capacity: count })),
  };
}

function selection(event: EventDetails, offer: number, quantity: number) {
  const { offerId, version: offerVersion } = event.offers[offer];
  return { offerId, offerVersion, quantity };
}

function operation(idempotencyKey: string) {
  return { idempotencyKey, actorId: 'fixture-operator', reason: 'Contract DynamoDB Local' };
}

test('DynamoDB Local enforces atomic reservation, replay, replacement and expiry contracts', { skip: !endpoint }, async t => {
  const url = new URL(endpoint!);
  assert.ok(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) &&
    !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
  'EPS_DYNAMODB_TEST_ENDPOINT must be a loopback HTTP origin');
  const require = createRequire(new URL('../../packages/adapters/dynamo/package.json', import.meta.url));
  const { CreateTableCommand, DeleteTableCommand, DynamoDBClient, waitUntilTableExists } = require('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, GetCommand, PutCommand } = require('@aws-sdk/lib-dynamodb');
  const service = new DynamoDBClient({
    endpoint: url.origin, region: 'eu-central-1',
    credentials: { accessKeyId: 'holdtest', secretAccessKey: 'hold-test-local-only' },
  });
  const scope = `eps-hold-contract-${randomUUID()}`;
  const catalogTableName = `${scope}-catalog`;
  const commerceTableName = `${scope}-commerce`;
  const created: string[] = [];
  t.after(async () => {
    try {
      await Promise.all(created.map(TableName => service.send(new DeleteTableCommand({ TableName }))));
    } finally {
      service.destroy();
    }
  });

  for (const TableName of [catalogTableName, commerceTableName]) {
    const attributes = [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }];
    const input = {
      TableName, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
      AttributeDefinitions: attributes,
    };
    if (TableName === commerceTableName) {
      attributes.push({ AttributeName: 'holdShard', AttributeType: 'S' }, { AttributeName: 'holdDueAt', AttributeType: 'N' },
        { AttributeName: 'waitingShard', AttributeType: 'S' }, { AttributeName: 'waitingSort', AttributeType: 'S' });
      Object.assign(input, {
        GlobalSecondaryIndexes: [{
          IndexName: indexName, Projection: { ProjectionType: 'KEYS_ONLY' },
          KeySchema: [{ AttributeName: 'holdShard', KeyType: 'HASH' }, { AttributeName: 'holdDueAt', KeyType: 'RANGE' }],
        }, {
          IndexName: waitingIndexName, Projection: { ProjectionType: 'KEYS_ONLY' },
          KeySchema: [{ AttributeName: 'waitingShard', KeyType: 'HASH' }, { AttributeName: 'waitingSort', KeyType: 'RANGE' }],
        }],
      });
    }
    await service.send(new CreateTableCommand(input));
    created.push(TableName);
    await waitUntilTableExists({ client: service, maxWaitTime: 10, minDelay: 1 }, { TableName });
  }

  const client = DynamoDBDocumentClient.from(service, { marshallOptions: { removeUndefinedValues: true } });
  const catalog = createDynamoCatalog({ tableName: catalogTableName, inventoryTableName: commerceTableName, client });
  let now = startTime;
  const clock = () => now;
  const makeStore = () => createDynamoReservationStore({ catalogTableName, commerceTableName, client });
  const ledger = (store = makeStore()) => createPersistentReservations(store, {
    clock, id: randomUUID, holdMs: 10_000,
  });
  const worker = () => createHoldExpiry(createDynamoHoldExpiryStore({ tableName: commerceTableName, indexName, client }), { clock });
  const makeAdmissionStore = () => createDynamoAdmissionStore({ catalogTableName, commerceTableName, waitingIndexName, client });
  const admission = (store = makeAdmissionStore()) => createPersistentAdmission(store, { clock, id: randomUUID, permitMs: 3_000 });
  const makeOrderStore = () => createDynamoOrderStore({ commerceTableName, client, retentionSeconds: 86_400 });
  const orders = (store = makeOrderStore()) => createPersistentOrders(store, { clock, id: randomUUID });
  const prototypeTenantId = 'eps-purchase-demo';
  const makePrototypeStore = () => createDynamoOrderStore({ commerceTableName, client, retentionSeconds: 86_400, prototypeTenantId });
  const prototypeOrders = (store = makePrototypeStore()) => createPersistentOrders(store, { clock, id: randomUUID, prototypeTenantId });

  async function publish(event: EventDetails) {
    await catalog.saveDraft(event, operation(`draft-${event.eventId}`));
    await catalog.publishDraft(event.tenantId, event.eventId, operation(`publish-${event.eventId}`));
  }

  async function grant(event: EventDetails, sessionId: string) {
    await client.send(new PutCommand({
      TableName: commerceTableName,
      Item: {
        ...permitKey(event.eventId, event.saleId, sessionId),
        kind: 'PERMIT', permitId: randomUUID(), eventId: event.eventId, saleId: event.saleId,
        sessionId, expiresAt: now + 90_000,
      },
    }));
  }

  async function read(Key: { pk: string; sk: string }) {
    const result = await client.send(new GetCommand({ TableName: commerceTableName, Key, ConsistentRead: true }));
    assert.ok(result.Item);
    return result.Item;
  }

  function permit(event: EventDetails, sessionId: string) {
    return read(permitKey(event.eventId, event.saleId, sessionId));
  }

  async function assertStock(event: EventDetails, offerIndex: number, available: number, held: number, sold = 0) {
    const { offerId, version, capacity } = event.offers[offerIndex];
    const row = await read(inventoryKey(event.eventId, offerId, version));
    assert.deepEqual([row.capacity, row.available, row.held, row.sold], [capacity, available, held, sold]);
  }

  await t.test('concurrent expiry workers release a hold exactly once at its deadline', async () => {
    const event = fixture('hold-expiry', [2, 1]);
    await publish(event);
    const buyer = 'expiry-buyer';
    await grant(event, buyer);
    const reservation = await ledger().reserve(buyer, { eventId: event.eventId, ...selection(event, 0, 2) }, 'expiry-hold');
    const deadline = Date.parse(reservation.expiresAt);
    assert.ok(deadline > now);
    const current = await read(holdKey(reservation.reservationId));
    assert.equal(current.holdDueAt, deadline);
    assert.match(current.holdShard, /^HOLD#[0-7]$/);
    now = deadline - 1;
    assert.deepEqual(await ledger().getReservation(buyer, reservation.reservationId), reservation);
    assert.equal((await worker().expireDue()).released, 0);
    now = deadline;
    await assert.rejects(ledger().getReservation(buyer, reservation.reservationId), { code: 'RESERVATION_EXPIRED', status: 409 });
    await assert.rejects(ledger().replaceReservation(buyer, reservation.reservationId, {
      ...selection(event, 0, 1), version: reservation.version,
    }, 'expired-replace'), { code: 'RESERVATION_EXPIRED', status: 409 });
    await assertStock(event, 0, 0, 2);
    const workers = await Promise.all([worker().expireDue(), worker().expireDue()]);
    assert.equal(workers.reduce((total, result) => total + result.released, 0), 1);
    assert.equal(await worker().releaseExpired(reservation.reservationId), false);
    const released = await read(holdKey(reservation.reservationId));
    assert.equal(released.reservation.state, 'RELEASED');
    assert.equal(released.reservation.version, reservation.version + 1);
    assert.equal(released.holdDueAt, undefined);
    assert.equal(released.holdShard, undefined);
    await assertStock(event, 0, 2, 0);
  });

  await t.test('one final unit goes to one valid permit while the rejected permit can choose another offer', async () => {
    const event = fixture('one-final-unit', [1, 1]);
    await publish(event);
    const buyers = ['first-buyer', 'second-buyer'];
    await Promise.all(buyers.map(sessionId => grant(event, sessionId)));
    const input = { eventId: event.eventId, ...selection(event, 0, 1) };
    const attempts = await Promise.allSettled(buyers.map(sessionId => ledger().reserve(sessionId, input, 'last-unit')));
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    const winner = attempts.findIndex(result => result.status === 'fulfilled');
    const loser = 1 - winner;
    const failure = attempts[loser];
    assert.equal(failure.status, 'rejected');
    assert.equal(failure.reason.code, 'OUT_OF_STOCK');
    assert.equal((await permit(event, buyers[winner])).consumedAt, now);
    assert.equal((await permit(event, buyers[loser])).consumedAt, undefined);
    assert.equal((await permit(event, buyers[loser])).reservationId, undefined);
    await assertStock(event, 0, 0, 1);

    const alternative = await ledger().reserve(buyers[loser], { eventId: event.eventId, ...selection(event, 1, 1) }, 'other-offer');
    assert.equal(alternative.offerId, event.offers[1].offerId);
    assert.equal((await permit(event, buyers[loser])).consumedAt, now);
    await assertStock(event, 1, 0, 1);
  });

  await t.test('the same key replays one hold across concurrent services and only the owner can fetch it', async () => {
    const event = fixture('durable-replay', [4, 1]);
    await publish(event);
    const owner = 'repeat-buyer';
    const key = 'repeat-key';
    const input = { eventId: event.eventId, ...selection(event, 0, 2) };
    await grant(event, owner);
    const [first, second] = await Promise.all([ledger().reserve(owner, input, key), ledger().reserve(owner, input, key)]);
    assert.deepEqual(second, first);
    assert.deepEqual(await ledger().reserve(owner, input, key), first);
    assert.deepEqual(await ledger().getReservation(owner, first.reservationId), first);
    await assert.rejects(ledger().reserve(owner, { ...input, quantity: 1 }, key), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
    await assert.rejects(ledger().getReservation('other-buyer', first.reservationId), { code: 'NOT_FOUND', status: 404 });
    await assert.rejects(ledger().getReservation(owner, randomUUID()), { code: 'NOT_FOUND', status: 404 });
    await assertStock(event, 0, 2, 2);
  });

  await t.test('a pause after the sale read invalidates the pending transaction without consuming the permit', async () => {
    const event = fixture('sale-paused-during-reserve', [2, 1]);
    await publish(event);
    const buyer = 'pausing-sale-buyer';
    await grant(event, buyer);
    const input = { eventId: event.eventId, ...selection(event, 0, 1) };
    const store = makeStore();
    let committed: boolean | undefined;
    const racing = ledger({
      ...store,
      async createHold(write) {
        await catalog.changeSaleState(event.tenantId, event.eventId, 'PAUSED', operation('pause-before-hold'));
        committed = await store.createHold(write);
        return committed;
      },
    });
    await assert.rejects(racing.reserve(buyer, input, 'stale-sale'), { code: 'WAITING_ROOM_REQUIRED', status: 409 });
    assert.equal(committed, false);
    assert.equal((await permit(event, buyer)).consumedAt, undefined);
    await assertStock(event, 0, 2, 0);
  });

  await t.test('replacement failure preserves the original hold and permit, then delta and cross-offer changes settle stock', async () => {
    const event = fixture('reservation-replacement', [4, 1]);
    await publish(event);
    const buyer = 'replacing-buyer';
    await grant(event, buyer);
    const original = await ledger().reserve(buyer, { eventId: event.eventId, ...selection(event, 0, 2) }, 'initial-hold');
    const originalPermit = await permit(event, buyer);
    await assert.rejects(ledger().replaceReservation(buyer, original.reservationId, {
      ...selection(event, 1, 2), version: original.version,
    }, 'failed-change'), { code: 'OUT_OF_STOCK', status: 409 });
    assert.deepEqual(await ledger().getReservation(buyer, original.reservationId), original);
    assert.deepEqual(await permit(event, buyer), originalPermit);
    await assertStock(event, 0, 2, 2);
    await assertStock(event, 1, 1, 0);

    const fewer = await ledger().replaceReservation(buyer, original.reservationId, {
      ...selection(event, 0, 1), version: original.version,
    }, 'reduce-quantity');
    assert.equal(fewer.quantity, 1);
    assert.equal(fewer.version, original.version + 1);
    await assertStock(event, 0, 3, 1);
    const more = await ledger().replaceReservation(buyer, original.reservationId, {
      ...selection(event, 0, 3), version: fewer.version,
    }, 'increase-quantity');
    assert.equal(more.quantity, 3);
    assert.equal(more.version, fewer.version + 1);
    await assertStock(event, 0, 1, 3);

    const moved = await ledger().replaceReservation(buyer, original.reservationId, {
      ...selection(event, 1, 1), version: more.version,
    }, 'change-offer');
    assert.equal(moved.reservationId, original.reservationId);
    assert.equal(moved.expiresAt, original.expiresAt);
    assert.equal(moved.offerId, event.offers[1].offerId);
    assert.equal(moved.totalMinor, event.offers[1].unitPriceMinor);
    assert.equal(moved.version, more.version + 1);
    assert.deepEqual(await permit(event, buyer), originalPermit);
    await assertStock(event, 0, 4, 0);
    await assertStock(event, 1, 0, 1);
  });

  await t.test('open admission renews unused expired and released-hold permits after an explicit join', async () => {
    const event = { ...fixture('open-admission', [1, 0]), saleState: 'OPEN' as const };
    await publish(event);
    const buyer = 'open-buyer';
    await assert.rejects(admission().getQueue(buyer, event.eventId), { code: 'WAITING_ROOM_REQUIRED' });
    const results = await Promise.all(Array.from({ length: 5 }, () => admission().joinQueue(buyer, event.eventId)));
    assert.ok(results.every(result => result.state === 'ADMITTED' && result.permitExpiresAt === results[0].permitExpiresAt));
    const previous = await permit(event, buyer);
    now = previous.expiresAt;
    assert.equal((await admission().getQueue(buyer, event.eventId)).state, 'EXPIRED');
    assert.deepEqual(await permit(event, buyer), previous);
    assert.equal((await admission().joinQueue(buyer, event.eventId)).state, 'ADMITTED');
    const renewed = await permit(event, buyer);
    assert.notEqual(renewed.permitId, previous.permitId);
    const hold = await ledger().reserve(buyer, { eventId: event.eventId, ...selection(event, 0, 1) }, 'admission-hold');
    assert.equal(hold.quantity, 1);
    now = renewed.expiresAt;
    const resumed = await admission().joinQueue(buyer, event.eventId);
    assert.equal(resumed.state, 'ADMITTED');
    assert.equal(resumed.reservationId, hold.reservationId);
    assert.equal((await admission().getQueue(buyer, event.eventId)).reservationId, hold.reservationId);
    await assert.rejects(admission().getQueue('other-buyer', event.eventId), { code: 'WAITING_ROOM_REQUIRED' });
    assert.equal((await permit(event, buyer)).permitId, renewed.permitId);
    assert.equal((await permit(event, buyer)).reservationId, hold.reservationId);

    now = Date.parse(hold.expiresAt);
    const expiredHold = await admission().joinQueue(buyer, event.eventId);
    assert.equal(expiredHold.state, 'EXPIRED');
    assert.equal(expiredHold.reservationId, undefined);
    assert.equal((await permit(event, buyer)).permitId, renewed.permitId);
    const store = makeAdmissionStore();
    const stale = admission({ ...store, async readReservation(id) {
      const reservation = await store.readReservation(id);
      return reservation && { ...reservation, state: 'RELEASED' };
    } });
    await assert.rejects(stale.joinQueue(buyer, event.eventId), { code: 'ADMISSION_BUSY' });
    assert.equal((await permit(event, buyer)).permitId, renewed.permitId);

    assert.equal(await worker().releaseExpired(hold.reservationId), true);
    await admission().getQueue(buyer, event.eventId);
    assert.equal((await permit(event, buyer)).permitId, renewed.permitId);
    const rejoined = await Promise.all(Array.from({ length: 4 }, () => admission().joinQueue(buyer, event.eventId)));
    assert.ok(rejoined.every(result => result.state === 'ADMITTED' && result.permitExpiresAt === rejoined[0].permitExpiresAt));
    const recycled = await permit(event, buyer);
    assert.notEqual(recycled.permitId, renewed.permitId);
    assert.equal(recycled.reservationId, undefined);
    const input = { eventId: event.eventId, ...selection(event, 0, 1) };
    assert.deepEqual(await ledger().reserve(buyer, input, 'admission-hold'), hold);
    assert.equal((await permit(event, buyer)).consumedAt, undefined);
    const fresh = await ledger().reserve(buyer, input, 'fresh-admission-hold');
    assert.notEqual(fresh.reservationId, hold.reservationId);
    assert.equal((await permit(event, buyer)).reservationId, fresh.reservationId);
    assert.deepEqual(await ledger().reserve(buyer, input, 'admission-hold'), hold);
  });

  await t.test('queued admission polls inertly and ticks one durable FIFO permit per minute across workers', async () => {
    const event = fixture('fifo-admission', [3, 1]);
    await publish(event);
    now = startTime;
    const first = 'z-earlier';
    const second = 'a-later';
    assert.equal((await admission().joinQueue(first, event.eventId)).state, 'WAITING');
    now++;
    assert.equal((await admission().joinQueue(second, event.eventId)).state, 'WAITING');
    assert.equal((await admission().getQueue(first, event.eventId)).state, 'WAITING');
    assert.equal(await makeStore().readPermit(event.eventId, event.saleId, first), undefined);
    const grants = await Promise.all([admission().tick(event.eventId, startTime), admission().tick(event.eventId, startTime)]);
    assert.equal(grants[0] + grants[1], 1);
    assert.equal((await admission().getQueue(first, event.eventId)).state, 'ADMITTED');
    assert.equal((await admission().getQueue(second, event.eventId)).state, 'WAITING');
    const issued = await permit(event, first);
    assert.equal(issued.waitingShard, undefined);
    assert.equal(issued.waitingSort, undefined);
    now = issued.expiresAt;
    assert.equal((await admission().joinQueue(first, event.eventId)).state, 'WAITING');
    assert.equal(await admission().tick(event.eventId, startTime), 0);
    now = startTime + 60_000;
    assert.equal(await admission().tick(event.eventId, startTime), 0);
    assert.equal(await admission().tick(event.eventId), 1);
    assert.equal((await admission().getQueue(second, event.eventId)).state, 'ADMITTED');
    assert.equal((await admission().getQueue(first, event.eventId)).state, 'WAITING');
  });

  await t.test('waiting Room tick checks stock and revalidates that the sale is still queued at commit', async () => {
    const event = fixture('paused-queue-tick', [1, 0]);
    await publish(event);
    const buyer = 'queued-buyer';
    await admission().joinQueue(buyer, event.eventId);
    const standby = makeAdmissionStore();
    const racing = admission({ ...standby, async writeEntry(change) {
      await catalog.changeSaleState(event.tenantId, event.eventId, 'PAUSED', operation('pause-before-grant'));
      return standby.writeEntry(change);
    } });
    assert.equal(await racing.tick(event.eventId), 0);
    assert.equal((await admission().getQueue(buyer, event.eventId)).state, 'PAUSED');
    assert.equal(await makeStore().readPermit(event.eventId, event.saleId, buyer), undefined);
    await catalog.changeSaleState(event.tenantId, event.eventId, 'OPEN', operation('resume-before-grant'));
    assert.equal(await admission().tick(event.eventId), 1);
    await ledger().reserve(buyer, { eventId: event.eventId, ...selection(event, 0, 1) }, 'queued-hold');
    const other = 'queued-after-hold';
    assert.equal((await admission().joinQueue(other, event.eventId)).state, 'WAITING');
    assert.equal(await admission().tick(event.eventId), 0);
    assert.equal((await admission().getQueue(other, event.eventId)).state, 'WAITING');
  });

  await t.test('an audited operator pause fences a concurrent tick and preserves holds and FIFO', async () => {
    const event = { ...fixture('operator-admission', [3, 0]), saleState: 'OPEN' as const };
    await publish(event);
    const operator = 'sales-operator';
    const scope = { eventId: event.eventId, saleId: event.saleId };
    await client.send(new PutCommand({ TableName: commerceTableName,
      Item: { pk: `SALES_OPERATOR#${operator}`, sk: `EVENT#${event.eventId}`, kind: 'SALES_OPERATOR' } }));
    now = startTime;
    const configuredEvents = new Set([event.eventId]);
    const dynamo = makeAdmissionStore();
    const store = { ...dynamo, async readSale(eventId: string) {
      const current = await dynamo.readSale(eventId);
      return current && { ...current, event: queueConfiguredSale(current.event, configuredEvents) };
    } };
    const queued = admission(store);
    const controls = createQueueControl(store, clock);
    const initial = { ...scope, paused: false, version: 0, name: event.name };
    const pause = { saleId: event.saleId, paused: true, reason: 'Procesator degradat', version: 0 };
    assert.deepEqual(await controls.list(operator), [{ ...initial, activity: { permitsIssued: 0, windowSeconds: 300 } }]);
    assert.deepEqual(await controls.list('other-operator'), []);
    await assert.rejects(controls.update('other-operator', event.eventId, pause, 'pause-key'), { code: 'FORBIDDEN' });
    await grant(event, 'admitted-buyer');
    assert.equal((await queued.joinQueue('first-waiter', event.eventId)).state, 'WAITING');
    now++;
    let attemptedGrant = false;
    const racing = admission({ ...store, async writeEntry(input) {
      attemptedGrant = true;
      await controls.update(operator, event.eventId, pause, 'pause-key');
      return store.writeEntry(input);
    } });
    assert.equal(await racing.tick(event.eventId), 0);
    assert.equal(attemptedGrant, true);
    assert.equal((await controls.list(operator))[0].activity.permitsIssued, 0);
    const paused = { ...initial, paused: true, version: 1, reason: pause.reason, updatedAt: new Date(now).toISOString() };
    assert.deepEqual(await controls.update(operator, event.eventId, pause, 'pause-key'), paused);
    await assert.rejects(controls.update(operator, event.eventId, { ...pause, reason: 'Alt motiv' }, 'pause-key'), { code: 'IDEMPOTENCY_CONFLICT' });
    assert.equal((await queued.getQueue('first-waiter', event.eventId)).state, 'PAUSED');
    now++;
    assert.equal((await queued.joinQueue('second-waiter', event.eventId)).state, 'PAUSED');
    assert.equal(await queued.tick(event.eventId), 0);
    assert.equal((await queued.getQueue('admitted-buyer', event.eventId)).state, 'ADMITTED');
    const hold = await ledger().reserve('admitted-buyer', { eventId: event.eventId, ...selection(event, 0, 1) }, 'hold-during-pause');
    assert.equal((await queued.getQueue('admitted-buyer', event.eventId)).reservationId, hold.reservationId);
    const audit = await read({ pk: `ADMISSION#${event.eventId}#${event.saleId}`, sk: `CHANGE#${operator}#pause-key` });
    assert.equal(audit.operatorId, operator);
    assert.deepEqual(audit.change.input, pause);
    const resume = { saleId: event.saleId, paused: false, reason: 'Procesator disponibil', version: 1 };
    await assert.rejects(controls.update(operator, event.eventId, { ...resume, version: 0 }, 'stale-key'), { code: 'QUEUE_CONTROL_CHANGED' });
    await controls.update(operator, event.eventId, resume, 'resume-key');
    assert.equal(await queued.tick(event.eventId), 1);
    assert.equal(await queued.tick(event.eventId), 0);
    assert.deepEqual((await controls.list(operator))[0].activity,
      { permitsIssued: 1, windowSeconds: 300, lastPermitAt: new Date(now).toISOString() });
    assert.equal((await queued.getQueue('first-waiter', event.eventId)).state, 'ADMITTED');
    assert.equal((await queued.getQueue('second-waiter', event.eventId)).state, 'WAITING');
    const legacyWindow = String(startTime - 60_000).padStart(16, '0');
    await client.send(new PutCommand({ TableName: commerceTableName,
      Item: { pk: `TICK#${event.eventId}#${event.saleId}`, sk: `WINDOW#${legacyWindow}`, kind: 'ADMISSION_TICK' } }));
    assert.equal((await controls.list(operator))[0].activity.permitsIssued, 2);
    now += 5 * 60_000;
    assert.deepEqual((await controls.list(operator))[0].activity, { permitsIssued: 0, windowSeconds: 300 });
    configuredEvents.clear();
    await assert.rejects(queued.getQueue('second-waiter', event.eventId), { code: 'WAITING_ROOM_REQUIRED' });
    assert.equal((await queued.joinQueue('second-waiter', event.eventId)).state, 'ADMITTED');
  });

  await t.test('adaptive batches recover from a projection outage and fence duplicate five-second windows', async () => {
    const event = fixture('adaptive-batches', [6, 0]);
    await publish(event);
    now = startTime;
    let available = false;
    let snapshot: { generatedAt: number; sessions: string[] } | undefined;
    const store = makeAdmissionStore();
    const adaptive = createPersistentAdmission(store, { clock, id: randomUUID, adaptiveEvents: new Set([event.eventId]), projection: {
      async publish(_sale, next) { if (!available) throw new Error('cache offline'); snapshot = next; },
      async read({ sessionId }) {
        if (!available || !snapshot) return;
        const position = snapshot.sessions.indexOf(sessionId) + 1;
        return { generatedAt: snapshot.generatedAt, ...(position ? { position } : {}) };
      },
    } });
    const buyers = Array.from({ length: 7 }, (_, index) => `adaptive-${index}`);
    for (const id of buyers) { await adaptive.joinQueue(id, event.eventId); now++; }
    const limits = () => ({ operatorRatePerSecond: 2, merchantRatePerSecond: 2,
      health: { observedAt: now, checkoutErrorRate: 0, checkoutP95Ms: 20, unclearOrders: 0, oldestUnclearMs: 0 } });
    assert.equal(await adaptive.tickBatch(event.eventId, now, limits()), 0);
    assert.equal((await adaptive.getQueue(buyers[0], event.eventId)).state, 'PAUSED');
    available = true;
    for (let recovery = 0; recovery < 2; recovery++) {
      now += 5000;
      assert.equal(await adaptive.tickBatch(event.eventId, now, limits()), 0);
    }
    now += 5000;
    const committed = await Promise.all([adaptive.tickBatch(event.eventId, now, limits()), adaptive.tickBatch(event.eventId, now, limits())]);
    assert.equal(committed[0] + committed[1], 5);
    for (const buyer of buyers.slice(0, 5)) assert.equal((await adaptive.getQueue(buyer, event.eventId)).state, 'ADMITTED');
    const waiting = await adaptive.getQueue(buyers[5], event.eventId);
    assert.equal(waiting.state, 'WAITING');
    assert.ok(waiting.positionEstimate);
    assert.ok(waiting.etaRange);
    now += 5000;
    assert.equal(await adaptive.tickBatch(event.eventId, now, limits()), 1);
    assert.equal((await adaptive.getQueue(buyers[6], event.eventId)).state, 'WAITING');
    available = false;
    now += 5000;
    assert.equal(await adaptive.tickBatch(event.eventId, now, limits()), 0);
    assert.equal((await adaptive.getQueue(buyers[6], event.eventId)).state, 'PAUSED');
    assert.equal((await adaptive.getQueue(buyers[0], event.eventId)).state, 'ADMITTED');
  });

  await t.test('organizers publish tenant-scoped drafts and preserve inventory when repricing', async () => {
    const { tenantId, ...event } = { ...fixture('organizer-offers', [3, 0]), saleState: 'OPEN' as const };
    const manage = createOrganizerHandler(catalog, async actor => actor === 'event-owner' ? tenantId : actor === 'foreign-owner' ? 'foreign-tenant' : undefined);
    const url = new URL('https://events.example.test/v1/admin/organizer/events');
    const payload = { event, reason: 'Salvare inițială', revision: 0 };
    await assert.rejects(manage({ operation: 'draft' }, 'fan', url, payload, 'draft-guest'), { code: 'FORBIDDEN' });
    await manage({ operation: 'draft' }, 'event-owner', url, payload, 'draft-first');
    const action = { operation: 'publish' as const, eventId: event.eventId };
    const publishData = { reason: 'Deschide vânzarea', revision: 1 };
    await assert.rejects(manage(action, 'foreign-owner', url, publishData, 'publish-foreign'), { code: 'NOT_FOUND' });
    assert.equal(await catalog.findPublished(event.eventId), undefined);
    await manage(action, 'event-owner', url, publishData, 'publish-owned');
    assert.equal((await catalog.findPublished(event.eventId))?.tenantId, tenantId);
    await grant({ ...event, tenantId }, 'organizer-ticket-buyer');
    const hold = await ledger().reserve('organizer-ticket-buyer', { eventId: event.eventId, ...selection({ ...event, tenantId }, 0, 1) }, 'organizer-active-hold');
    const offers = { operation: 'offers' as const, eventId: event.eventId };
    const reprice = { reason: 'Tarif actualizat', revision: 2, prices: [{ offerId: event.offers[0].offerId, unitPriceMinor: 6000 }] };
    await assert.rejects(manage(offers, 'event-owner', url, reprice, 'reprice-held'), { code: 'INVENTORY_HELD' });
    now = Date.parse(hold.expiresAt);
    assert.equal(await worker().releaseExpired(hold.reservationId), true);
    await manage(offers, 'event-owner', url, reprice, 'reprice-valid');
    const revised = (await catalog.findPublished(event.eventId))!;
    assert.equal(revised.offers[0].version, event.offers[0].version + 1);
    assert.equal(revised.offers[0].unitPriceMinor, 6000);
    await assertStock(revised, 0, 3, 0);
  });

  await t.test('once the hold is released, a queued buyer rejoins behind waiting sessions', async () => {
    const event = fixture('queue-after-release', [2, 0]);
    await publish(event);
    now = startTime;
    const first = 'first-buyer';
    const second = 'next-buyer';
    await admission().joinQueue(first, event.eventId);
    now++;
    await admission().joinQueue(second, event.eventId);
    assert.equal(await admission().tick(event.eventId), 1);
    const hold = await ledger().reserve(first, { eventId: event.eventId, ...selection(event, 0, 1) }, 'queued-first-hold');
    now = Date.parse(hold.expiresAt);
    assert.equal((await admission().joinQueue(first, event.eventId)).state, 'EXPIRED');
    assert.equal(await worker().releaseExpired(hold.reservationId), true);
    assert.equal((await admission().joinQueue(first, event.eventId)).state, 'WAITING');
    assert.equal(await makeStore().readPermit(event.eventId, event.saleId, first), undefined);
    now = startTime + 60_000;
    assert.equal(await admission().tick(event.eventId), 1);
    assert.equal((await admission().getQueue(second, event.eventId)).state, 'ADMITTED');
    assert.equal((await admission().getQueue(first, event.eventId)).state, 'WAITING');
  });

  await t.test('other hold states, foreign hold links and legacy consumed permits cannot be recycled', async () => {
    const event = { ...fixture('unavailable-permit-links', [2, 0]), saleState: 'OPEN' as const };
    await publish(event);
    const buyer = 'non-recyclable-buyer';
    await admission().joinQueue(buyer, event.eventId);
    const hold = await ledger().reserve(buyer, { eventId: event.eventId, ...selection(event, 0, 1) }, 'protected-hold');
    const linked = await permit(event, buyer);
    const original = await read(holdKey(hold.reservationId));
    now = Date.parse(hold.expiresAt);
    for (const change of [{ state: 'PAYMENT_PENDING' }, { state: 'SOLD' }, { state: 'RELEASED', sessionId: 'not-the-owner' }]) {
      await client.send(new PutCommand({ TableName: commerceTableName, Item: { ...original, reservation: { ...original.reservation, ...change } } }));
      const status = await admission().joinQueue(buyer, event.eventId);
      assert.equal(status.state, change.state === 'PAYMENT_PENDING' ? 'EXPIRED' : 'ADMITTED');
      assert.equal(status.reservationId, undefined);
      assert.deepEqual(await permit(event, buyer), linked);
    }
    await client.send(new PutCommand({ TableName: commerceTableName, Item: { ...linked, reservationId: undefined } }));
    assert.equal((await admission().joinQueue(buyer, event.eventId)).state, 'ADMITTED');
    assert.equal((await permit(event, buyer)).permitId, linked.permitId);
    assert.equal((await permit(event, buyer)).reservationId, undefined);
  });

  await t.test('order attaches once, preserves allocated stock and projects a private pending payment without starting it', async () => {
    const event = fixture('pending-cash-safe-order', [3, 0]);
    await publish(event);
    const actor = { sessionId: 'order-session', customerId: 'order-customer' };
    await grant(event, actor.sessionId);
    const selected = await ledger().reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 2) }, 'order-selection');
    const input = { reservationId: selected.reservationId, reservationVersion: selected.version,
      buyer: { email: ' ANA@EXAMPLE.TEST ', firstName: ' Ana ', lastName: ' Popescu ' } };
    await assert.rejects(orders().startOrder({ sessionId: 'unknown-session' }, input, 'unowned-order'), { code: 'NOT_FOUND' });
    const replies = await Promise.all(['first-order', 'first-order', 'parallel-order'].map(key => orders().startOrder(actor, input, key)));
    const [summary] = replies;
    assert.ok(replies.every(result => result.orderId === summary.orderId));
    assert.equal(summary.status, 'PAYMENT_STARTING');
    assert.equal(summary.paymentStatus, 'NOT_STARTED');
    assert.equal(summary.nextAction, 'NONE');
    assert.equal(summary.totalMinor, selected.totalMinor);
    assert.equal('paymentRedirectUrl' in summary, false);
    assert.equal('buyer' in summary, false);
    const storedOrder = await read(orderKey(summary.orderId));
    const { order } = storedOrder;
    assert.deepEqual(order.buyer, { email: 'ana@example.test', firstName: 'Ana', lastName: 'Popescu' });
    const storedAttempt = await read(paymentAttemptKey(summary.orderId, order.attemptId));
    const { attempt } = storedAttempt;
    assert.deepEqual(attempt, { id: order.attemptId, orderId: order.id, amountMinor: order.amountMinor, currency: 'RON',
      status: 'PAYMENT_STARTING', createdAt: order.createdAt });
    const ttlAt = Math.ceil(Date.parse(selected.expiresAt) / 1000) + 86_400;
    assert.equal(storedOrder.ttlAt, ttlAt);
    assert.equal(storedAttempt.ttlAt, ttlAt);
    assert.equal((await read({ pk: `ORDER_RECEIPT#${actor.sessionId}`, sk: 'CREATE#first-order' })).ttlAt, ttlAt);
    assert.equal((await read({ pk: `ORDER_RECEIPT#${actor.sessionId}`, sk: 'CREATE#parallel-order' })).ttlAt, ttlAt);
    const attached = await read(holdKey(selected.reservationId));
    assert.equal(attached.reservation.orderId, summary.orderId);
    assert.equal(attached.reservation.state, 'ACTIVE');
    assert.equal(attached.reservation.version, selected.version + 1);
    assert.equal(attached.holdDueAt, Date.parse(selected.expiresAt));
    await assertStock(event, 0, 1, 2);
    const changed = { ...input, buyer: { ...input.buyer, email: 'new-buyer@example.test' } };
    await assert.rejects(orders().startOrder(actor, changed, 'parallel-order'), { code: 'IDEMPOTENCY_CONFLICT' });
    await assert.rejects(orders().startOrder(actor, changed, 'different-buyer'), { code: 'ORDER_EXISTS' });
    await assert.rejects(orders().getOrder({ sessionId: 'other-session', verifiedEmail: 'ana@example.test' }, summary.orderId), { code: 'NOT_FOUND' });
    assert.deepEqual(await orders().getOrder({ sessionId: 'new-cookie', customerId: actor.customerId }, summary.orderId), summary);
    await assert.rejects(ledger().replaceReservation(actor.sessionId, selected.reservationId, {
      ...selection(event, 0, 1), version: attached.reservation.version,
    }, 'order-replace-blocked'), { code: 'RESERVATION_CHANGED' });

    now = Date.parse(selected.expiresAt);
    const ended = await orders().getOrder(actor, summary.orderId);
    assert.equal(ended.status, 'EXPIRED');
    assert.equal(ended.nextAction, 'NONE');
    assert.equal(await worker().releaseExpired(selected.reservationId), true);
    await assertStock(event, 0, 3, 0);
    assert.deepEqual(await orders().startOrder(actor, input, 'first-order'), ended);
  });

  await t.test('a concurrent replacement or expiration wins before order attachment without leaving payment attempts', async () => {
    const event = fixture('order-hold-races', [5, 0]);
    await publish(event);
    for (const winner of ['replace', 'expire']) {
      const actor = { sessionId: `order-race-${winner}` };
      await grant(event, actor.sessionId);
      const hold = await ledger().reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 1) }, `hold-${winner}`);
      const store = makeOrderStore();
      let failedOrderId: string | undefined;
      let failedAttemptId: string | undefined;
      const racing = orders({ ...store, async createOrder(write) {
        failedOrderId = write.order.id;
        failedAttemptId = write.attempt.id;
        if (winner === 'replace') {
          await ledger().replaceReservation(actor.sessionId, hold.reservationId, { ...selection(event, 0, 2), version: hold.version }, 'racing-edit');
        } else {
          now = Date.parse(hold.expiresAt);
          assert.equal(await worker().releaseExpired(hold.reservationId), true);
        }
        assert.equal(await store.createOrder(write), false);
        return false;
      } });
      const key = `order-${winner}`;
      await assert.rejects(racing.startOrder(actor, {
        reservationId: hold.reservationId, reservationVersion: hold.version,
        buyer: { email: 'ana@example.test', firstName: 'Ana', lastName: 'Popescu' },
      }, key), { code: winner === 'replace' ? 'RESERVATION_CHANGED' : 'RESERVATION_EXPIRED' });
      assert.ok(failedOrderId && failedAttemptId);
      assert.equal(await store.readOrder(failedOrderId), undefined);
      assert.equal(await store.readReceipt({ sessionId: actor.sessionId, idempotencyKey: key }), undefined);
      assert.equal((await client.send(new GetCommand({
        TableName: commerceTableName, Key: paymentAttemptKey(failedOrderId, failedAttemptId), ConsistentRead: true,
      }))).Item, undefined);
      assert.equal((await store.readReservation(hold.reservationId))?.orderId, undefined);
    }
  });

  await t.test('prototype checkout atomically sells a hold once and issues session-private tickets', async () => {
    const event = { ...fixture('prototype-capture', [3, 1]), tenantId: prototypeTenantId,
      policy: { assignmentRequired: false, onlineCheckInRequired: false } };
    await publish(event);
    const actor = { sessionId: 'prototype-capture-session', customerId: 'ignored-customer' };
    await grant(event, actor.sessionId);
    const selected = await ledger().reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 2) }, 'prototype-selection');
    const input = { reservationId: selected.reservationId, reservationVersion: selected.version,
      buyer: { email: 'ana@example.test', firstName: 'Ana', lastName: 'Popescu' } };
    const foreignTenant = 'other-prototype-tenant';
    const otherPrototype = createPersistentOrders(createDynamoOrderStore({ commerceTableName, client, prototypeTenantId: foreignTenant }), {
      clock, id: randomUUID, prototypeTenantId: foreignTenant,
    });
    await assert.rejects(otherPrototype.startOrder(actor, input, 'other-prototype-pay'), { code: 'NOT_FOUND' });
    await assertStock(event, 0, 1, 2);
    const [summary, sameReceipt, sameOrder] = await Promise.all(['prototype-pay', 'prototype-pay', 'prototype-parallel'].map(key =>
      prototypeOrders().startOrder(actor, input, key)));
    assert.deepEqual(sameReceipt, summary);
    assert.deepEqual(sameOrder, summary);
    assert.equal(summary.status, 'TICKETS_READY');
    assert.equal(summary.paymentStatus, 'CAPTURED');
    assert.equal(summary.nextAction, 'VIEW_TICKETS');
    assert.equal(summary.totalMinor, selected.totalMinor);
    assert.equal('paymentRedirectUrl' in summary, false);
    await assertStock(event, 0, 1, 0, 2);
    await assertStock(event, 1, 1, 0);
    const orderRow = await read(orderKey(summary.orderId));
    assert.equal(orderRow.order.customerId, undefined);
    const matchingAccount = { sessionId: 'verified-buyer-session', customerId: 'verified-buyer', verifiedEmail: input.buyer.email };
    assert.ok((await listPrototypeBuyerOrderIds(commerceTableName, input.buyer.email, client)).includes(summary.orderId));
    assert.deepEqual(await prototypeOrders().getOrder(matchingAccount, summary.orderId), summary);
    const { attempt } = await read(paymentAttemptKey(summary.orderId, orderRow.order.attemptId));
    assert.equal(attempt.status, 'CAPTURED');
    assert.equal(attempt.method, 'PROTOTYPE');
    const hold = await read(holdKey(selected.reservationId));
    assert.equal(hold.reservation.state, 'SOLD');
    assert.equal(hold.reservation.orderId, summary.orderId);
    assert.equal(hold.holdShard, undefined);
    assert.equal(hold.holdDueAt, undefined);
    const tickets = await prototypeOrders().getOrderTickets(actor, summary.orderId);
    assert.equal(tickets.length, 2);
    assert.equal(new Set(tickets.map(ticket => ticket.ticketId)).size, 2);
    const unauthorized = { ...actor, sessionId: 'other-prototype-session' };
    await assert.rejects(prototypeOrders().getOrder(unauthorized, summary.orderId), { code: 'NOT_FOUND' });
    await assert.rejects(prototypeOrders().getOrderTickets(unauthorized, summary.orderId), { code: 'NOT_FOUND' });
    await assert.rejects(orders().getOrder(actor, summary.orderId), { code: 'NOT_FOUND' });
    for (const ticket of tickets) {
      assert.equal(ticket.orderId, summary.orderId);
      assert.equal(ticket.admissionStatus, 'READY');
      assert.equal('qrCredential' in ticket, false);
      assert.equal(ticket.ticketId.includes(summary.orderId), false);
      const detail = await prototypeOrders().getTicket(actor, ticket.ticketId);
      assert.match(detail.qrCredential ?? '', /^EPS-PROTOTYPE-[A-Za-z0-9_-]{43}$/u);
      assert.deepEqual(await prototypeOrders().getTicket(matchingAccount, ticket.ticketId), detail);
      assert.equal((await read(prototypeTicketKey(ticket.ticketId))).ttlAt, orderRow.ttlAt);
      await assert.rejects(prototypeOrders().getTicket(unauthorized, ticket.ticketId), { code: 'NOT_FOUND' });
    }
    now = Date.parse(selected.expiresAt);
    assert.equal(await worker().releaseExpired(selected.reservationId), false);
    assert.deepEqual(await prototypeOrders().getOrder(actor, summary.orderId), summary);
    assert.deepEqual(await prototypeOrders().startOrder(actor, input, 'prototype-pay'), summary);
    assert.deepEqual(await prototypeOrders().getOrderTickets(actor, summary.orderId), tickets);
  });

  await t.test('repeat checkout works after a completed order and immediately releases an expired hold', async () => {
    const event = { ...fixture('repeat-open-sale', [5, 0]), tenantId: prototypeTenantId, saleState: 'OPEN' as const };
    await publish(event);
    const buyer = { sessionId: 'repeat-sale-buyer' };
    const queue = createPersistentAdmission(makeAdmissionStore(), { clock, id: randomUUID, allowRepeatOrders: true,
      releaseExpiredHold: worker().releaseExpired });
    const reserve = (key: string) => ledger().reserve(buyer.sessionId, { eventId: event.eventId, ...selection(event, 0, 1) }, key);
    assert.equal((await queue.joinQueue(buyer.sessionId, event.eventId)).state, 'ADMITTED');
    const first = await reserve('repeat-first-hold');
    const order = await prototypeOrders().startOrder(buyer, { reservationId: first.reservationId, reservationVersion: first.version,
      buyer: { email: 'repeat@example.test', firstName: 'Ana', lastName: 'Test' } }, 'repeat-purchase');
    const again = await queue.joinQueue(buyer.sessionId, event.eventId);
    assert.equal(again.state, 'ADMITTED');
    assert.equal(again.reservationId, undefined);
    const second = await reserve('repeat-second-hold');
    now = Date.parse(second.expiresAt);
    assert.equal((await queue.getQueue(buyer.sessionId, event.eventId)).state, 'EXPIRED');
    assert.equal((await queue.joinQueue(buyer.sessionId, event.eventId)).state, 'ADMITTED');
    const third = await reserve('repeat-third-hold');
    assert.notEqual(third.reservationId, second.reservationId);
    assert.equal((await read(holdKey(second.reservationId))).reservation.state, 'RELEASED');
    assert.equal((await prototypeOrders().getOrder(buyer, order.orderId)).status, 'TICKETS_READY');
    await assertStock(event, 0, 3, 1, 1);
  });

  await t.test('mail grants are durable, revocable and isolated between the buyer and the invitee', async () => {
    const event = { ...fixture('access-delivery', [4, 0]), tenantId: prototypeTenantId, saleState: 'OPEN' as const };
    await publish(event);
    const buyer = { sessionId: 'email-buyer' };
    const orderService = prototypeOrders();
    const buyEmail = 'buyer@example.test';
    const inviteEmail = 'guest@example.test';
    await grant(event, buyer.sessionId);
    const held = await ledger().reserve(buyer.sessionId, { eventId: event.eventId, ...selection(event, 0, 2) }, 'email-hold');
    const order = await orderService.startOrder(buyer, { reservationId: held.reservationId, reservationVersion: held.version,
      buyer: { email: buyEmail, firstName: 'Ana', lastName: 'Test' } }, 'email-order');
    const [ticket, sibling] = await orderService.getOrderTickets(buyer, order.orderId);
    const store = createDynamoPurchaseAccess({ commerceTableName, accountsTableName: catalogTableName, client });
    const guests = createDynamoGuestSessions({ tableName: catalogTableName, client });
    const service = createPurchaseAccess(store, { clock, ownOrder: orderService.getOrder, ownTicket: orderService.ownedTicket });

    const outbound = new Map<string, { recipient: string; url: URL; subject: string; text: string }>();
    const worker = createAccessMailWorker({
      store, origin: 'https://eps.example.test', clock,
      async tokenFor(id) { return accessHash('test-only-token:' + id); },
      async send(mail, content) {
        assert.ok(!outbound.has(mail.id));
        const url = new URL(content.text.match(/https:\/\/\S+/u)![0]);
        outbound.set(mail.id, { recipient: mail.recipient, url, ...content });
        return 'provider-' + mail.id;
      },
      async publish(ids) {
        const result = await worker({ Records: ids.map(id => ({ messageId: id, body: JSON.stringify({ id }) })) });
        assert.deepEqual(result, { batchItemFailures: [] });
      },
    });
    const flush = () => worker({ operation: 'dispatch' });
    async function visitor(sessionId: string) {
      const rotation = { sessionId, previousHash: randomUUID(), nextHash: randomUUID(), expiresAt: now + 86_400_000 };
      await guests.create(rotation.previousHash, { sessionId, expiresAt: rotation.expiresAt });
      return rotation;
    }
    const token = (url: URL) => new URLSearchParams(url.hash.slice(1)).get('token')!;

    assert.deepEqual(await service.requestOrder({ email: inviteEmail, orderReference: order.orderReference }), { accepted: true });
    await flush();
    assert.equal(outbound.size, 0);
    await service.requestOrder({ email: buyEmail, orderReference: order.orderReference.toLowerCase() });
    await service.requestOrder({ email: buyEmail, orderReference: order.orderReference });
    await flush();
    assert.equal(outbound.size, 1);
    const [[deliveryId, delivery]] = [...outbound];
    assert.equal(delivery.recipient, buyEmail);
    assert.equal(delivery.url.pathname, '/order-access/');
    assert.equal(delivery.url.search, '');
    assert.equal((await read({ pk: 'MAIL#' + deliveryId, sk: 'CURRENT' })).status, 'SENT');
    await worker({ Records: [{ messageId: 'feedback', body: JSON.stringify({ eventType: 'Delivery',
      mail: { messageId: 'provider-' + deliveryId, tags: { eps_delivery: [deliveryId] } } }) }] });
    assert.equal((await read({ pk: 'MAIL#' + deliveryId, sk: 'CURRENT' })).status, 'DELIVERED');
    const recovery = { sessionId: 'recovering-buyer' };
    const recoveryRotation = await visitor(recovery.sessionId);
    const { intent } = await service.prepare(recovery, 'ORDER_ACCESS', token(delivery.url));
    await assert.rejects(service.claimOrder({ sessionId: 'bad-session' }, { mode: 'VIEW', intent }, recoveryRotation), { code: 'NOT_FOUND' });
    await assert.rejects(orderService.getOrder(recovery, order.orderId), { code: 'NOT_FOUND' });
    assert.deepEqual(await service.claimOrder(recovery, { mode: 'VIEW', intent }, recoveryRotation), { orderId: order.orderId });
    assert.equal(await guests.read(recoveryRotation.previousHash, clock()), undefined);
    assert.equal((await guests.read(recoveryRotation.nextHash, clock()))?.sessionId, recovery.sessionId);
    await assert.rejects(service.claimOrder(recovery, { mode: 'VIEW', token: token(delivery.url) }, recoveryRotation), { code: 'NOT_FOUND' });
    const scopedBuyer = await service.scopeOrder(recovery, order.orderId);
    assert.equal((await orderService.getOrder(scopedBuyer, order.orderId)).orderId, order.orderId);
    const attached = { ...recovery, customerId: 'email-account', verifiedEmail: buyEmail };
    await service.claimOrder(attached, { mode: 'ATTACH', orderId: order.orderId },
      { ...recoveryRotation, previousHash: recoveryRotation.nextHash, nextHash: randomUUID() });
    assert.equal((await store.readOrder(order.orderId))?.customerId, attached.customerId);

    const first = await service.invite(recovery, ticket.ticketId, { email: inviteEmail, version: ticket.version }, 'invite-one');
    await flush();
    const firstMail = outbound.get(first.invitationId)!;
    assert.equal(firstMail.url.pathname, '/ticket-invitation/');
    await service.revoke(recovery, ticket.ticketId, first.invitationId);
    const newVersion = (await store.readTicket(ticket.ticketId))!.version;
    await assert.rejects(service.invite(recovery, ticket.ticketId, { email: inviteEmail, version: newVersion }, 'invite-early'),
      { code: 'RATE_LIMITED' });
    now += 60_000;
    const namedInvitation = { email: inviteEmail, version: newVersion, attendee: { firstName: 'Elena', lastName: 'Dobre' } };
    const second = await service.invite(recovery, ticket.ticketId, namedInvitation, 'invite-two');
    assert.deepEqual(await service.invite(recovery, ticket.ticketId, namedInvitation, 'invite-two'), second);
    await assert.rejects(service.invite(recovery, ticket.ticketId,
      { ...namedInvitation, attendee: { ...namedInvitation.attendee, lastName: 'Ionescu' } }, 'invite-two'), { code: 'IDEMPOTENCY_CONFLICT' });
    const [pendingTicket] = await orderService.getOrderTickets(scopedBuyer, order.orderId);
    assert.deepEqual(pendingTicket.invitationAttendee, namedInvitation.attendee);
    assert.equal(pendingTicket.invitationEmail, 'g•••@example.test');
    await flush();
    const newMail = outbound.get(second.invitationId)!;
    assert.equal(newMail.recipient, inviteEmail);
    const guest = { sessionId: 'invited-guest', customerId: 'invited-account', verifiedEmail: inviteEmail };
    const guestRotation = await visitor(guest.sessionId);
    await assert.rejects(service.claimTicket(guest, 'TICKET_INVITATION', { token: token(firstMail.url) }, guestRotation), { code: 'NOT_FOUND' });
    await assert.rejects(service.claimTicket({ ...guest, verifiedEmail: 'different@example.test' }, 'TICKET_INVITATION',
      { token: token(newMail.url) }, guestRotation), { code: 'NOT_FOUND' });
    const claims = await Promise.allSettled(Array.from({ length: 2 }, () => service.claimTicket(guest, 'TICKET_INVITATION',
      { token: token(newMail.url) }, { ...guestRotation, nextHash: randomUUID() })));
    assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
    assert.deepEqual(await service.accountTickets(guest), [ticket.ticketId]);
    const invited = await service.scopeTicket(guest, ticket.ticketId);
    const participantTicket = await orderService.getTicket(invited, ticket.ticketId);
    assert.equal(participantTicket.orderId, undefined);
    assert.equal(participantTicket.attendeeEditable, true);
    assert.deepEqual(participantTicket.attendee, { ...namedInvitation.attendee, email: inviteEmail });
    const [buyerTicket] = await orderService.getOrderTickets(scopedBuyer, order.orderId);
    assert.ok(buyerTicket.invitationClaimed);
    assert.equal(buyerTicket.attendeeEditable, false);
    assert.equal(buyerTicket.attendee?.email, undefined);
    assert.equal((await orderService.getTicket(scopedBuyer, ticket.ticketId)).attendeeEditable, false);
    const actions = createPersistentTicketActions(createDynamoTicketMutationStore({ commerceTableName, client }),
      { clock, ownedTicket: orderService.ownedTicket });
    const edit = { firstName: 'Elena', lastName: 'Ionescu', email: 'contact@example.test', version: buyerTicket.version };
    await assert.rejects(actions.assignAttendee(scopedBuyer, ticket.ticketId, edit, 'buyer-tries-to-reassign'), { code: 'TICKET_CLAIMED' });
    await assert.rejects(actions.checkIn(scopedBuyer, ticket.ticketId, { version: buyerTicket.version }, 'buyer-tries-to-check-in'), { code: 'TICKET_CLAIMED' });
    const updatedByHolder = await actions.assignAttendee(invited, ticket.ticketId, edit, 'holder-updates-contact');
    assert.equal(updatedByHolder.attendee?.email, edit.email);
    assert.equal((await service.scopeTicket(guest, ticket.ticketId)).ticketGrant?.holderVersion, invited.ticketGrant?.holderVersion);
    const direct = await actions.assignAttendee(scopedBuyer, sibling.ticketId, { ...edit, version: sibling.version }, 'direct-attendee');
    assert.equal(direct.attendee?.email, edit.email);
    await assert.rejects(actions.assignAttendee(scopedBuyer, sibling.ticketId,
      { ...edit, email: inviteEmail, version: sibling.version }, 'direct-attendee'), { code: 'IDEMPOTENCY_CONFLICT' });
    const legacy = await actions.assignAttendee(scopedBuyer, sibling.ticketId,
      { firstName: edit.firstName, lastName: edit.lastName, version: direct.version }, 'direct-legacy-attendee');
    assert.equal(legacy.attendee?.email, edit.email);
    await assert.rejects(orderService.getOrder(invited, order.orderId), { code: 'NOT_FOUND' });
    await assert.rejects(orderService.getTicket(invited, sibling.ticketId), { code: 'NOT_FOUND' });
    await flush();
    assert.ok(![...outbound.values()].some(message => message.subject.includes('gata de acces')));
    const [checked, checkedReplay] = await Promise.all(['holder-check-in', 'holder-check-in'].map(key =>
      actions.checkIn(invited, ticket.ticketId, { version: updatedByHolder.version }, key)));
    assert.deepEqual(checked, checkedReplay);
    assert.equal(checked.admissionStatus, 'READY');
    await flush();
    const readyMail = [...outbound.values()].filter(message => message.subject.includes('gata de acces'));
    assert.equal(readyMail.length, 1);
    assert.equal(readyMail[0].recipient, inviteEmail);
    assert.equal(readyMail[0].url.pathname, '/ticket-access/');
    assert.match(readyMail[0].text, /prezintă codul QR/u);
    const newcomer = { sessionId: 'invited-fresh-guest' };
    const freshRotation = await visitor(newcomer.sessionId);
    assert.deepEqual(await service.claimTicket(newcomer, 'TICKET_ACCESS', { token: token(readyMail[0].url) }, freshRotation),
      { ticketId: ticket.ticketId });
    assert.equal((await orderService.getTicket(await service.scopeTicket(newcomer, ticket.ticketId), ticket.ticketId)).admissionStatus, 'READY');
    await service.requestTicket({ email: inviteEmail, ticketReference: ticket.ticketId });
    await flush();
    assert.ok([...outbound.values()].some(message => message.url.pathname === '/ticket-access/'));
  });

  await t.test('prototype capture aborts without tickets or a receipt when expiry releases the hold first', async () => {
    const event = { ...fixture('prototype-expiry-race', [2, 0]), tenantId: prototypeTenantId };
    await publish(event);
    const actor = { sessionId: 'prototype-expired-session' };
    await grant(event, actor.sessionId);
    const hold = await ledger().reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 2) }, 'expiring-prototype');
    const store = makePrototypeStore();
    const key = 'prototype-stale-payment';
    const racing = prototypeOrders({ ...store, async createOrder(write) {
      assert.ok(write.settlement);
      now = Date.parse(hold.expiresAt);
      assert.equal(await worker().releaseExpired(hold.reservationId), true);
      assert.equal(await store.createOrder(write), false);
      assert.equal(await store.readOrder(write.order.id), undefined);
      const { Item } = await client.send(new GetCommand({
        TableName: commerceTableName, Key: paymentAttemptKey(write.order.id, write.attempt.id), ConsistentRead: true,
      }));
      assert.equal(Item, undefined);
      for (const ticket of write.settlement.tickets) assert.equal(await store.prototype?.readTicket(ticket.id), undefined);
      return false;
    } });
    await assert.rejects(racing.startOrder(actor, {
      reservationId: hold.reservationId, reservationVersion: hold.version,
      buyer: { email: 'ana@example.test', firstName: 'Ana', lastName: 'Popescu' },
    }, key), { code: 'RESERVATION_EXPIRED' });
    assert.equal(await store.readReceipt({ sessionId: actor.sessionId, idempotencyKey: key }), undefined);
    await assertStock(event, 0, 2, 0);
  });

  const sandboxStore = createDynamoSandboxPaymentStore({ commerceTableName, client });
  const sandbox = (gateway: SandboxGateway, tenantId?: string, notifyOnCapture?: boolean) => createSandboxPayments({
    orders: createPersistentOrders(createDynamoOrderStore({ commerceTableName, client }), { clock, id: randomUUID, sandbox: true }),
    store: tenantId ? createDynamoSandboxPaymentStore({ commerceTableName, client, tenantId, notifyOnCapture }) : sandboxStore,
    gateway, clock, id: randomUUID, redirectUrl: id => `https://sandbox.example.test/payment-verification/?id=${id}`,
  });
  const fakeBuyer = { email: 'ana@example.test', firstName: 'Ana', lastName: 'Popescu', phone: '0700 000 000' };
  const fakePaymentUrl = 'https://secure-sandbox.netopia-payments.com/ui/card?fixture=abc';

  await t.test('authorization wakes reconciliation and capture wakes ticket issuance without a buyer polling', async () => {
    const event = { ...fixture('worker-capture', [3, 0]), saleState: 'OPEN' as const };
    await publish(event);
    now = startTime;
    const actor = { sessionId: 'worker-buyer' };
    await grant(event, actor.sessionId);
    const ledger = createPersistentReservations(makeStore(), { clock, id: randomUUID, holdMs: 180_000 });
    const hold = await ledger.reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 2) }, 'worker-hold');
    const workerStore = createDynamoSandboxPaymentStore({ commerceTableName, client, workIndex: indexName, notifyOnCapture: true });
    let attemptId = '';
    let checks = 0;
    const wakes: [string, string, number][] = [];
    const service = createSandboxPayments({ orders: createPersistentOrders(createDynamoOrderStore({ commerceTableName, client }),
      { clock, id: randomUUID, sandbox: true }), store: workerStore, clock, id: randomUUID, workers: true,
      async wakeWork(work, id, dueAt) { wakes.push([work, id, dueAt]); },
      redirectUrl: () => 'https://sandbox.example.test/return', gateway: {
        async start(input) { attemptId = input.externalOrderId; return { providerId: 'worker-provider', paymentUrl: fakePaymentUrl }; },
        async status(input) {
          checks++;
          if (checks === 1) throw new Error('Temporary gateway failure');
          const status = checks === 2 ? 'AUTHORIZED' : 'CAPTURED';
          return { ...input, observationId: `worker-${status}`, amountMinor: hold.totalMinor, currency: 'RON', status };
        },
      } });
    const order = await service.startOrder(actor, { buyer: fakeBuyer, reservationId: hold.reservationId, reservationVersion: hold.version }, 'worker-order');
    now += 20_000;
    assert.equal((await service.getOrder(actor, order.orderId)).status, 'PAYMENT_READY');
    assert.equal(checks, 0);
    assert.ok((await workerStore.findDueWork('PAYMENT', now)).includes(attemptId));
    const authorization = { externalOrderId: attemptId, providerId: 'worker-provider', observationId: 'worker-AUTHORIZED',
      amountMinor: hold.totalMinor, currency: 'RON', status: 'AUTHORIZED' } as const;
    await Promise.all([service.observe(authorization), service.observe(authorization)]);
    assert.deepEqual(wakes.splice(0), [['PAYMENT', attemptId, now + 3000]]);
    assert.equal(await service.reconcile(attemptId), false);
    assert.equal(checks, 0);
    now += 3000;
    assert.equal(await service.reconcile(attemptId), false);
    assert.deepEqual(wakes.splice(0), [['PAYMENT', attemptId, now + 5000]]);
    now += 5000;
    const observed = await Promise.all([service.reconcile(attemptId), service.reconcile(attemptId)]);
    assert.deepEqual(observed.sort(), [false, true]);
    assert.deepEqual(wakes.splice(0), [['PAYMENT', attemptId, now + 10000]]);
    now += 10000;
    assert.equal(await service.reconcile(attemptId), true);
    assert.equal(checks, 3);
    assert.deepEqual(wakes.splice(0), [['TICKETS', attemptId, now]]);
    assert.equal((await service.getOrder(actor, order.orderId)).status, 'TICKETS_ISSUING');
    assert.deepEqual(await service.getOrderTickets(actor, order.orderId), []);
    assert.ok((await workerStore.findDueWork('TICKETS', now)).includes(attemptId));
    await assertStock(event, 0, 1, 0, 2);
    const issued = await Promise.all([workerStore.fulfill(attemptId, now), workerStore.fulfill(attemptId, now)]);
    assert.deepEqual(issued.filter(Boolean), [{ mailId: `capture-${order.orderId}` }]);
    assert.ok(issued.includes(false));
    assert.equal((await service.getOrder(actor, order.orderId)).status, 'TICKETS_READY');
    assert.equal((await service.getOrderTickets(actor, order.orderId)).length, 2);
    assert.equal(await workerStore.fulfill(attemptId, now), false);
  });

  await t.test('a lost credit acknowledgement is reconciled without resending the refund', async () => {
    const event = { ...fixture('automatic-credit', [2, 0]), saleState: 'OPEN' as const };
    await publish(event);
    now = startTime;
    const actor = { sessionId: 'credit-buyer' };
    await grant(event, actor.sessionId);
    const hold = await ledger().reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 1) }, 'credit-hold');
    const store = createDynamoSandboxPaymentStore({ commerceTableName, client, workIndex: indexName });
    let attemptId = '';
    let credits = 0;
    let refunded = false;
    const service = createSandboxPayments({ orders: createPersistentOrders(createDynamoOrderStore({ commerceTableName, client }),
      { clock, id: randomUUID, sandbox: true }), store, clock, id: randomUUID, workers: true,
      redirectUrl: () => 'https://sandbox.example.test/return', gateway: {
        async start(input) { attemptId = input.externalOrderId; return { providerId: 'credit-provider', paymentUrl: fakePaymentUrl }; },
        async status(input) { return { ...input, observationId: refunded ? 'credit-confirmed' : 'credit-original',
          amountMinor: hold.totalMinor, currency: 'RON', status: refunded ? 'REFUNDED' : 'CAPTURED' }; },
        async credit(input) { credits++; assert.deepEqual(input, { providerId: 'credit-provider', amountMinor: hold.totalMinor });
          throw new Error('response lost'); },
      } });
    const order = await service.startOrder(actor, { buyer: fakeBuyer, reservationId: hold.reservationId, reservationVersion: hold.version }, 'credit-order');
    now = Date.parse(hold.expiresAt) + 15_000;
    await service.reconcile(attemptId);
    assert.equal((await service.getOrder(actor, order.orderId)).status, 'REFUND_PENDING');
    now += 60_000;
    await Promise.all([service.reconcile(attemptId), service.reconcile(attemptId)]);
    assert.equal(credits, 1);
    now += 60_000;
    await service.reconcile(attemptId);
    assert.equal(credits, 1);
    refunded = true;
    now += 60_000;
    await service.reconcile(attemptId);
    assert.equal((await service.getOrder(actor, order.orderId)).status, 'REFUNDED');
    assert.deepEqual(await service.getOrderTickets(actor, order.orderId), []);
  });

  await t.test('sandbox issues one set of private tickets and the gate accepts each ready ticket once', async () => {
    const event = { ...fixture('sandbox-capture', [3, 0]), tenantId: prototypeTenantId, saleState: 'OPEN' as const,
      policy: { assignmentRequired: true, onlineCheckInRequired: true, requiredFields: ['participant_country'] } };
    await publish(event);
    const actor = { sessionId: 'sandbox-buyer' };
    await grant(event, actor.sessionId);
    const reserve = createPersistentReservations(makeStore(), { clock, id: randomUUID, holdMs: 90_000 });
    const held = await reserve.reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 2) }, 'sandbox-hold');
    let sends = 0;
    let statusRequests = 0;
    let attemptId = '';
    const service = sandbox({
      async start(input) {
        sends++;
        attemptId = input.externalOrderId;
        assert.equal((await sandboxStore.readPayment(attemptId))?.state, 'SENT');
        assert.equal(input.amountMinor, held.totalMinor);
        assert.equal(input.currency, 'RON');
        assert.equal(input.buyer.phone, '+40700000000');
        assert.match(input.redirectUrl, /^https:\/\/sandbox\.example\.test\/payment-verification\/\?id=/u);
        return { providerId: 'sandbox-id-a', paymentUrl: fakePaymentUrl };
      },
      async status(input) {
        statusRequests++;
        assert.deepEqual(input, { externalOrderId: attemptId, providerId: 'sandbox-id-a' });
        return { ...input, observationId: 'sandbox-authorized', status: 'AUTHORIZED', amountMinor: held.totalMinor, currency: 'RON' };
      },
    }, prototypeTenantId);
    const input = { buyer: fakeBuyer, reservationId: held.reservationId, reservationVersion: held.version };
    const matchingAccount = { sessionId: 'verified-sandbox-buyer-session', customerId: 'verified-sandbox-buyer', verifiedEmail: fakeBuyer.email };
    const { phone: _, ...buyerWithoutPhone } = fakeBuyer;
    await assert.rejects(service.startOrder(actor, { ...input, buyer: buyerWithoutPhone }, 'sandbox-no-phone'), { code: 'INVALID_INPUT' });
    await assert.rejects(service.startOrder(actor, { ...input, buyer: { ...fakeBuyer, phone: '555' } }, 'sandbox-bad-phone'), { code: 'INVALID_INPUT' });
    const [first, second] = await Promise.all(['sandbox-start', 'sandbox-concurrent'].map(key => service.startOrder(actor, input, key)));
    assert.equal(sends, 1);
    assert.equal(first.orderId, second.orderId);
    const ready = await service.getOrder(actor, first.orderId);
    assert.equal(ready.status, 'PAYMENT_READY');
    assert.equal(ready.nextAction, 'REDIRECT');
    assert.equal('paymentRedirectUrl' in ready && ready.paymentRedirectUrl, fakePaymentUrl);
    await assert.rejects(service.getOrder(matchingAccount, ready.orderId), { code: 'NOT_FOUND' });
    assert.ok(!(await listPrototypeBuyerOrderIds(commerceTableName, fakeBuyer.email, client)).includes(ready.orderId));
    await assert.rejects(orders().getOrder(actor, ready.orderId), { code: 'NOT_FOUND' });
    await assert.rejects(service.getOrder({ sessionId: 'different-sandbox-buyer' }, ready.orderId), { code: 'NOT_FOUND' });
    now += 15_000;
    await Promise.all([service.getOrder(actor, ready.orderId), service.getOrder(actor, ready.orderId)]);
    assert.equal(statusRequests, 1);
    assert.equal((await service.getOrder(actor, ready.orderId)).paymentStatus, 'AUTHORIZED');
    now += 3000;
    await Promise.all([service.getOrder(actor, ready.orderId), service.getOrder(actor, ready.orderId)]);
    assert.equal(statusRequests, 2);
    await assertStock(event, 0, 1, 2);

    const capture = { externalOrderId: attemptId, providerId: 'sandbox-id-a', observationId: 'sandbox-captured',
      amountMinor: held.totalMinor, currency: 'RON', status: 'CAPTURED' as const };
    await assert.rejects(service.observe({ ...capture, amountMinor: capture.amountMinor + 1 }), { code: 'PAYMENT_MISMATCH' });
    await assert.rejects(service.observe({ ...capture, providerId: 'wrong-provider' }), { code: 'PAYMENT_MISMATCH' });
    await Promise.all([service.observe(capture), service.observe(capture)]);
    await assert.rejects(service.observe({ ...capture, status: 'DECLINED' }), { code: 'PAYMENT_MISMATCH' });
    await service.observe({ ...capture, observationId: 'later-authorization', status: 'AUTHORIZED' });
    const issued = await service.getOrder(actor, ready.orderId);
    assert.equal(issued.status, 'TICKETS_READY');
    assert.equal(issued.paymentStatus, 'CAPTURED');
    assert.deepEqual(await service.getOrder(matchingAccount, issued.orderId), issued);
    assert.ok((await listPrototypeBuyerOrderIds(commerceTableName, fakeBuyer.email, client)).includes(issued.orderId));
    const tickets = await service.getOrderTickets(actor, ready.orderId);
    assert.equal(tickets.length, 2);
    for (const ticket of tickets) {
      assert.equal('qrCredential' in ticket, false);
      assert.equal((await service.getTicket(actor, ticket.ticketId)).qrCredential, undefined);
      assert.equal((await service.getTicket(matchingAccount, ticket.ticketId)).ticketId, ticket.ticketId);
      await assert.rejects(service.getTicket({ sessionId: 'different-sandbox-buyer' }, ticket.ticketId), { code: 'NOT_FOUND' });
    }
    const ticketId = tickets[0].ticketId;
    const previous = await service.ownedTicket(actor, ticketId);
    const actions = createPersistentTicketActions(createDynamoTicketMutationStore({ commerceTableName, client }),
      { clock, ownedTicket: service.ownedTicket });
    const attendee = { firstName: ' Ana ', lastName: 'Popescu', version: previous.version,
      requiredFields: { participant_country: ' România ', unrequested: 'omit' } };
    await assert.rejects(actions.assignAttendee({ sessionId: 'someone-else' }, ticketId, attendee, 'foreign-attendee'), { code: 'NOT_FOUND' });
    await assert.rejects(actions.assignAttendee(actor, ticketId, { ...attendee, requiredFields: {} }, 'missing-field'), { code: 'INVALID_INPUT' });
    await assert.rejects(actions.checkIn(actor, ticketId, { version: previous.version }, 'too-early'), { code: 'CHECK_IN_UNAVAILABLE' });
    const [assigned, replay] = await Promise.all([
      actions.assignAttendee(matchingAccount, ticketId, attendee, 'attendee-edit'),
      actions.assignAttendee(matchingAccount, ticketId, attendee, 'attendee-edit'),
    ]);
    assert.deepEqual(assigned, replay);
    assert.deepEqual(assigned.attendee, { firstName: 'Ana', lastName: 'Popescu', requiredFields: { participant_country: 'România' } });
    assert.equal(assigned.nextAction, 'CHECK_IN');
    assert.equal(assigned.version, previous.version + 1);
    assert.notEqual((await service.ownedTicket(actor, ticketId)).credential, previous.credential);
    await assert.rejects(actions.assignAttendee(matchingAccount, ticketId, { ...attendee, firstName: 'Maria' }, 'attendee-edit'),
      { code: 'IDEMPOTENCY_CONFLICT' });
    await assert.rejects(actions.assignAttendee(actor, ticketId, attendee, 'stale-attendee'), { code: 'TICKET_CHANGED' });
    const checkedIn = await actions.checkIn(actor, ticketId, { version: assigned.version }, 'complete-check-in');
    assert.equal(checkedIn.admissionStatus, 'READY');
    assert.equal(checkedIn.attendeeEditable, false);
    const { qrCredential } = await service.getTicket(actor, ticketId);
    assert.match(qrCredential ?? '', /^EPS-/u);
    assert.equal((await service.getOrderTickets(actor, ready.orderId))[1].assignmentStatus, 'PENDING');
    await assert.rejects(actions.assignAttendee(actor, ticketId, { ...attendee, version: checkedIn.version }, 'locked-attendee'),
      { code: 'TICKET_LOCKED' });
    await assertStock(event, 0, 1, 0, 2);
    assert.equal((await read(holdKey(held.reservationId))).reservation.state, 'SOLD');
    assert.deepEqual(await service.startOrder(actor, { ...input, buyer: { ...fakeBuyer, phone: '+40700000000' } }, 'sandbox-start'), issued);
    assert.equal(sends, 1);

    const gateStore = createDynamoGateStore({ commerceTableName, client });
    const scanner = createGateScanner(gateStore, clock);
    const operator = 'fixture-gate-operator';
    const gateEvent = event.eventId;
    const grantKey = (eventId: string) => ({ pk: 'GATE_OPERATOR#' + operator, sk: 'EVENT#' + eventId });
    const scan = { credential: qrCredential!, scanId: 'first-entrance' };
    assert.deepEqual(await gateStore.listEventIds(operator), []);
    await assert.rejects(scanner(operator, gateEvent, scan, 'first-gate-request'), { code: 'FORBIDDEN' });
    for (const eventId of [gateEvent, 'other-gate-event']) {
      await client.send(new PutCommand({ TableName: commerceTableName, Item: { ...grantKey(eventId), kind: 'GATE_OPERATOR' } }));
    }
    assert.deepEqual(new Set(await gateStore.listEventIds(operator)), new Set([gateEvent, 'other-gate-event']));
    await assert.rejects(scanner(operator, 'other-gate-event', scan, 'wrong-event-request'), { code: 'NOT_FOUND' });
    await assert.rejects(scanner(operator, gateEvent, { ...scan, credential: previous.credential }, 'stale-qr-request'), { code: 'NOT_FOUND' });
    const pending = await service.ownedTicket(actor, tickets[1].ticketId);
    assert.deepEqual(await scanner(operator, gateEvent, { credential: pending.credential, scanId: 'pending-entrance' }, 'pending-gate-request'),
      { ticketId: pending.id, status: 'ACTION_REQUIRED', accepted: false });
    const concurrent = [{ input: scan, key: 'first-gate-request' }, { input: { ...scan, scanId: 'second-entrance' }, key: 'second-gate-request' }];
    const results = await Promise.all(concurrent.map(({ input, key }) => scanner(operator, gateEvent, input, key)));
    assert.equal(results.filter(result => result.accepted).length, 1);
    assert.ok(results.every(result => result.ticketId === ticketId && result.status === 'CHECKED_IN'));
    for (const [index, { input, key }] of concurrent.entries()) {
      assert.deepEqual(await scanner(operator, gateEvent, input, key), results[index]);
    }
    await assert.rejects(scanner(operator, gateEvent, { ...scan, credential: pending.credential }, 'retry-other-qr'), { code: 'IDEMPOTENCY_CONFLICT' });
    await assert.rejects(scanner(operator, gateEvent, { ...scan, scanId: 'new-scan-id' }, 'first-gate-request'), { code: 'IDEMPOTENCY_CONFLICT' });
    const entered = await service.getTicket(actor, ticketId);
    assert.equal(entered.admissionStatus, 'CHECKED_IN');
    assert.equal(entered.scannedAt, new Date(now).toISOString());
    assert.equal(entered.version, checkedIn.version + 1);
    assert.equal(entered.qrCredential, undefined);
    const allEventsOperator = 'fixture-all-events-operator';
    await client.send(new PutCommand({ TableName: commerceTableName, Item: {
      pk: 'GATE_OPERATOR#' + allEventsOperator, sk: 'EVENT#*', kind: 'GATE_OPERATOR',
    } }));
    assert.deepEqual(await gateStore.listEventIds(allEventsOperator), ['*']);
    assert.deepEqual(await scanner(allEventsOperator, gateEvent, { ...scan, scanId: 'wildcard-entrance' }, 'wildcard-gate-request'),
      { ticketId, status: 'CHECKED_IN', accepted: false });
  });

  await t.test('a confirmed decline permits one concurrent retry and a superseded capture never issues tickets', async () => {
    const event = { ...fixture('sandbox-retry', [2, 0]), tenantId: prototypeTenantId, saleState: 'OPEN' as const };
    await publish(event);
    const actor = { sessionId: 'sandbox-retry-buyer' };
    await grant(event, actor.sessionId);
    const held = await ledger().reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 1) }, 'sandbox-retry-hold');
    const sends: string[] = [];
    const service = sandbox({ async start({ externalOrderId, amountMinor }) {
      assert.equal(amountMinor, held.totalMinor);
      assert.equal((await sandboxStore.readPayment(externalOrderId))?.state, 'SENT');
      sends.push(externalOrderId);
      return { providerId: 'retry-provider-' + sends.length, paymentUrl: fakePaymentUrl };
    } }, prototypeTenantId, true);
    const input = { buyer: fakeBuyer, reservationId: held.reservationId, reservationVersion: held.version };
    const first = await service.startOrder(actor, input, 'first-sandbox-start');
    assert.equal(first.status, 'PAYMENT_READY');
    const [originalAttempt] = sends;
    await assert.rejects(service.retryPayment(actor, first.orderId, originalAttempt, 'pending-retry'), { code: 'PAYMENT_NOT_RETRYABLE' });
    const observe = (number: number, status: 'CAPTURED' | 'DECLINED') => service.observe({
      externalOrderId: sends[number - 1], providerId: 'retry-provider-' + number, observationId: `${number}-${status}`,
      amountMinor: held.totalMinor, currency: 'RON', status,
    });
    await observe(1, 'DECLINED');
    const declined = await service.getOrder(actor, first.orderId);
    assert.equal(declined.nextAction, 'RETRY_PAYMENT');
    assert.equal('retryAttemptId' in declined && declined.retryAttemptId, originalAttempt);
    assert.equal('reservationExpiresAt' in declined && declined.reservationExpiresAt, held.expiresAt);
    await assert.rejects(service.retryPayment({ sessionId: 'unrelated' }, first.orderId, originalAttempt, 'foreign-retry'), { code: 'NOT_FOUND' });
    const retryKey = 'same-retry';
    const results = await Promise.all(['same-retry', 'same-retry', 'other-tab-retry']
      .map(key => service.retryPayment(actor, first.orderId, originalAttempt, key)));
    assert.ok(results.every(result => result.orderId === first.orderId && ['PAYMENT_READY', 'PAYMENT_VERIFYING'].includes(result.status)));
    assert.equal(sends.length, 2);
    assert.notEqual(sends[1], originalAttempt);
    assert.equal((await sandboxStore.readOrder(first.orderId))?.attemptId, sends[1]);
    assert.equal((await service.getOrder(actor, first.orderId)).nextAction, 'REDIRECT');
    assert.equal((await service.retryPayment(actor, first.orderId, originalAttempt, retryKey)).nextAction, 'REDIRECT');
    assert.equal((await service.startOrder(actor, input, 'first-sandbox-start')).nextAction, 'REDIRECT');
    await observe(1, 'CAPTURED');
    const refund = await read({ pk: `NETOPIA#${originalAttempt}`, sk: 'REFUND' });
    assert.equal(refund.reason, 'CAPTURED_SUPERSEDED_ATTEMPT');
    assert.equal(refund.amountMinor, held.totalMinor);
    assert.deepEqual(await service.getOrderTickets(actor, first.orderId), []);
    const confirmationKey = { pk: 'MAIL#OUTBOX', sk: `capture-${first.orderId}` };
    const beforeCapture = await client.send(new GetCommand({ TableName: commerceTableName, Key: confirmationKey, ConsistentRead: true }));
    assert.equal(beforeCapture.Item, undefined);
    await observe(2, 'DECLINED');
    await assert.rejects(service.retryPayment(actor, first.orderId, sends[1], retryKey), { code: 'IDEMPOTENCY_CONFLICT' });
    assert.equal((await service.retryPayment(actor, first.orderId, originalAttempt, 'old-tab')).status, 'PAYMENT_FAILED');
    assert.equal(sends.length, 2);
    await observe(2, 'CAPTURED');
    assert.equal((await service.getOrderTickets(actor, first.orderId)).length, 1);
    const confirmation = await read(confirmationKey);
    assert.equal(confirmation.mail.confirmationAction, 'ASSIGN_ATTENDEE');
    assert.equal(confirmation.mail.recipient, fakeBuyer.email);
    await assertStock(event, 0, 1, 0, 1);

    const other = { sessionId: 'sandbox-retry-expired-buyer' };
    await grant(event, other.sessionId);
    const otherHold = await ledger().reserve(other.sessionId, { eventId: event.eventId, ...selection(event, 0, 1) }, 'retry-expires-hold');
    await service.startOrder(other, { ...input, reservationId: otherHold.reservationId, reservationVersion: otherHold.version }, 'retry-expires-order');
    const last = await sandboxStore.readPayment(sends[2]);
    assert.ok(last);
    await observe(3, 'DECLINED');
    now = Date.parse(otherHold.expiresAt);
    assert.equal((await service.getOrder(other, last.orderId)).nextAction, 'NONE');
    await assert.rejects(service.retryPayment(other, last.orderId, last.attemptId, 'after-cutoff'), { code: 'RESERVATION_EXPIRED' });
    assert.equal(sends.length, 3);
  });

  await t.test('Squad scopes membership, optimizes compatible voted sets and splits exact cents', async () => {
    const owner = { customerId: 'squad-owner', verifiedEmail: 'owner@example.test' };
    const guest = { customerId: 'squad-member', verifiedEmail: 'guest@example.test' };
    const stranger = { customerId: 'squad-stranger', verifiedEmail: 'stranger@example.test' };
    const eventId = 'squad-festival';
    const lineup = [
      { artist: 'Act Alpha', stage: 'Nord', startsAt: '2027-07-09T15:00:00Z' },
      { artist: 'Act Beta', stage: 'Sud', startsAt: '2027-07-09T15:45:00Z' },
      { artist: 'Act Gamma', stage: 'Nord', startsAt: '2027-07-09T15:55:00Z' },
      { artist: 'Act Delta', stage: 'Sud', startsAt: '2027-07-09T16:50:00Z' },
    ];
    const officialEvent = publicEvent({ ...fixture(eventId, [2, 0]), lineup: lineup.map(item => item.artist), schedule: lineup }, () => 1, now);
    let event = officialEvent;
    const store = createDynamoSquadStore({ commerceTableName, client });
    const service = createSquads(store, async id => id === eventId ? event : undefined, clock);
    const ownerInput = { name: 'Festival Squad', firstName: 'Ana', lastName: 'Pop' };
    const [group, replay] = await Promise.all(['create-squad', 'create-squad'].map(key => service.create(owner, ownerInput, key)));
    assert.deepEqual(group, replay);
    const { id } = group;
    await assert.rejects(service.create(owner, { ...ownerInput, name: 'Alt grup' }, 'create-squad'), { code: 'IDEMPOTENCY_CONFLICT' });
    assert.deepEqual((await service.list(owner)).map(item => item.id), [id]);
    await assert.rejects(service.detail(stranger, id), { code: 'NOT_FOUND' });
    const old = await service.invite(owner, id, 'old-squad-link');
    const fresh = await service.invite(owner, id, 'new-squad-link');
    assert.deepEqual(await service.invite(owner, id, 'new-squad-link'), fresh);
    await assert.rejects(service.join(stranger, { token: old.token, firstName: 'Nina', lastName: 'Pop' }), { code: 'NOT_FOUND' });
    const input = { token: fresh.token, firstName: 'Paul', lastName: 'Test' };
    assert.deepEqual(await Promise.all([service.join(guest, input), service.join(guest, input)]), [group, group]);
    assert.deepEqual((await service.list(guest)).map(item => item.id), [id]);
    await assert.rejects(service.chooseEvent(guest, id, eventId), { code: 'FORBIDDEN' });
    await service.chooseEvent(owner, id, eventId);
    const initial = await service.detail(guest, id);
    assert.equal(initial.members.length, 2);
    assert.equal(initial.event?.eventId, eventId);
    assert.ok(!JSON.stringify(initial).includes('guest@example.test'));
    const pick = (name: string) => initial.artists.find(artist => artist.name === name)!.id;
    await Promise.all([
      service.vote(owner, id, [pick('Act Alpha'), pick('Act Gamma'), pick('Act Delta')]),
      service.vote(guest, id, [pick('Act Alpha'), pick('Act Beta'), pick('Act Gamma')]),
    ]);
    assert.deepEqual((await service.detail(owner, id)).timeline.map(set => set.artist), ['Act Alpha', 'Act Gamma', 'Act Delta']);
    await assert.rejects(service.vote(guest, id, ['fake-artist']), { code: 'INVALID_INPUT' });
    const privateSet = { stage: 'Scenă provizorie', startsAt: lineup[0].startsAt };
    await assert.rejects(service.setTime(owner, id, pick('Act Alpha'), privateSet), { code: 'SCHEDULE_PUBLISHED' });
    event = { ...officialEvent, schedule: [] };
    await assert.rejects(service.setTime(guest, id, pick('Act Alpha'), privateSet), { code: 'FORBIDDEN' });
    await service.setTime(owner, id, pick('Act Alpha'), privateSet);
    assert.equal((await service.detail(guest, id)).timeline[0].stage, privateSet.stage);
    event = officialEvent;
    assert.equal((await service.detail(guest, id)).scheduleSource, 'OFFICIAL');
    const meeting = { place: 'Intrarea Nord', at: new Date(now + 600_000).toISOString(), latitude: 44.12, longitude: 28.63 };
    await service.meet(guest, id, meeting);
    const expense = { description: 'Apă', amountMinor: 101, participants: [owner.customerId, guest.customerId] };
    await service.expense(owner, id, expense, 'squad-expense');
    await service.expense(owner, id, expense, 'squad-expense');
    await assert.rejects(service.expense(owner, id, { ...expense, amountMinor: 102 }, 'squad-expense'), { code: 'IDEMPOTENCY_CONFLICT' });
    const operator = 'squad-gate-operator';
    assert.equal(await store.reportGate(eventId, operator, eventId, { gate: 'Nord', minutes: 1, reportedAt: now }), false);
    await client.send(new PutCommand({ TableName: commerceTableName,
      Item: { pk: 'GATE_OPERATOR#' + operator, sk: 'EVENT#' + eventId, kind: 'GATE_OPERATOR' } }));
    await store.reportGate(eventId, operator, eventId, { gate: 'Nord', minutes: 4, reportedAt: now });
    await store.reportGate(eventId, operator, eventId, { gate: 'Est', minutes: 12, reportedAt: now });
    await store.reportGate(eventId, operator, eventId, { gate: 'Vest', minutes: 1, reportedAt: now - 600_001 });
    const detail = await service.detail(guest, id);
    assert.deepEqual(detail.meeting, meeting);
    assert.equal(detail.expenses.length, 1);
    assert.equal(detail.expenses[0].shares.reduce((sum, item) => sum + item.amountMinor, 0), 101);
    assert.equal(detail.members.reduce((sum, item) => sum + item.netMinor, 0), 0);
    assert.deepEqual(detail.gateWaits.map(wait => wait.gate), ['Nord', 'Est']);
  });

  await t.test('Private demo provisions five members once and keeps simulated money and tickets in the squad', async () => {
    const owner = { customerId: 'squad-demo-owner', verifiedEmail: 'demo-owner@example.test' };
    const stranger = { customerId: 'squad-demo-stranger', verifiedEmail: 'demo-stranger@example.test' };
    const event = privateSquadDemoEvent(now);
    const store = createDynamoSquadStore({ commerceTableName, client });
    const service = createSquads(store, async () => undefined, clock, [event]);
    const [first, second] = await Promise.all([service.activateDemo(owner), service.activateDemo(owner)]);
    assert.deepEqual(first, second);
    const { id } = first;
    const detail = await service.detail(owner, id);
    const friend = detail.members.at(-1)!;
    assert.equal(detail.members.length, 5);
    assert.equal(detail.event?.eventId, event.eventId);
    assert.ok(detail.timeline.length > 0);
    assert.equal(detail.demo?.tickets.length, 5);
    assert.deepEqual(await service.list(stranger), []);
    assert.deepEqual(await service.demo(stranger), {});
    await assert.rejects(service.detail(stranger, id), { code: 'NOT_FOUND' });
    await assert.rejects(service.invite(owner, id, 'demo-invite'), { code: 'NOT_FOUND' });
    await assert.rejects(service.assignDemoTicket(stranger, id, 'pulse-4', friend.id), { code: 'NOT_FOUND' });
    await service.assignDemoTicket(owner, id, 'pulse-4', friend.id);
    await service.assignDemoTicket(owner, id, 'pulse-4', friend.id);
    await assert.rejects(service.assignDemoTicket(owner, id, 'pulse-5', friend.id), { code: 'TICKET_ALREADY_ASSIGNED' });

    await Promise.all([1, 2].map(() => service.fundDemo(owner, { action: 'topUp', amountMinor: 2100 }, 'demo-top-up')));
    await service.fundDemo(owner, { action: 'contribute', amountMinor: 4000 }, 'demo-contribution');
    await assert.rejects(service.fundDemo(owner, { action: 'topUp', amountMinor: 2200 }, 'demo-top-up'), { code: 'IDEMPOTENCY_CONFLICT' });
    await assert.rejects(service.fundDemo(owner, { action: 'contribute', amountMinor: 20_000 }, 'demo-overdraw'), { code: 'INSUFFICIENT_FUNDS' });
    const expense = { description: 'Apă', amountMinor: 101, participants: [owner.customerId, friend.id] };
    await service.expense(owner, id, expense, 'demo-split');
    await service.expense(owner, id, expense, 'demo-split');
    await service.expense(owner, id, { ...expense, amountMinor: 2800, funding: 'pool' }, 'demo-pool');
    const final = await service.detail(owner, id);
    assert.equal(final.demo?.wristband.balanceMinor, 9999);
    assert.equal(final.demo?.wristband.poolMinor, 31200);
    assert.deepEqual(final.demo?.movements.map(({ action, amountMinor, at }) => [action, amountMinor, at]),
      [['topUp', 2100, clock()], ['contribute', 4000, clock()]]);
    assert.deepEqual((await service.demo(owner)).demo?.wristband, final.demo?.wristband);
    assert.equal(final.expenses.length, 2);
    assert.equal(final.expenses[0].at, clock());
    assert.equal(final.expenses[0].shares.reduce((sum, item) => sum + item.amountMinor, 0), 101);
    assert.equal(final.members.find(member => member.id === friend.id)?.netMinor, -51);

    const archiveService = createSquads(store, async () => undefined, clock, privateSquadEvents(now));
    const target = 'beach-please-2025';
    await assert.rejects(archiveService.moveDemo(stranger, event.eventId, target), { code: 'NOT_FOUND' });
    assert.deepEqual(await archiveService.moveDemo(owner, event.eventId, target), { id });
    assert.deepEqual(await archiveService.moveDemo(owner, event.eventId, target), { id });
    const moved = await archiveService.detail(owner, id);
    assert.equal(moved.event?.eventId, target);
    assert.deepEqual((await archiveService.list(owner)).map(item => [item.id, item.role, item.event?.name]),
      [[id, 'OWNER', 'Beach, Please! 2025']]);
    assert.equal(moved.timetable?.length, 167);
    assert.deepEqual([...new Set(moved.timetable?.map(set => set.stage))].sort(), ['Essence Stage', 'Main Stage', 'Tram Stage']);
    assert.deepEqual(moved.timetable?.filter(set => set.startsAt === '2025-07-09T15:00:00.000Z')
      .map(set => set.stage).sort(), ['Essence Stage', 'Tram Stage']);
    assert.equal((await archiveService.demo(owner)).demo?.eventName, 'Beach, Please! 2025');
    assert.deepEqual(moved.demo?.tickets, final.demo?.tickets);
    assert.equal(moved.demo?.wristband.balanceMinor, final.demo?.wristband.balanceMinor);
    assert.equal(moved.demo?.wristband.poolMinor, final.demo?.wristband.poolMinor);
    assert.deepEqual(moved.expenses, final.expenses);
    const headliner = moved.timetable?.find(set => set.artist === 'A$AP ROCKY');
    assert.equal(headliner?.startsAt, '2025-07-12T21:00:00.000Z');
    assert.equal(headliner?.endsAt, '2025-07-12T22:30:00.000Z');
    assert.ok(moved.timetable?.some(set => !set.artistId));
    const savage = moved.timeline.find(set => set.artist === '21 SAVAGE')!;
    const rava = moved.timetable!.find(set => set.artist === 'RAVA' && set.startsAt === '2025-07-11T20:30:00.000Z')!;
    const before = moved.timetable!.find(set => set.artist === 'EXPOSURE (DJ)' && set.startsAt === '2025-07-11T21:15:00.000Z')!;
    await assert.rejects(archiveService.chooseRouteSet(stranger, id, { setId: rava.id, fixed: true }), { code: 'NOT_FOUND' });
    await Promise.all([
      archiveService.vote(owner, id, { artistId: savage.artistId!, voted: true }),
      archiveService.vote(owner, id, { artistId: before.artistId!, voted: true }),
    ]);
    assert.deepEqual(new Set((await archiveService.detail(owner, id)).myPicks), new Set([savage.artistId, before.artistId]));
    await archiveService.chooseRouteSet(owner, id, { setId: rava.id, fixed: true });
    await archiveService.chooseRouteSet(owner, id, { setId: rava.id, fixed: true });
    const recalculated = await archiveService.detail(owner, id);
    assert.deepEqual(recalculated.fixedSetIds, [rava.id]);
    assert.ok(recalculated.timeline.some(set => set.id === rava.id));
    assert.ok(!recalculated.timeline.some(set => set.id === savage.id));
    for (const [index, set] of recalculated.timeline.entries()) {
      const previous = recalculated.timeline[index - 1];
      if (previous) assert.ok(Date.parse(set.startsAt) >= Date.parse(previous.endsAt) +
        (previous.stage === set.stage ? 0 : recalculated.stageTransferMinutes * 60_000));
    }
    await assert.rejects(archiveService.chooseRouteSet(owner, id, { setId: savage.id, fixed: true }), { code: 'SQUAD_ROUTE_CHANGED' });
    await archiveService.chooseRouteSet(owner, id, { setId: savage.id, fixed: true, replace: [rava.id] });
    assert.deepEqual((await archiveService.detail(owner, id)).fixedSetIds, [savage.id]);
    const cercel = moved.timetable!.find(set => set.artist === 'CERCEL & LUCAWTS')!;
    const namour = moved.timetable!.find(set => set.artist === "N'AMOUR B2B NA-NO")!;
    assert.equal(Date.parse(namour.startsAt) - Date.parse(cercel.endsAt), 5 * 60_000);
    await archiveService.chooseRouteSet(owner, id, { setId: cercel.id, fixed: true });
    await assert.rejects(archiveService.chooseRouteSet(owner, id, { setId: namour.id, fixed: true }), { code: 'SQUAD_ROUTE_CHANGED' });
    await archiveService.chooseRouteSet(owner, id, { setId: namour.id, fixed: true, replace: [cercel.id] });
    assert.deepEqual((await archiveService.detail(owner, id)).fixedSetIds, [namour.id, savage.id]);
    await archiveService.chooseRouteSet(owner, id, { setId: savage.id, fixed: false });
    await archiveService.vote(owner, id, { artistId: before.artistId!, voted: false });
    assert.deepEqual((await archiveService.detail(owner, id)).myPicks, [savage.artistId]);
  });

  await t.test('ambiguous start is never resent and a verified late capture records one refund intent', async () => {
    const event = { ...fixture('sandbox-late-capture', [2, 0]), saleState: 'OPEN' as const };
    await publish(event);
    const actor = { sessionId: 'sandbox-ambiguous-buyer' };
    await grant(event, actor.sessionId);
    const held = await ledger().reserve(actor.sessionId, { eventId: event.eventId, ...selection(event, 0, 1) }, 'sandbox-late-hold');
    let sends = 0;
    let attemptId = '';
    const service = sandbox({ async start({ externalOrderId }) {
      sends++;
      attemptId = externalOrderId;
      throw new Error('test processor response timeout');
    } });
    const input = { buyer: fakeBuyer, reservationId: held.reservationId, reservationVersion: held.version };
    const sent = await service.startOrder(actor, input, 'sandbox-late-start');
    assert.equal(sent.status, 'PAYMENT_VERIFYING');
    await assert.rejects(service.retryPayment(actor, sent.orderId, attemptId, 'ambiguous-retry'), { code: 'PAYMENT_NOT_RETRYABLE' });
    assert.equal((await service.startOrder(actor, input, 'sandbox-late-retry')).orderId, sent.orderId);
    assert.equal(sends, 1);
    now = Date.parse(held.expiresAt);
    assert.equal((await service.getOrder(actor, sent.orderId)).status, 'SUPPORT_REVIEW');
    assert.equal(await worker().releaseExpired(held.reservationId), true);
    const capture = { externalOrderId: attemptId, providerId: 'sandbox-id-late', observationId: 'sandbox-capture-after-cutoff',
      amountMinor: held.totalMinor, currency: 'RON', status: 'CAPTURED' as const };
    await Promise.all([service.observe(capture), service.observe({ ...capture, observationId: 'sandbox-second-late-delivery' })]);
    const refund = await read({ pk: `NETOPIA#${attemptId}`, sk: 'REFUND' });
    assert.equal(refund.reason, 'CAPTURED_AFTER_EXPIRY');
    assert.equal(refund.amountMinor, held.totalMinor);
    assert.equal((await service.getOrder(actor, sent.orderId)).status, 'REFUND_PENDING');
    assert.deepEqual(await service.getOrderTickets(actor, sent.orderId), []);
    await assertStock(event, 0, 2, 0);
  });
});
