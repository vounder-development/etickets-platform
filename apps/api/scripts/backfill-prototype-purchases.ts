import { createRequire } from 'node:module';
import type { PersistentOrder } from '@eps/core/commerce/application/persistent-orders';
import { prototypeBuyerOrder } from '@eps/dynamo/orders';
import { createDynamoSandboxPaymentStore } from '@eps/dynamo/sandbox-payments';
import { purchaseDemoTenantId } from '../../../packages/bootstrap/src/purchase-demo-catalog.ts';

const require = createRequire(new URL('../../../packages/adapters/dynamo/package.json', import.meta.url));
const { DynamoDBClient, ConditionalCheckFailedException } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand, PutCommand } = require('@aws-sdk/lib-dynamodb');
const TableName = process.argv[2];
if (process.env.AWS_PROFILE !== 'vounder-prod' || process.env.AWS_REGION !== 'eu-central-1' || TableName !== 'eps-prototype-commerce') {
  throw new Error('Use make backfill-prototype-purchases with the isolated prototype commerce table.');
}

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sandbox = createDynamoSandboxPaymentStore({ commerceTableName: TableName, client, tenantId: purchaseDemoTenantId });
let cursor: Record<string, unknown> | undefined;
let indexed = 0;
do {
  const page = await client.send(new ScanCommand({
    TableName, ExclusiveStartKey: cursor, Limit: 100,
    FilterExpression: '#kind = :order AND sk = :current',
    ExpressionAttributeNames: { '#kind': 'kind', '#order': 'order' },
    ExpressionAttributeValues: { ':order': 'ORDER', ':current': 'CURRENT' },
    ProjectionExpression: '#order, ttlAt',
  }));
  for (const item of page.Items ?? []) {
    const { order, ttlAt } = item as { order: PersistentOrder; ttlAt: number };
    if (order?.tenantId !== purchaseDemoTenantId || !Number.isSafeInteger(ttlAt) || ttlAt * 1000 <= Date.now()) continue;
    const issued = order.paymentMode === 'NETOPIA_SANDBOX'
      ? Boolean((await sandbox.readPayment(order.attemptId))?.ticketIds?.length)
      : order.status === 'TICKETS_READY' && order.ticketIds.length > 0;
    if (!issued) continue;
    try {
      await client.send(new PutCommand({
        TableName, Item: prototypeBuyerOrder(order, { ttlAt }),
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
      indexed++;
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }
  cursor = page.LastEvaluatedKey;
} while (cursor);
console.log(`Indexed ${indexed} existing issued prototype orders by buyer email.`);
