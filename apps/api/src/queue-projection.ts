import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { createCluster } from '@redis/client';
import type { QueueProjection } from '@eps/core/admission/application/persistent-admission';
import type { QueueScope } from '@eps/core/admission/application/queue-control';

const id = /^[A-Za-z0-9_-]{1,128}$/u;
const cacheDurationMs = 20_000;
type Snapshot = Parameters<QueueProjection['publish']>[1];
type Operation = ({ operation: 'read'; sessionId: string } | { operation: 'publish'; snapshot: Snapshot }) & QueueScope;

function key({ eventId, saleId }: QueueScope) { return `eps:queue:v1:{${eventId}:${saleId}}`; }

interface ProjectionStorage {
  get(key: string): Promise<string | null>;
  save(key: string, snapshot: Snapshot): Promise<void>;
}

export function projectionHandler(storage: ProjectionStorage) {
  return async (input: Operation) => {
    if (!input || !id.test(input.eventId) || !id.test(input.saleId)) throw new Error('Invalid projection scope');
    if (input.operation === 'publish') {
      const { snapshot } = input;
      if (!Number.isSafeInteger(snapshot.generatedAt) || !Array.isArray(snapshot.sessions) || snapshot.sessions.length > 250
        || snapshot.sessions.some(session => typeof session !== 'string' || !id.test(session))) throw new Error('Invalid queue projection');
      await storage.save(key(input), snapshot);
      return { accepted: true };
    }
    if (input.operation !== 'read' || !id.test(input.sessionId)) throw new Error('Invalid projection operation');
    const stored = await storage.get(key(input));
    if (!stored) return null;
    const snapshot = JSON.parse(stored) as Snapshot;
    const position = snapshot.sessions.indexOf(input.sessionId) + 1;
    return { generatedAt: snapshot.generatedAt, ...(position ? { position } : {}) };
  };
}

const replaceSnapshot = `
local previous = redis.call('GET', KEYS[1])
if previous and cjson.decode(previous).generatedAt > tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1`;

let deployed: ReturnType<typeof projectionHandler> | undefined;
let disconnect: (() => void) | undefined;
export async function queueProjection(event: Operation) {
  try {
    if (!deployed) {
      const { EPS_PROFILE, VALKEY_ENDPOINT } = process.env;
      if (EPS_PROFILE !== 'aws-admission-projection' || !VALKEY_ENDPOINT || !/^[a-z0-9.-]+:6379$/u.test(VALKEY_ENDPOINT)) {
        throw new Error('Invalid Valkey endpoint configuration');
      }
      const cluster = createCluster({ rootNodes: [{ url: `rediss://${VALKEY_ENDPOINT}` }],
        defaults: { disableOfflineQueue: true, socket: { tls: true, connectTimeout: 1200, reconnectStrategy: false } } });
      disconnect = () => { if (cluster.isOpen) cluster.destroy(); };
      cluster.on('error', () => console.warn('commerce.admission_cache_error'));
      await cluster.connect();
      deployed = projectionHandler({ get: async name => (await cluster.get(name)) ?? null,
        async save(name, snapshot) {
          await cluster.eval(replaceSnapshot, { keys: [name],
            arguments: [String(snapshot.generatedAt), JSON.stringify(snapshot), String(cacheDurationMs)] });
        },
      });
    }
    return await deployed(event);
  } catch (error) {
    disconnect?.();
    disconnect = undefined;
    deployed = undefined;
    throw error;
  }
}

export function createLambdaQueueProjection(functionName: string): QueueProjection {
  const client = new LambdaClient({ maxAttempts: 1 });
  async function invoke(event: Operation) {
    const result = await client.send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(event)) }),
      { abortSignal: AbortSignal.timeout(2500) });
    if (result.FunctionError || !result.Payload) throw new Error('Queue projection is unavailable');
    return JSON.parse(Buffer.from(result.Payload).toString('utf8'));
  }
  return {
    async publish(scope, snapshot) { await invoke({ operation: 'publish', eventId: scope.eventId, saleId: scope.saleId, snapshot }); },
    async read(scope) { return await invoke({ operation: 'read', ...scope }) ?? undefined; },
  };
}
