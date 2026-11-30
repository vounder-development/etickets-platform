import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { BuyerProfile } from '@eps/core/accounts/domain/customer';
import { catalogClient } from './catalog-read.ts';

export type AccountSignIn = Readonly<{
  bindingHash: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  expiresAt: number;
  previousSessionHash?: string;
}>;

export type AccountSession = Readonly<{
  sessionId: string;
  customerId: string;
  email: string;
  expiresAt: number;
  profile?: BuyerProfile;
}>;

export interface AccountStore {
  saveSignIn(stateHash: string, signin: AccountSignIn): Promise<void>;
  takeSignIn(stateHash: string, bindingHash: string, now: number): Promise<AccountSignIn | undefined>;
  readSession(credentialHash: string, now: number): Promise<AccountSession | undefined>;
  createSession(credentialHash: string, session: AccountSession, now: number, previousHash?: string): Promise<boolean>;
  revokeSession(credentialHash: string): Promise<void>;
  resolveCustomer(identityHash: string, proposedCustomerId: string): Promise<string>;
  readProfile(customerId: string): Promise<BuyerProfile | undefined>;
  saveProfile(customerId: string, profile: BuyerProfile): Promise<void>;
}

const current = (prefix: 'SIGNIN' | 'SESSION' | 'IDENTITY' | 'PROFILE', id: string) => ({ pk: `${prefix}#${id}`, sk: 'CURRENT' });
const ttlAt = (time: number) => Math.ceil(time / 1000);
const absent = { ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' } };

export function createDynamoAccountStore({
  tableName, client = catalogClient(),
}: { tableName: string; client?: DynamoDBDocumentClient }): AccountStore {
  if (!tableName.trim()) throw new Error('A DynamoDB accounts table is required');

  async function readIdentity(identityHash: string) {
    const { Item } = await client.send(new GetCommand({
      TableName: tableName, Key: current('IDENTITY', identityHash), ConsistentRead: true,
    }));
    if (!Item) return undefined;
    if (Item.kind !== 'IDENTITY' || typeof Item.customerId !== 'string') throw new Error('Invalid identity row');
    return Item.customerId;
  }

  return {
    async saveSignIn(stateHash, signin) {
      await client.send(new PutCommand({
        TableName: tableName, Item: { ...current('SIGNIN', stateHash), kind: 'SIGNIN', ...signin, ttlAt: ttlAt(signin.expiresAt) },
        ...absent,
      }));
    },
    async takeSignIn(stateHash, bindingHash, now) {
      try {
        const { Attributes } = await client.send(new DeleteCommand({
          TableName: tableName, Key: current('SIGNIN', stateHash), ReturnValues: 'ALL_OLD',
          ConditionExpression: '#kind = :signin AND #binding = :binding AND #expires > :now',
          ExpressionAttributeNames: { '#kind': 'kind', '#binding': 'bindingHash', '#expires': 'expiresAt' },
          ExpressionAttributeValues: { ':signin': 'SIGNIN', ':binding': bindingHash, ':now': now },
        }));
        if (!Attributes) return undefined;
        const { nonce, verifier, returnTo, expiresAt, previousSessionHash } = Attributes as AccountSignIn;
        return { bindingHash, nonce, verifier, returnTo, expiresAt, ...(previousSessionHash ? { previousSessionHash } : {}) };
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return undefined;
        throw error;
      }
    },
    async readSession(credentialHash, now) {
      const { Item } = await client.send(new GetCommand({
        TableName: tableName, Key: current('SESSION', credentialHash), ConsistentRead: true,
      }));
      if (Item?.kind !== 'SESSION' || typeof Item.sessionId !== 'string' || typeof Item.customerId !== 'string'
        || typeof Item.email !== 'string' || !Number.isSafeInteger(Item.expiresAt) || Item.expiresAt <= now) return undefined;
      const { sessionId, customerId, email, expiresAt, profile } = Item as AccountSession;
      return { sessionId, customerId, email, expiresAt, ...(profile ? { profile } : {}) };
    },
    async createSession(credentialHash, session, now, previousHash) {
      const put = {
        TableName: tableName,
        Item: { ...current('SESSION', credentialHash), kind: 'SESSION', ...session, ttlAt: ttlAt(session.expiresAt) },
        ...absent,
      };
      try {
        if (!previousHash) {
          await client.send(new PutCommand(put));
        } else {
          await client.send(new TransactWriteCommand({ TransactItems: [
            { Delete: {
              TableName: tableName, Key: current('SESSION', previousHash),
              ConditionExpression: '#kind = :session AND #expires > :now',
              ExpressionAttributeNames: { '#kind': 'kind', '#expires': 'expiresAt' },
              ExpressionAttributeValues: { ':session': 'SESSION', ':now': now },
            } },
            { Put: put },
          ] }));
        }
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return false;
        if (error instanceof TransactionCanceledException) {
          const codes = (error.CancellationReasons ?? []).map(reason => reason.Code).filter(code => code && code !== 'None');
          if (codes.length && codes.every(code => code === 'ConditionalCheckFailed' || code === 'TransactionConflict')) return false;
        }
        throw error;
      }
    },
    async revokeSession(credentialHash) {
      await client.send(new DeleteCommand({ TableName: tableName, Key: current('SESSION', credentialHash) }));
    },
    async readProfile(customerId) {
      const { Item } = await client.send(new GetCommand({ TableName: tableName, Key: current('PROFILE', customerId), ConsistentRead: true }));
      if (Item?.kind === 'BUYER_PROFILE') return Item.profile as BuyerProfile | undefined;
    },
    async saveProfile(customerId, profile) {
      await client.send(new PutCommand({ TableName: tableName,
        Item: { ...current('PROFILE', customerId), kind: 'BUYER_PROFILE', profile } }));
    },
    async resolveCustomer(identityHash, proposedCustomerId) {
      const existing = await readIdentity(identityHash);
      if (existing) return existing;
      try {
        await client.send(new PutCommand({
          TableName: tableName, Item: { ...current('IDENTITY', identityHash), kind: 'IDENTITY', customerId: proposedCustomerId },
          ...absent,
        }));
        return proposedCustomerId;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) {
          const winner = await readIdentity(identityHash);
          if (winner) return winner;
        }
        throw error;
      }
    },
  };
}
