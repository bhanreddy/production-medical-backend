// locationService.ts — Normalized Location Resolution & Organization Access
import { dbQuery, dbQueryOne } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { LocationType } from '../../domain/units';
import { LocationRef } from '../../domain/transferTypes';

export class LocationService {
  /**
   * Resolve normalized location reference by type and id
   */
  static async resolveLocation(
    locationType: LocationType,
    locationId: string,
    organizationId: string
  ): Promise<LocationRef> {
    if (locationType === 'STORE') {
      const store = await dbQueryOne<any>(
        `SELECT id, _local_id, organization_id, store_code as code, name, display_name, address, city, state
         FROM stores
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
        [locationId, locationId, organizationId]
      );

      if (!store) {
        throw new AppError(404, `Store not found: ${locationId} in organization: ${organizationId}`);
      }

      return {
        type: 'STORE',
        id: store.id,
        organizationId: store.organization_id,
        code: store.code || store.store_code,
        name: store.display_name || store.name,
        address: store.address || null,
        coldStorageSupported: true,
      };
    }

    const wh = await dbQueryOne<any>(
      `SELECT id, _local_id, organization_id, warehouse_code as code, name, address, cold_storage_supported
       FROM warehouses
       WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [locationId, locationId, organizationId]
    );

    if (!wh) {
      throw new AppError(404, `Warehouse not found: ${locationId} in organization: ${organizationId}`);
    }

    return {
      type: 'WAREHOUSE',
      id: wh.id,
      organizationId: wh.organization_id,
      code: wh.code || wh.warehouse_code,
      name: wh.name,
      address: wh.address || null,
      coldStorageSupported: Boolean(wh.cold_storage_supported),
    };
  }

  /**
   * List all valid locations within an organization
   */
  static async listLocations(organizationId: string): Promise<LocationRef[]> {
    const stores = await dbQuery<any>(
      `SELECT id, _local_id, organization_id, store_code as code, name, display_name, address
       FROM stores
       WHERE organization_id = ? AND status = 'active' AND _deleted = 0`,
      [organizationId]
    );

    const warehouses = await dbQuery<any>(
      `SELECT id, _local_id, organization_id, warehouse_code as code, name, address, cold_storage_supported
       FROM warehouses
       WHERE organization_id = ? AND status = 'active' AND _deleted = 0`,
      [organizationId]
    );

    const result: LocationRef[] = [];

    for (const s of stores) {
      result.push({
        type: 'STORE',
        id: s.id,
        organizationId: s.organization_id,
        code: s.code || s.store_code,
        name: s.display_name || s.name,
        address: s.address || null,
        coldStorageSupported: true,
      });
    }

    for (const w of warehouses) {
      result.push({
        type: 'WAREHOUSE',
        id: w.id,
        organizationId: w.organization_id,
        code: w.code || w.warehouse_code,
        name: w.name,
        address: w.address || null,
        coldStorageSupported: Boolean(w.cold_storage_supported),
      });
    }

    return result;
  }

  /**
   * Validate if a user is permitted to perform operations at a location
   */
  static async validateUserAccess(
    userId: string,
    locationType: LocationType,
    locationId: string,
    organizationId: string
  ): Promise<boolean> {
    if (!userId) return false;
    if (userId === 'SYSTEM' || userId === 'SYSTEM_AUTO') return true;

    const uoa = await dbQueryOne<any>(
      `SELECT * FROM user_organization_access
       WHERE user_id = ? AND organization_id = ? AND is_active = 1 AND _deleted = 0`,
      [userId, organizationId]
    );

    if (locationType === 'STORE') {
      const store = await dbQueryOne<any>(
        `SELECT id FROM stores WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
        [locationId, locationId, organizationId]
      );
      if (!store) return false;

      if (
        uoa &&
        ['OWNER', 'ADMIN', 'ORG_ADMIN', 'HQ_PROCUREMENT', 'REGIONAL_MANAGER', 'SUPER_ADMIN'].includes(
          String(uoa.role || '').toUpperCase()
        )
      ) {
        return true;
      }

      const usa = await dbQueryOne<any>(
        `SELECT * FROM user_store_access
         WHERE user_id = ? AND (store_id = ? OR store_id = ?) AND is_active = 1 AND _deleted = 0`,
        [userId, store.id, locationId]
      );
      return Boolean(usa);
    }

    const wh = await dbQueryOne<any>(
      `SELECT * FROM warehouses
       WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [locationId, locationId, organizationId]
    );
    if (!wh) return false;

    if (
      uoa &&
      ['OWNER', 'ADMIN', 'ORG_ADMIN', 'HQ_PROCUREMENT', 'REGIONAL_MANAGER', 'SUPER_ADMIN'].includes(
        String(uoa.role || '').toUpperCase()
      )
    ) {
      return true;
    }

    return Boolean(wh.manager_user_id === userId);
  }
}
