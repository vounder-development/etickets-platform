import { catalogClient, createCatalogQueries, type DynamoCatalogOptions } from './catalog-read.ts';
import { createCatalogWriter } from './catalog-write.ts';

export { canAddPublishedImage, DynamoCatalogError, isOfficialCatalogSource, type CatalogMutation } from './catalog-write.ts';

export function createDynamoCatalog({ tableName, client = catalogClient(), clock = Date.now }: DynamoCatalogOptions & { clock?: () => number }) {
  if (!tableName.trim()) throw new Error('A DynamoDB catalog table is required');
  const { readHead, ...queries } = createCatalogQueries({ tableName, client });
  return { ...queries, ...createCatalogWriter({ tableName, client, readHead, now: clock }) };
}
