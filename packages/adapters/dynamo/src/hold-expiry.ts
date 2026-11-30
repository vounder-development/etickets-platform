import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { HoldExpiryStore } from '@eps/core/commerce/application/persistent-reservations';
import type { Reservation } from '@eps/core/commerce/domain/models';
import { catalogClient } from './catalog-read.ts';
import { commitReservationWrite, holdKey, holdShards, readReservationStock, stockUpdate } from './reservations.ts';

export function createDynamoHoldExpiryStore({ tableName, indexName, client = catalogClient() }: {
  tableName: string; indexName: string; client?: DynamoDBDocumentClient;
}): HoldExpiryStore {
  if (!tableName.trim() || !indexName.trim()) throw new Error('A commerce table and hold expiry index are required');

  return {
    readStock: key => readReservationStock(client, tableName, key),
    async readReservation(id) {
      const { Item } = await client.send(new GetCommand({ TableName: tableName, Key: holdKey(id), ConsistentRead: true }));
      if (Item?.kind === 'HOLD' && Item.reservation?.id === id) return Item.reservation as Reservation;
    },
    async findDueReservationIds(now) {
      const pages = await Promise.all(holdShards.map(shard => client.send(new QueryCommand({
        TableName: tableName, IndexName: indexName, Limit: 16,
        KeyConditionExpression: '#shard = :shard AND #due <= :now',
        ExpressionAttributeNames: { '#shard': 'holdShard', '#due': 'holdDueAt' },
        ExpressionAttributeValues: { ':shard': shard, ':now': now },
      }))));
      return pages.flatMap(({ Items = [] }) => Items.flatMap(item =>
        typeof item.pk === 'string' && item.pk.startsWith('HOLD#') && item.sk === 'CURRENT' ? [item.pk.slice(5)] : []));
    },
    releaseHold({ now, current, stock }) {
      const released: Reservation = { ...current, state: 'RELEASED', version: current.version + 1 };
      return commitReservationWrite(client, [
        stockUpdate(tableName, stock, -current.selection.quantity),
        { Update: {
          TableName: tableName, Key: holdKey(current.id),
          UpdateExpression: 'SET #reservation = :released REMOVE #shard, #due',
          ConditionExpression: '#kind = :kind AND #reservation = :current AND #reservation.#state = :active AND #due = :cutoff AND #due <= :now',
          ExpressionAttributeNames: {
            '#kind': 'kind', '#reservation': 'reservation', '#state': 'state', '#shard': 'holdShard', '#due': 'holdDueAt',
          },
          ExpressionAttributeValues: {
            ':kind': 'HOLD', ':current': current, ':active': 'ACTIVE', ':released': released, ':cutoff': current.cutoffAt, ':now': now,
          },
        } },
      ]);
    },
  };
}
