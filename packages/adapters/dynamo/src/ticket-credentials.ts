import { GetCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { credentialFingerprint } from '@eps/core/fulfillment/application/gate';
import type { Ticket } from '@eps/core/fulfillment/domain/ticket';
import type { Key } from './catalog-items.ts';

type Write = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
export const ticketKey = (id: string): Key => ({ pk: `TICKET#${id}`, sk: 'CURRENT' });
export const ticketCredentialKey = (fingerprint: string): Key => ({ pk: `TICKET_CREDENTIAL#${fingerprint}`, sk: 'CURRENT' });

export function sameTicket(TableName: string, ticket: Ticket) {
  return { TableName, Key: ticketKey(ticket.id), ConditionExpression: '#ticket = :current',
    ExpressionAttributeNames: { '#ticket': 'ticket' }, ExpressionAttributeValues: { ':current': ticket } };
}

export function putTicketCredential(TableName: string, ticket: Pick<Ticket, 'credential' | 'id'>, ttlAt?: number): Write {
  return { Put: { TableName, Item: { ...ticketCredentialKey(credentialFingerprint(ticket.credential)),
    kind: 'TICKET_CREDENTIAL', ticketId: ticket.id, ...(ttlAt === undefined ? {} : { ttlAt }) },
    ConditionExpression: 'attribute_not_exists(pk)' } };
}

export async function rotateTicketCredential(client: DynamoDBDocumentClient, TableName: string, current: Ticket, next: Ticket): Promise<Write[]> {
  if (current.credential === next.credential) return [];
  const { Item } = await client.send(new GetCommand({
    TableName, Key: ticketKey(current.id), ProjectionExpression: 'ttlAt', ConsistentRead: true,
  }));
  return [putTicketCredential(TableName, next, Item?.ttlAt)];
}
