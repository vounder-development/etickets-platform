import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { AccessGrant, AccessProof, PurchaseAccessStore } from '@eps/core/commerce/application/persistent-access';
import type { AccessMail } from '@eps/core/communications/domain/access-mail';
import type { PersistentOrder } from '@eps/core/commerce/application/persistent-orders';
import type { Ticket } from '@eps/core/fulfillment/domain/ticket';
import { catalogClient } from './catalog-read.ts';
import type { Key } from './catalog-items.ts';
import { guestKey } from './guest-sessions.ts';
import { orderKey, prototypeTicketKey } from './orders.ts';
import { commitReservationWrite } from './reservations.ts';
import { rotateTicketCredential } from './ticket-credentials.ts';

type Write = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
const current = (pk: string): Key => ({ pk, sk: 'CURRENT' });
const mailPartition = 'MAIL#OUTBOX';
const outboxKey = (id: string): Key => ({ pk: mailPartition, sk: id });
const proofKey = (hash: string) => current('ACCESS_PROOF#' + hash);
const throttleKey = (key: string) => current('ACCESS_THROTTLE#' + key);
const grantKey = (scope: string, kind: string, id: string): Key => ({ pk: 'ACCESS_GRANT#' + scope, sk: kind + '#' + id });
const ttlAt = (time: number) => Math.ceil(time / 1000);
const absent = 'attribute_not_exists(pk)';

export function accessMailWrite(TableName: string, mail: AccessMail): Write {
  return { Put: { TableName, Item: { ...outboxKey(mail.id), kind: 'ACCESS_MAIL', mail,
    ttlAt: ttlAt(mail.expiresAt + 86_400_000) }, ConditionExpression: absent } };
}

function throttleWrite(TableName: string, key: string, now: number): Write {
  const expiresAt = now + 60_000;
  return { Put: { TableName, Item: { ...throttleKey(key), expiresAt, ttlAt: ttlAt(expiresAt) },
    ConditionExpression: absent + ' OR expiresAt <= :now', ExpressionAttributeValues: { ':now': now } } };
}

