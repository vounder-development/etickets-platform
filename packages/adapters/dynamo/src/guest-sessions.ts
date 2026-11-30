import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { catalogClient } from './catalog-read.ts';

export type GuestSession = Readonly<{ sessionId: string; expiresAt: number }>;

export interface GuestSessions {
  read(credentialHash: string, now: number): Promise<GuestSession | undefined>;
  create(credentialHash: string, session: GuestSession): Promise<void>;
}

export const guestKey = (credentialHash: string) => ({ pk: `GUEST#${credentialHash}`, sk: 'CURRENT' });

export function createDynamoGuestSessions({ tableName, client = catalogClient() }: {
  tableName: string; client?: DynamoDBDocumentClient;
}): GuestSessions {
  if (!tableName.trim()) throw new Error('An accounts table is required for staging guest sessions');
  return {
    async read(credentialHash, now) {
      const { Item } = await client.send(new GetCommand({ TableName: tableName, Key: guestKey(credentialHash), ConsistentRead: true }));
      if (Item?.kind !== 'GUEST' || typeof Item.sessionId !== 'string' || typeof Item.expiresAt !== 'number' || Item.expiresAt <= now) return;
      return { sessionId: Item.sessionId, expiresAt: Item.expiresAt };
    },
    async create(credentialHash, session) {
      await client.send(new PutCommand({ TableName: tableName, Item: {
        ...guestKey(credentialHash), kind: 'GUEST', ...session, ttlAt: Math.ceil(session.expiresAt / 1000),
      }, ConditionExpression: 'attribute_not_exists(pk)' }));
    },
  };
}
