import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { TicketMutationStore } from '@eps/core/fulfillment/application/persistent-tickets';
import { catalogClient } from './catalog-read.ts';
import { prototypeTicketKey } from './orders.ts';
import { accessMailWrite } from './purchase-access.ts';
import { commitReservationWrite } from './reservations.ts';
import { rotateTicketCredential } from './ticket-credentials.ts';

const receiptKey = ({ ticketId, receiptId }: { ticketId: string; receiptId: string }) =>
  ({ ...prototypeTicketKey(ticketId), sk: `ACTION#${receiptId}` });

export function createDynamoTicketMutationStore({ commerceTableName: TableName, client = catalogClient() }: {
  commerceTableName: string; client?: DynamoDBDocumentClient;
}): TicketMutationStore {
  return {
    async readReceipt(key) {
      const { Item } = await client.send(new GetCommand({ TableName, Key: receiptKey(key), ConsistentRead: true }));
      if (Item?.kind === 'TICKET_ACTION' && typeof Item.fingerprint === 'string') return Item.fingerprint;
    },
    async update({ key, current, updated, fingerprint, now, action, actorHash, mail }) {
      return commitReservationWrite(client, [{
        Update: {
          TableName, Key: prototypeTicketKey(key.ticketId),
          UpdateExpression: 'SET #ticket = :updated',
          ConditionExpression: '#kind IN (:sandbox, :simulated) AND #ticket = :current',
          ExpressionAttributeNames: { '#kind': 'kind', '#ticket': 'ticket' },
          ExpressionAttributeValues: { ':sandbox': 'SANDBOX_TICKET', ':simulated': 'PROTOTYPE_TICKET', ':current': current, ':updated': updated },
        },
      }, {
        Put: {
          TableName, Item: { ...receiptKey(key), kind: 'TICKET_ACTION', fingerprint, action, actorHash,
            ticketVersion: updated.version, recordedAt: now, ttlAt: Math.ceil(now / 1000) + 7 * 86_400 },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      }, ...await rotateTicketCredential(client, TableName, current, updated), ...(mail ? [accessMailWrite(TableName, mail)] : [])]);
    },
  };
}
