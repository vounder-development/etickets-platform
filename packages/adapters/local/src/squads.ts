import type { GateWait, Squad, SquadStore } from '../../../core/src/squads/application/squad.ts';

export function createLocalSquadStore(): SquadStore & { reportGate(eventId: string, wait: GateWait): void } {
  const squads = new Map<string, Squad>();
  const memberships = new Map<string, Set<string>>();
  const waits = new Map<string, Map<string, GateWait>>();
  return {
    async read(id) { return squads.get(id); },
    async listIds(customerId) { return [...(memberships.get(customerId) ?? [])]; },
    async save(next, previousRevision, newMemberId) {
      if (squads.get(next.id)?.revision !== previousRevision) return false;
      squads.set(next.id, next);
      if (newMemberId) {
        const ids = memberships.get(newMemberId) ?? new Set<string>();
        ids.add(next.id);
        memberships.set(newMemberId, ids);
      }
      return true;
    },
    async gateWaits(eventId) { return [...(waits.get(eventId)?.values() ?? [])]; },
    reportGate(eventId, wait) {
      const current = waits.get(eventId) ?? new Map<string, GateWait>();
      current.set(wait.gate.normalize('NFC').toLocaleLowerCase('ro-RO'), wait);
      waits.set(eventId, current);
    },
  };
}
