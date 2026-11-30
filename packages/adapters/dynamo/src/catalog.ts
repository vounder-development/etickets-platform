import { catalogClient, createCatalogQueries, type DynamoCatalogOptions } from './catalog-read.ts';
import { createCatalogWriter } from './catalog-write.ts';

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
