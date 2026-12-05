import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbMutate, dbQuery, dbQueryOne } from '../../lib/repo';
import {
  CustomerGroup,
  CustomerGroupMember,
  CustomerMembership,
} from '../../domain/commercialTypes';

export class CustomerGroupService {
  static async listGroups(organizationId: string): Promise<CustomerGroup[]> {
    return (await dbQuery<CustomerGroup>(
      `SELECT cg.*,
        (SELECT COUNT(*) FROM customer_group_members cgm
         WHERE (cgm.customer_group_id = cg.id OR cgm.customer_group_id = cg._local_id) AND cgm._deleted = 0) AS member_count
       FROM customer_groups cg
       WHERE cg.organization_id = ? AND cg._deleted = 0
       ORDER BY cg.priority DESC, cg.name ASC`,
      [organizationId],
    )) as CustomerGroup[];
  }

  static async createGroup(data: Partial<CustomerGroup>): Promise<CustomerGroup> {
    if (!data.organization_id) {
      throw new AppError(400, 'organization_id is required', 'ORG_REQUIRED');
    }
    const id = data.id || uuidv4();
    const group = await dbMutate({
      table: 'customer_groups',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: data.organization_id,
        code: data.code || `GRP_${Date.now()}`,
        name: data.name,
        description: data.description || '',
        priority: data.priority ?? 10,
        default_price_book_id: data.default_price_book_id || null,
        discount_pct: data.discount_pct ?? 0,
        is_active: data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1,
      },
    });
    return group as CustomerGroup;
  }

  /**
   * Assigns a customer to a group after verifying both belong to organizationId.
   */
  static async assignCustomer(params: {
    organizationId: string;
    customerGroupId: string;
    customerId: string;
    startAt?: string;
    endAt?: string;
    assignedBy?: string;
  }): Promise<CustomerGroupMember> {
    const groupRow = await dbQueryOne(
      'SELECT id FROM customer_groups WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
      [params.customerGroupId, params.customerGroupId, params.organizationId],
    );
    if (!groupRow) {
      throw new AppError(404, 'Customer group not found in organization', 'CUSTOMER_GROUP_NOT_FOUND');
    }

    const custRow = await dbQueryOne(
      `SELECT id FROM customers
       WHERE (id = ? OR _local_id = ?) AND _deleted = 0
         AND (organization_id = ? OR clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
       LIMIT 1`,
      [params.customerId, params.customerId, params.organizationId, params.organizationId],
    );
    if (!custRow) {
      throw new AppError(404, 'Customer not found in organization', 'CUSTOMER_NOT_FOUND');
    }

    const id = uuidv4();
    const member = await dbMutate({
      table: 'customer_group_members',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: params.organizationId,
        customer_group_id: params.customerGroupId,
        customer_id: params.customerId,
        start_at: params.startAt || new Date().toISOString(),
        end_at: params.endAt || null,
        status: 'ACTIVE',
        assigned_by: params.assignedBy || null,
      },
    });
    return member as CustomerGroupMember;
  }

  static async resolveCustomerGroup(customerId: string, organizationId: string): Promise<CustomerGroup | null> {
    const nowIso = new Date().toISOString();
    const group = await dbQueryOne<CustomerGroup>(
      `SELECT cg.*
       FROM customer_groups cg
       JOIN customer_group_members cgm
         ON (cgm.customer_group_id = cg.id OR cgm.customer_group_id = cg._local_id)
       WHERE cgm.customer_id = ?
         AND cg.organization_id = ?
         AND cgm.organization_id = ?
         AND cg.is_active = 1 AND cg._deleted = 0
         AND cgm.status = 'ACTIVE' AND cgm._deleted = 0
         AND (cgm.start_at IS NULL OR cgm.start_at <= ?)
         AND (cgm.end_at IS NULL OR cgm.end_at >= ?)
       ORDER BY cg.priority DESC
       LIMIT 1`,
      [customerId, organizationId, organizationId, nowIso, nowIso],
    );

    return group || null;
  }

  /**
   * Creates or updates a customer membership tier strictly within organizationId.
   */
  static async setMembership(params: {
    organizationId: string;
    customerId: string;
    membershipType?: string;
    tier?: string;
    loyaltyMultiplier?: number;
    membershipNumber?: string;
    startAt?: string;
    endAt?: string;
  }): Promise<CustomerMembership> {
    const custRow = await dbQueryOne(
      `SELECT id FROM customers
       WHERE (id = ? OR _local_id = ?) AND _deleted = 0
         AND (organization_id = ? OR clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
       LIMIT 1`,
      [params.customerId, params.customerId, params.organizationId, params.organizationId],
    );
    if (!custRow) {
      throw new AppError(404, 'Customer not found in organization', 'CUSTOMER_NOT_FOUND');
    }

    const existing = await dbQueryOne<any>(
      'SELECT * FROM customer_memberships WHERE customer_id = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
      [params.customerId, params.organizationId],
    );

    if (existing) {
      const updated = await dbMutate({
        table: 'customer_memberships',
        operation: 'UPDATE',
        whereScope: { organization_id: params.organizationId },
        data: {
          _local_id: existing._local_id || existing.id,
          id: existing.id,
          membership_type: params.membershipType || existing.membership_type,
          tier: params.tier || existing.tier,
          loyalty_multiplier: params.loyaltyMultiplier ?? existing.loyalty_multiplier,
          membership_number: params.membershipNumber || existing.membership_number,
          start_at: params.startAt || existing.start_at,
          end_at: params.endAt || existing.end_at,
          status: 'ACTIVE',
        },
      });
      return updated as CustomerMembership;
    }

    const id = uuidv4();
    const created = await dbMutate({
      table: 'customer_memberships',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: params.organizationId,
        customer_id: params.customerId,
        membership_number: params.membershipNumber || `MEM-${Date.now().toString().slice(-6)}`,
        membership_type: params.membershipType || 'STANDARD',
        tier: params.tier || 'SILVER',
        loyalty_multiplier: params.loyaltyMultiplier ?? 1.0,
        start_at: params.startAt || new Date().toISOString(),
        end_at: params.endAt || null,
        status: 'ACTIVE',
      },
    });
    return created as CustomerMembership;
  }

  static async getActiveMembership(customerId: string, organizationId: string): Promise<CustomerMembership | null> {
    const nowIso = new Date().toISOString();
    const mem = await dbQueryOne<CustomerMembership>(
      `SELECT * FROM customer_memberships
       WHERE customer_id = ?
         AND organization_id = ?
         AND status = 'ACTIVE' AND _deleted = 0
         AND (start_at IS NULL OR start_at <= ?)
         AND (end_at IS NULL OR end_at >= ?)
       LIMIT 1`,
      [customerId, organizationId, nowIso, nowIso],
    );

    return mem || null;
  }
}
