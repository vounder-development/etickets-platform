import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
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
}): GateStore {
  const read = async (Key: Key) => (await client.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item;
  return {
    async canScan(eventId, operatorId) {
      return (await read(operatorKey(operatorId, eventId)))?.kind === 'GATE_OPERATOR';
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
    record({ key, receipt, ticket, now }) {
      const guard = sameTicket(TableName, ticket);
      return commitReservationWrite(client, [
        { ConditionCheck: { TableName, Key: operatorKey(key.operatorId, key.eventId), ConditionExpression: '#kind = :operator',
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
