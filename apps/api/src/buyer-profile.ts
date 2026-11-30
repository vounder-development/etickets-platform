import type { BuyerProfile } from '@eps/core/accounts/domain/customer';
import { normalizedName, normalizedPhone } from '@eps/core/commerce/domain/ticketing';

export function buyerProfile(input: { firstName: string | null; lastName: string | null; phone: string | null }): BuyerProfile {
  return {
    ...(input.firstName ? { firstName: normalizedName(input.firstName) } : {}),
    ...(input.lastName ? { lastName: normalizedName(input.lastName) } : {}),
    ...(input.phone ? { phone: normalizedPhone(input.phone) } : {}),
  };
}

export function cognitoBuyerProfile(claims: Record<string, unknown>): BuyerProfile | undefined {
  function read(claim: unknown, normalize: (value: string) => string) {
    if (typeof claim !== 'string') return undefined;
    try { return normalize(claim); } catch { return undefined; }
  }
  const firstName = read(claims.given_name, normalizedName);
  const lastName = read(claims.family_name, normalizedName);
  const phone = read(claims.phone_number, normalizedPhone);
  return firstName || lastName || phone ? {
    ...(firstName ? { firstName } : {}), ...(lastName ? { lastName } : {}), ...(phone ? { phone } : {}),
  } : undefined;
}
