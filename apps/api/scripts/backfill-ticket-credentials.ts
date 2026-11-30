import { createRequire } from 'node:module';
import { credentialFingerprint } from '@eps/core/fulfillment/application/gate';
import type { Ticket } from '@eps/core/fulfillment/domain/ticket';
import { commitReservationWrite } from '@eps/dynamo/reservations';
import { putTicketCredential, ticketCredentialKey, ticketKey } from '@eps/dynamo/ticket-credentials';

const require = createRequire(new URL('../../../packages/adapters/dynamo/package.json', import.meta.url));
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');
const TableName = process.argv[2];
if (process.env.AWS_PROFILE !== 'vounder-prod' || process.env.AWS_REGION !== 'eu-central-1' || TableName !== 'eps-prototype-commerce') {
  throw new Error('Use make backfill-ticket-credentials with the isolated prototype commerce table.');
}

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
let cursor: Record<string, unknown> | undefined;
let indexed = 0;
let existing = 0;
do {
  const page = await client.send(new ScanCommand({
    TableName, ExclusiveStartKey: cursor, Limit: 100, ConsistentRead: true,
    FilterExpression: '#kind IN (:prototype, :sandbox) AND sk = :current',
    ExpressionAttributeNames: { '#kind': 'kind', '#ticket': 'ticket', '#id': 'id', '#credential': 'credential' },
    ExpressionAttributeValues: { ':prototype': 'PROTOTYPE_TICKET', ':sandbox': 'SANDBOX_TICKET', ':current': 'CURRENT' },
    ProjectionExpression: '#ticket.#id, #ticket.#credential, ttlAt',
  }));
  for (const item of page.Items ?? []) {
    const { ticket, ttlAt } = item as { ticket?: Pick<Ticket, 'credential' | 'id'>; ttlAt?: number };
    if (!ticket?.id || !ticket.credential || (ttlAt !== undefined && ttlAt * 1000 <= Date.now())) continue;
    const changed = await commitReservationWrite(client, [
      { ConditionCheck: { TableName, Key: ticketKey(ticket.id), ConditionExpression: '#ticket.#credential = :credential',
        ExpressionAttributeNames: { '#ticket': 'ticket', '#credential': 'credential' },
        ExpressionAttributeValues: { ':credential': ticket.credential } } },
      putTicketCredential(TableName, ticket, ttlAt),
    ]);
    if (changed) indexed++;
    else {
      const { Item } = await client.send(new GetCommand({
        TableName, Key: ticketCredentialKey(credentialFingerprint(ticket.credential)), ConsistentRead: true,
      }));
      if (Item?.ticketId === ticket.id) existing++;
      else if (Item) throw new Error('A ticket credential resolves to an unexpected ticket.');
      // A credential rotated after the scan is indexed by the rotation transaction.
    }
  }
  cursor = page.LastEvaluatedKey;
} while (cursor);
console.log(`Indexed ${indexed} existing ticket credentials. ${existing} were already indexed.`);
