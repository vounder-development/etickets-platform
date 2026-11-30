import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { GateReceipt, GateScanKey, GateStore } from '@eps/core/fulfillment/application/gate';
import type { Ticket } from '@eps/core/fulfillment/domain/ticket';
import type { Key } from './catalog-items.ts';
import { catalogClient } from './catalog-read.ts';
import { commitReservationWrite } from './reservations.ts';
import { sameTicket, ticketCredentialKey, ticketKey } from './ticket-credentials.ts';

const operatorKey = (operatorId: string, eventId: string): Key => ({ pk: `GATE_OPERATOR#${operatorId}`, sk: `EVENT#${eventId}` });
const scanKey = ({ eventId, scanId }: GateScanKey): Key => ({ pk: `GATE_SCAN#${eventId}`, sk: `SCAN#${scanId}` });
const requestKey = ({ eventId, operatorId, requestKey }: GateScanKey): Key => ({
  pk: `GATE_SCAN#${eventId}`, sk: `REQUEST#${operatorId}#${requestKey}`,
});

export function createDynamoGateStore({ commerceTableName: TableName, client = catalogClient() }: {
  commerceTableName: string; client?: DynamoDBDocumentClient;
}): GateStore & { listEventIds(operatorId: string): Promise<string[]> } {
  const read = async (Key: Key) => (await client.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item;
  return {
    async scope(eventId, operatorId) {
      if ((await read(operatorKey(operatorId, eventId)))?.kind === 'GATE_OPERATOR') return eventId;
      if ((await read(operatorKey(operatorId, '*')))?.kind === 'GATE_OPERATOR') return '*';
    },
    async listEventIds(operatorId) {
      const eventIds: string[] = [];
      let cursor: Record<string, unknown> | undefined;
      do {
        const page = await client.send(new QueryCommand({ TableName, ConsistentRead: true, ExclusiveStartKey: cursor,
          KeyConditionExpression: 'pk = :operator AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':operator': operatorKey(operatorId, '*').pk, ':prefix': 'EVENT#' },
        }));
        for (const row of page.Items ?? []) {
          if (row.kind === 'GATE_OPERATOR' && typeof row.sk === 'string') eventIds.push(row.sk.slice('EVENT#'.length));
        }
        cursor = page.LastEvaluatedKey;
      } while (cursor);
      return eventIds;
    },
    async readReceipts(key) {
      const rows = await Promise.all([read(scanKey(key)), read(requestKey(key))]);
      return rows.flatMap(row => row?.kind === 'GATE_SCAN' ? [row.receipt as GateReceipt] : []);
    },
    async findTicket(fingerprint) {
      const pointer = await read(ticketCredentialKey(fingerprint));
      if (pointer?.kind !== 'TICKET_CREDENTIAL' || typeof pointer.ticketId !== 'string') return;
      const row = await read(ticketKey(pointer.ticketId));
      if (row?.kind === 'SANDBOX_TICKET' || row?.kind === 'PROTOTYPE_TICKET') return row.ticket as Ticket;
    },
    record({ key, scope, receipt, ticket, now }) {
      const guard = sameTicket(TableName, ticket);
      return commitReservationWrite(client, [
        { ConditionCheck: { TableName, Key: operatorKey(key.operatorId, scope), ConditionExpression: '#kind = :operator',
          ExpressionAttributeNames: { '#kind': 'kind' }, ExpressionAttributeValues: { ':operator': 'GATE_OPERATOR' } } },
        receipt.result.accepted ? { Update: { ...guard, UpdateExpression: 'SET #ticket = :next',
          ExpressionAttributeValues: { ...guard.ExpressionAttributeValues,
            ':next': { ...ticket, scannedAt: now, version: ticket.version + 1 } } } } : { ConditionCheck: guard },
        ...[scanKey(key), requestKey(key)].map(receiptKey => ({ Put: { TableName, ConditionExpression: 'attribute_not_exists(pk)',
          Item: { ...receiptKey, kind: 'GATE_SCAN', receipt, operatorId: key.operatorId, recordedAt: now,
            ttlAt: Math.ceil(now / 1000) + 7 * 86_400 } } })),
      ]);
    },
  };
}
