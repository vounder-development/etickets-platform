export interface StaffMembership {
  customerId: string;
  tenantId: string;
  roles: ('SALES' | 'GATE' | 'FINANCE' | 'SUPPORT')[];
}

export function mayOperate(membership: StaffMembership | undefined, role: StaffMembership['roles'][number], tenantId?: string) {
  return !!membership && (!tenantId || membership.tenantId === tenantId) && membership.roles.includes(role);
}
