import { catalogClient, createCatalogQueries, type DynamoCatalogOptions } from './catalog-read.ts';
import { createCatalogWriter } from './catalog-write.ts';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export { canAddPublishedImage, DynamoCatalogError, isOfficialCatalogSource, type CatalogMutation, type PrototypeOfferPrice } from './catalog-write.ts';

export function createDynamoCatalog({
  tableName, inventoryTableName, client = catalogClient(), clock = Date.now,
}: DynamoCatalogOptions & { inventoryTableName?: string; clock?: () => number }) {
  if (!tableName.trim()) throw new Error('A DynamoDB catalog table is required');
  const { readHead, ...queries } = createCatalogQueries({ tableName, client });
  return {
    ...queries,
    ...createCatalogWriter({ tableName, inventoryTableName: inventoryTableName?.trim() || undefined, client, readHead, now: clock }),
  };
}

export function createOrganizerMembershipReader(tableName: string, client: DynamoDBDocumentClient = catalogClient()) {
  return async (customerId: string): Promise<string | undefined> => {
    const { Item } = await client.send(new GetCommand({ TableName: tableName,
      Key: { pk: `ORGANIZER#${customerId}`, sk: 'MEMBERSHIP' }, ConsistentRead: true }));
    if (Item?.kind === 'ORGANIZER' && typeof Item.tenantId === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(Item.tenantId)) return Item.tenantId;
  };
}