export function createDynamoPurchaseAccess({ commerceTableName: TableName, accountsTableName, client = catalogClient() }: {
  commerceTableName: string; accountsTableName?: string; client?: DynamoDBDocumentClient;
}) {
  const commit = (writes: Write[]) => commitReservationWrite(client, writes);
  async function read<T>(Key: Key): Promise<T | undefined> {
    return (await client.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item as T | undefined;
  }

  function ticketUpdate({ current: before, next }: { current: Ticket; next: Ticket }): NonNullable<Write['Update']> {
    return { TableName, Key: prototypeTicketKey(before.id), UpdateExpression: 'SET #ticket = :next',
      ConditionExpression: '#ticket = :previous AND #kind IN (:sandbox, :prototype)',
      ExpressionAttributeNames: { '#ticket': 'ticket', '#kind': 'kind' },
      ExpressionAttributeValues: { ':previous': before, ':next': next, ':sandbox': 'SANDBOX_TICKET', ':prototype': 'PROTOTYPE_TICKET' } };
  }

  const store: PurchaseAccessStore = {
    async readOrder(id) {
      const row = await read<{ kind: string; order?: PersistentOrder }>(orderKey(id));
      return row?.kind === 'ORDER' && row.order?.id === id ? row.order : undefined;
    },
    async readTicket(id) {
      const row = await read<{ kind: string; ticket?: Ticket }>(prototypeTicketKey(id));
      return (row?.kind === 'SANDBOX_TICKET' || row?.kind === 'PROTOTYPE_TICKET') && row.ticket?.id === id ? row.ticket : undefined;
    },
    async readProof(hash) {
      const row = await read<{ proof?: AccessProof; consumedAt?: number }>(proofKey(hash));
      return row?.consumedAt === undefined ? row?.proof : undefined;
    },
    async readGrant(scope, kind, id) {
      return (await read<{ grant?: AccessGrant }>(grantKey(scope, kind, id)))?.grant;
    },
    async listGrants(scope, kind) {
      const grants: AccessGrant[] = [];
      let cursor: Record<string, unknown> | undefined;
      do {
        const page = await client.send(new QueryCommand({ TableName, ConsistentRead: true, ExclusiveStartKey: cursor,
          KeyConditionExpression: 'pk = :scope AND begins_with(sk, :kind)',
          ExpressionAttributeValues: { ':scope': 'ACCESS_GRANT#' + scope, ':kind': kind + '#' } }));
        for (const row of page.Items ?? []) if (row.grant) grants.push(row.grant as AccessGrant);
        cursor = page.LastEvaluatedKey;
      } while (cursor);
      return grants;
    },
    async readIntent(id) {
      return (await read<{ intent?: Awaited<ReturnType<PurchaseAccessStore['readIntent']>> }>(current('ACCESS_INTENT#' + id)))?.intent;
    },
    async saveIntent(id, intent) {
      await client.send(new PutCommand({ TableName, Item: { ...current('ACCESS_INTENT#' + id), intent,
        ttlAt: ttlAt(intent.expiresAt) }, ConditionExpression: absent }));
    },
    enqueue(mail, cooldown) {
      return commit([throttleWrite(TableName, cooldown, mail.createdAt), accessMailWrite(TableName, mail)]);
    },
    async throttled(key, now) {
      return ((await read<{ expiresAt: number }>(throttleKey(key)))?.expiresAt ?? 0) > now;
    },
    changeTicket(change, mail) {
      return commit([{ Update: ticketUpdate(change) },
        ...(mail ? [throttleWrite(TableName, 'INVITE#' + change.current.id, mail.createdAt), accessMailWrite(TableName, mail)] : [])]);
    },
    async redeem({ now, proofHash, rotation, grants, change, mail, ticketGuard, attach }) {
      if (!accountsTableName) throw new Error('An accounts table is required to rotate guest access');
      const { previousHash, nextHash, sessionId, expiresAt } = rotation;
      return commit([
        ...(proofHash ? [{ Update: { TableName, Key: proofKey(proofHash),
          UpdateExpression: 'SET consumedAt = :now',
          ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(consumedAt) AND #proof.expiresAt > :now',
          ExpressionAttributeNames: { '#proof': 'proof' }, ExpressionAttributeValues: { ':now': now },
        } }] : []),
        ...(change ? [{ Update: ticketUpdate(change) }, ...await rotateTicketCredential(client, TableName, change.current, change.next)] : []),
        ...(mail ? [accessMailWrite(TableName, mail)] : []),
        ...(ticketGuard ? [{ ConditionCheck: { TableName, Key: prototypeTicketKey(ticketGuard.id),
          ConditionExpression: '#ticket = :current', ExpressionAttributeNames: { '#ticket': 'ticket' },
          ExpressionAttributeValues: { ':current': ticketGuard } } }] : []),
        ...(attach ? [{ Update: { TableName, Key: orderKey(attach.order.id),
          UpdateExpression: 'SET #order = :next', ConditionExpression: '#order = :previous',
          ExpressionAttributeNames: { '#order': 'order' },
          ExpressionAttributeValues: { ':previous': attach.order, ':next': { ...attach.order, customerId: attach.customerId } },
        } }] : []),
        ...grants.map(grant => ({ Put: { TableName, Item: { ...grantKey(grant.scope, grant.kind, grant.resourceId),
          grant, ttlAt: ttlAt(grant.expiresAt) } } })),
        { Delete: { TableName: accountsTableName, Key: guestKey(previousHash),
          ConditionExpression: 'sessionId = :session AND expiresAt > :now',
          ExpressionAttributeValues: { ':session': sessionId, ':now': now } } },
        { Put: { TableName: accountsTableName, Item: { ...guestKey(nextHash), kind: 'GUEST', sessionId, expiresAt,
          ttlAt: ttlAt(expiresAt) }, ConditionExpression: absent } },
      ]);
    },
  };

  return {
    ...store,
    async pendingMail() {
      const { Items = [] } = await client.send(new QueryCommand({ TableName, Limit: 50,
        KeyConditionExpression: 'pk = :partition', ExpressionAttributeValues: { ':partition': mailPartition },
        ProjectionExpression: 'sk' }));
      return Items.map(row => row.sk as string);
    },
    async claimMail(id: string, now: number, leaseId: string) {
      try {
        const { Attributes } = await client.send(new UpdateCommand({ TableName, Key: outboxKey(id),
          UpdateExpression: 'SET leaseUntil = :until, leaseId = :lease ADD attempts :one',
          ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now)',
          ExpressionAttributeValues: { ':until': now + 45_000, ':lease': leaseId, ':now': now, ':one': 1 }, ReturnValues: 'ALL_NEW' }));
        return Attributes as { mail: AccessMail; attempts: number } | undefined;
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
      }
    },
    async ensureProof(hash: string, proof: AccessProof) {
      try {
        await client.send(new PutCommand({ TableName, Item: { ...proofKey(hash), proof, ttlAt: ttlAt(proof.expiresAt) }, ConditionExpression: absent }));
        return true;
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        return Boolean(await store.readProof(hash));
      }
    },
    finishMail(id: string, leaseId: string, now: number, status: 'SENT' | 'FAILED' | 'CANCELLED', providerId?: string) {
      return commit([{ Delete: { TableName, Key: outboxKey(id), ConditionExpression: 'leaseId = :lease',
        ExpressionAttributeValues: { ':lease': leaseId } } }, { Put: { TableName,
        Item: { ...current('MAIL#' + id), status, updatedAt: now, ttlAt: ttlAt(now + 7 * 86_400_000),
          ...(providerId ? { providerId } : {}) }, ConditionExpression: absent } }]);
    },
    async deliveryStatus(id: string, providerId: string, status: 'DELIVERED' | 'BOUNCED', now: number) {
      try {
        await client.send(new UpdateCommand({ TableName, Key: current('MAIL#' + id),
          UpdateExpression: 'SET #status = :status, updatedAt = :now',
          ConditionExpression: 'providerId = :provider AND (#status = :sent OR #status = :delivered)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':provider': providerId, ':status': status, ':now': now, ':sent': 'SENT', ':delivered': 'DELIVERED' } }));
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        const row = await read(current('MAIL#' + id));
        if (!row && await read(outboxKey(id))) throw error;
      }
    },
  };
}
