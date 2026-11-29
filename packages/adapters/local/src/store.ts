import type { Table, TicketingStore } from '../../../core/src/commerce/application/store.ts';

export function createMemoryTicketingStore(): TicketingStore {
  let journal: Array<() => void> | undefined;

  function table<T>(): Table<T> {
    const data = new Map<string, T>();
    function remember(key: string) {
      if (!journal) throw new Error('Ticketing writes require a transaction');
      const previous = data.get(key);
      journal.push(previous === undefined ? () => data.delete(key) : () => data.set(key, previous));
    }

    return {
      get: key => data.get(key),
      values: () => data.values(),
      set(key, value) {
        remember(key);
        data.set(key, value);
      },
      delete(key) {
        remember(key);
        data.delete(key);
      },
    };
  }

  return {
    stock: table(),
    queue: table(),
    admissionRates: table(),
    reservations: table(),
    orders: table(),
    orderReferences: table(),
    attempts: table(),
    paymentTokens: table(),
    observations: table(),
    refunds: table(),
    events: table(),
    tickets: table(),
    ticketUnits: table(),
    scanCredentials: table(),
    invitations: table(),
    proofs: table(),
    orderGrants: table(),
    ticketGrants: table(),
    mail: table(),
    cooldowns: table(),
    repeats: table(),
    scans: table(),
    transact(work) {
      if (journal) throw new Error('Nested ticketing transaction');
      const undo: Array<() => void> = [];
      journal = undo;
      try {
        return work();
      } catch (error) {
        for (let index = undo.length - 1; index >= 0; index--) undo[index]?.();
        throw error;
      } finally {
        journal = undefined;
      }
    },
  };
}
