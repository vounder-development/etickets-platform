export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  email: string;
}

export interface CustomerProfile {
  customerId: string;
  verifiedEmail: string;
}

export interface CustomerRepository {
  findByIdentity(issuer: string, subject: string): CustomerProfile | undefined;
  save(identity: VerifiedIdentity, customerId: string): CustomerProfile;
}

export function resolveCustomer(repository: CustomerRepository, identity: VerifiedIdentity, nextId: () => string): CustomerProfile {
  return repository.findByIdentity(identity.issuer, identity.subject) ?? repository.save(identity, nextId());
}
export type BuyerProfile = Readonly<{ firstName?: string; lastName?: string; phone?: string }>;
