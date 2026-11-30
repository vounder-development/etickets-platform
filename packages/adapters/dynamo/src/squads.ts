import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { GateWait, Squad, SquadStore } from '@eps/core/squads/application/squad';
import { catalogClient } from './catalog-read.ts';
import { commitReservationWrite } from './reservations.ts';

const squadKey = (id: string) => ({ pk: 'SQUAD#' + id, sk: 'CURRENT' });
const memberKey = (id: string) => 'SQUAD_MEMBER#' + id;
const gatesKey = (id: string) => 'GATE_WAIT#' + id;

export function createDynamoSquadStore({ commerceTableName: TableName, client = catalogClient() }: {
  commerceTableName: string; client?: DynamoDBDocumentClient;
}): SquadStore & { reportGate(eventId: string, operatorId: string, scope: string, wait: GateWait): Promise<boolean> } {
  async function rows(pk: string) {
    const items: Record<string, unknown>[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const result = await client.send(new QueryCommand({ TableName, ConsistentRead: true, ExclusiveStartKey: cursor,
        KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk },
      }));
      items.push(...(result.Items ?? []));
      cursor = result.LastEvaluatedKey;
    } while (cursor);
    return items;
  }
  return {
    async read(id) {
      const { Item } = await client.send(new GetCommand({ TableName, Key: squadKey(id), ConsistentRead: true }));
      if (Item?.kind === 'SQUAD') return Item.squad as Squad;
    },
    async listIds(customerId) {
      return (await rows(memberKey(customerId))).flatMap(item => typeof item.squadId === 'string' ? [item.squadId] : []);
    },
    save(next, previousRevision, newMemberId) {
      return commitReservationWrite(client, [
        { Put: { TableName, Item: { ...squadKey(next.id), kind: 'SQUAD', squad: next },
          ...(previousRevision === undefined ? { ConditionExpression: 'attribute_not_exists(pk)' } : {
            ConditionExpression: '#group.revision = :previous', ExpressionAttributeNames: { '#group': 'squad' },
            ExpressionAttributeValues: { ':previous': previousRevision },
          }),
        } },
        ...(newMemberId ? [{ Put: { TableName, Item: { pk: memberKey(newMemberId), sk: 'SQUAD#' + next.id,
          kind: 'SQUAD_MEMBER', squadId: next.id }, ConditionExpression: 'attribute_not_exists(pk)' } }] : []),
      ]);
    },
    async gateWaits(eventId) {
      return (await rows(gatesKey(eventId))).flatMap(item => item.kind === 'GATE_WAIT' ? [item.wait as GateWait] : []);
    },
    reportGate(eventId, operatorId, scope, wait) {
      const gate = wait.gate.normalize('NFC').replace(/\s+/gu, ' ');
      return commitReservationWrite(client, [
        { ConditionCheck: { TableName, Key: { pk: 'GATE_OPERATOR#' + operatorId, sk: 'EVENT#' + scope },
          ConditionExpression: '#kind = :operator', ExpressionAttributeNames: { '#kind': 'kind' },
          ExpressionAttributeValues: { ':operator': 'GATE_OPERATOR' } } },
        { Put: { TableName, Item: { pk: gatesKey(eventId), sk: gate.toLocaleLowerCase('ro-RO'),
          kind: 'GATE_WAIT', wait: { ...wait, gate }, ttlAt: Math.ceil(wait.reportedAt / 1000) + 3600 },
          ConditionExpression: 'attribute_not_exists(#wait) OR #wait.reportedAt <= :time',
          ExpressionAttributeNames: { '#wait': 'wait' }, ExpressionAttributeValues: { ':time': wait.reportedAt } } },
      ]);
    },
  };
}
