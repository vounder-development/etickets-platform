export type AdmissionHealth = Readonly<{
  observedAt: number;
  checkoutErrorRate: number;
  checkoutP95Ms: number;
  unclearOrders: number;
  oldestUnclearMs: number;
}>;

export type AdmissionProgress = Readonly<{
  ratePerSecond: number;
  healthyWindows: number;
  paused: boolean;
}>;

export type AdmissionLimits = Readonly<{
  operatorRatePerSecond: number;
  merchantRatePerSecond: number;
  intervalMs?: number;
  health?: AdmissionHealth;
}>;

type BudgetInput = AdmissionLimits & Readonly<{
  now: number;
  availableUnits: number;
  outstandingPermits: number;
  previous?: AdmissionProgress;
}>;

const MAX_SIGNAL_AGE_MS = 20_000;
const RECOVERY_WINDOWS = 3;

function signalSeverity(health: AdmissionHealth | undefined, now: number) {
  if (!health || Object.values(health).some(value => !Number.isFinite(value) || value < 0)
    || health.observedAt > now || now - health.observedAt > MAX_SIGNAL_AGE_MS) return 'CRITICAL';
  if (health.checkoutErrorRate >= 0.15 || health.checkoutP95Ms >= 1500
    || health.unclearOrders >= 50 || health.oldestUnclearMs >= 120_000) return 'CRITICAL';
  if (health.checkoutErrorRate >= 0.05 || health.checkoutP95Ms >= 750
    || health.unclearOrders >= 20 || health.oldestUnclearMs >= 45_000) return 'DEGRADED';
  return 'HEALTHY';
}

export function admissionBudget(input: BudgetInput): AdmissionProgress & { permits: number } {
  const { previous } = input;
  const intervalMs = input.intervalMs ?? 5000;
  const capacityForNewPermits = Math.max(0, input.availableUnits - input.outstandingPermits);
  const ceiling = Math.min(input.operatorRatePerSecond, input.merchantRatePerSecond);
  const severity = signalSeverity(input.health, input.now);
  if (!Number.isFinite(ceiling) || ceiling <= 0 || !Number.isFinite(intervalMs)
    || intervalMs <= 0 || severity === 'CRITICAL') {
    return { ratePerSecond: 0, healthyWindows: 0, paused: true, permits: 0 };
  }
  if (previous?.paused && (severity === 'DEGRADED' || previous.healthyWindows < RECOVERY_WINDOWS - 1)) {
    return {
      ratePerSecond: 0,
      healthyWindows: severity === 'HEALTHY' ? previous.healthyWindows + 1 : 0,
      paused: true,
      permits: 0,
    };
  }
  const healthyWindows = severity === 'HEALTHY' ? (previous?.healthyWindows ?? 0) + 1 : 0;
  let rate = previous?.ratePerSecond ?? Math.min(15, ceiling);
  if (severity === 'DEGRADED') {
    rate *= 0.5;
  } else if (previous?.paused) {
    rate = 1;
  } else if (healthyWindows >= RECOVERY_WINDOWS) {
    rate += Math.max(1, rate * 0.25);
  }
  const ratePerSecond = Math.min(rate, ceiling);
  return {
    ratePerSecond,
    healthyWindows: healthyWindows >= RECOVERY_WINDOWS ? 0 : healthyWindows,
    paused: false,
    permits: Math.min(Math.floor(ratePerSecond * intervalMs / 1000), capacityForNewPermits),
  };
}
