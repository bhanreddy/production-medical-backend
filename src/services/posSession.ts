import { AppError } from '../lib/appError';
import { dbQueryOne, isPostgresActive, joinIdOrLocal } from '../lib/repo';

export interface POSSessionContext {
  userId: string;
  userName: string;
  userRole: string;
  organizationId: string;
  organizationName: string;
  organizationGstin: string | null;
  organizationCurrency: string;
  storeId: string;
  storeCode: string;
  storeName: string;
  storeGstin: string | null;
  counterId: string | null;
  counterCode: string | null;
  counterName: string | null;
  terminalId: string | null;
  terminalCode: string | null;
  terminalName: string | null;
  deviceUuid: string | null;
  permissions: {
    canDiscountOverride: boolean;
    canPriceOverride: boolean;
    canBatchOverride: boolean;
    canReturn: boolean;
    canCancel: boolean;
    canPark: boolean;
    canCrossCounterRecall: boolean;
    canSupervisorApprove: boolean;
  };
  connectionStatus: 'ONLINE' | 'OFFLINE';
  syncStatus: 'SYNCED' | 'PENDING' | 'CONFLICT';
}

export class POSSessionService {
  /**
   * Authoritatively resolve POS session context from authenticated user and optional terminal headers.
   * Ensures frontend cannot spoof store or organization ownership.
   */
  static async resolveSession(params: {
    userId: string;
    clinicId?: string | null;
    requestedStoreId?: string | null;
    requestedCounterId?: string | null;
    requestedTerminalId?: string | null;
    deviceUuid?: string | null;
  }): Promise<POSSessionContext> {
    const {
      userId,
      clinicId = null,
      requestedStoreId = null,
      requestedCounterId = null,
      requestedTerminalId = null,
      deviceUuid = null,
    } = params;

    const userRow = await dbQueryOne<any>(
      'SELECT * FROM users WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [userId, userId],
    );

    if (!userRow) {
      throw new AppError(401, 'Authenticated user not found in POS directory', 'USER_NOT_FOUND');
    }
    if (userRow.is_active === false || userRow.is_active === 0) {
      throw new AppError(403, 'User account is inactive', 'USER_INACTIVE');
    }

    const clinicOrganization = clinicId
      ? await dbQueryOne<{ organization_id?: string | null }>(
          'SELECT organization_id FROM clinics WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
          [clinicId, clinicId],
        )
      : undefined;

    const orgAccess = clinicOrganization?.organization_id
      ? await dbQueryOne<any>(
          'SELECT * FROM user_organization_access WHERE user_id = ? AND organization_id = ? AND is_active = 1 AND _deleted = 0 LIMIT 1',
          [userId, clinicOrganization.organization_id],
        )
      : await dbQueryOne<any>(
          'SELECT * FROM user_organization_access WHERE user_id = ? AND is_active = 1 AND _deleted = 0 LIMIT 1',
          [userId],
        );

    let organizationId: string;
    let effectiveRole: string = userRow.role || 'CASHIER';

    if (clinicOrganization?.organization_id && userRow.role === 'SUPER_ADMIN') {
      organizationId = String(clinicOrganization.organization_id);
    } else if (orgAccess) {
      organizationId = orgAccess.organization_id;
      effectiveRole = orgAccess.role || effectiveRole;
    } else {
      const resolvedClinicId = clinicId || userRow.clinic_id;
      const clinicRow = resolvedClinicId
        ? await dbQueryOne<{ organization_id?: string | null }>(
            'SELECT organization_id FROM clinics WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
            [resolvedClinicId, resolvedClinicId],
          )
        : null;

      if (clinicRow?.organization_id) {
        organizationId = clinicRow.organization_id;
      } else {
        throw new AppError(403, 'No organization assigned to this account', 'ORGANIZATION_NOT_ASSIGNED');
      }
    }

    const orgRow = await dbQueryOne<any>(
      'SELECT * FROM organizations WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [organizationId, organizationId],
    );

    // 3. Resolve Store Access cleanly within organizationId
    let storeId: string;
    const isOrgAdmin = ['OWNER', 'SUPER_ADMIN', 'ORG_ADMIN', 'REGIONAL_MANAGER'].includes(effectiveRole);

    if (requestedStoreId) {
      const candidateStore = await dbQueryOne<any>(
        'SELECT * FROM stores WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
        [requestedStoreId, requestedStoreId],
      );
      if (!candidateStore) {
        throw new AppError(404, 'Resolved store not found', 'STORE_NOT_FOUND');
      }
      if (String(candidateStore.organization_id || '') !== String(organizationId)) {
        throw new AppError(403, 'Cross-organization store access denied', 'CROSS_STORE_ACCESS_DENIED');
      }

      if (!isOrgAdmin) {
        const storeAccess = await dbQueryOne<any>(
          'SELECT * FROM user_store_access WHERE user_id = ? AND store_id = ? AND organization_id = ? AND is_active = 1 AND _deleted = 0 LIMIT 1',
          [userId, candidateStore.id || candidateStore._local_id, organizationId],
        );

        if (!storeAccess) {
          throw new AppError(
            403,
            'Cross-store access denied: User not assigned to requested store',
            'CROSS_STORE_ACCESS_DENIED',
          );
        }
        storeId = storeAccess.store_id;
        effectiveRole = storeAccess.role || effectiveRole;
      } else {
        storeId = candidateStore.id || candidateStore._local_id;
      }
    } else {
      const userDefaultStore = await dbQueryOne<any>(
        `SELECT usa.store_id, usa.role
         FROM user_store_access usa
         JOIN stores s ON ${joinIdOrLocal('usa.store_id', 's.id', 's._local_id')}
         WHERE usa.user_id = ? AND usa.organization_id = ? AND usa.is_active = 1 AND usa._deleted = 0
           AND s.organization_id = ? AND s._deleted = 0
         ORDER BY usa.is_default DESC LIMIT 1`,
        [userId, organizationId, organizationId],
      );

      if (userDefaultStore) {
        storeId = userDefaultStore.store_id;
        effectiveRole = userDefaultStore.role || effectiveRole;
      } else {
        const defaultStore = await dbQueryOne<any>(
          'SELECT id FROM stores WHERE organization_id = ? AND _deleted = 0 ORDER BY created_at ASC LIMIT 1',
          [organizationId],
        );
        if (!defaultStore) {
          throw new AppError(404, 'No active store found for organization', 'STORE_NOT_FOUND');
        }
        storeId = defaultStore.id;
      }
    }

    const storeRow = await dbQueryOne<any>(
      'SELECT * FROM stores WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [storeId, storeId],
    );

    if (!storeRow) {
      throw new AppError(404, 'Resolved store not found', 'STORE_NOT_FOUND');
    }

    if (String(storeRow.organization_id || '') !== String(organizationId)) {
      throw new AppError(403, 'Cross-organization store access denied', 'CROSS_STORE_ACCESS_DENIED');
    }

    const resolvedStorePk = storeRow.id || storeRow._local_id;

    // 4. Resolve Counter Context
    let counterId: string | null = null;
    let counterCode: string | null = null;
    let counterName: string | null = null;

    if (requestedCounterId) {
      const counterRow = await dbQueryOne<any>(
        'SELECT * FROM counters WHERE (id = ? OR _local_id = ? OR counter_code = ?) AND store_id = ? AND _deleted = 0 LIMIT 1',
        [requestedCounterId, requestedCounterId, requestedCounterId, resolvedStorePk],
      );
      if (counterRow) {
        counterId = counterRow.id || counterRow._local_id;
        counterCode = counterRow.counter_code;
        counterName = counterRow.name;
      }
    }
    if (!counterId) {
      const defaultCounter = await dbQueryOne<any>(
        'SELECT * FROM counters WHERE store_id = ? AND _deleted = 0 ORDER BY created_at ASC LIMIT 1',
        [resolvedStorePk],
      );
      if (defaultCounter) {
        counterId = defaultCounter.id || defaultCounter._local_id;
        counterCode = defaultCounter.counter_code;
        counterName = defaultCounter.name;
      }
    }

    // 5. Resolve Terminal Context
    let terminalId: string | null = null;
    let terminalCode: string | null = null;
    let terminalName: string | null = null;
    let resolvedDeviceUuid: string | null = deviceUuid;

    if (deviceUuid) {
      const terminalRow = await dbQueryOne<any>(
        'SELECT * FROM terminals WHERE device_uuid = ? AND store_id = ? AND _deleted = 0 LIMIT 1',
        [deviceUuid, resolvedStorePk],
      );
      if (terminalRow) {
        terminalId = terminalRow.id || terminalRow._local_id;
        terminalCode = terminalRow.terminal_code;
        terminalName = terminalRow.terminal_name;
      }
    }
    if (!terminalId && requestedTerminalId) {
      const terminalRow = await dbQueryOne<any>(
        'SELECT * FROM terminals WHERE (id = ? OR _local_id = ? OR terminal_code = ?) AND store_id = ? AND _deleted = 0 LIMIT 1',
        [requestedTerminalId, requestedTerminalId, requestedTerminalId, resolvedStorePk],
      );
      if (terminalRow) {
        terminalId = terminalRow.id || terminalRow._local_id;
        terminalCode = terminalRow.terminal_code;
        terminalName = terminalRow.terminal_name;
        resolvedDeviceUuid = terminalRow.device_uuid;
      }
    }
    if (!terminalId) {
      const defaultTerminal = await dbQueryOne<any>(
        'SELECT * FROM terminals WHERE store_id = ? AND _deleted = 0 ORDER BY created_at ASC LIMIT 1',
        [resolvedStorePk],
      );
      if (defaultTerminal) {
        terminalId = defaultTerminal.id || defaultTerminal._local_id;
        terminalCode = defaultTerminal.terminal_code;
        terminalName = defaultTerminal.terminal_name;
        resolvedDeviceUuid = defaultTerminal.device_uuid;
      }
    }

    // 6. Permissions Calculation
    const canSupervisor = ['OWNER', 'SUPER_ADMIN', 'ORG_ADMIN', 'STORE_MANAGER'].includes(effectiveRole);
    const canPharmacist = canSupervisor || effectiveRole === 'PHARMACIST';

    const permissions = {
      canDiscountOverride: canSupervisor,
      canPriceOverride: canSupervisor,
      canBatchOverride: canPharmacist,
      canReturn: canPharmacist,
      canCancel: canSupervisor,
      canPark: true,
      canCrossCounterRecall: canPharmacist,
      canSupervisorApprove: canSupervisor,
    };

    // 7. Sync & Connection Status (SQLite sync_queue exists only in offline mode)
    let hasPendingSync = false;
    if (!isPostgresActive()) {
      try {
        const unsyncedCountRow = await dbQueryOne<{ count?: number }>('SELECT COUNT(*) as count FROM sync_queue');
        hasPendingSync = Number(unsyncedCountRow?.count || 0) > 0;
      } catch {
        hasPendingSync = false;
      }
    }

    return {
      userId: userRow.id || userRow._local_id,
      userName: userRow.full_name || 'Cashier',
      userRole: effectiveRole,
      organizationId: orgRow?.id || organizationId,
      organizationName: orgRow?.legal_name || 'Pharmacy Organization',
      organizationGstin: orgRow?.gstin || null,
      organizationCurrency: orgRow?.currency || 'INR',
      storeId: resolvedStorePk,
      storeCode: storeRow.store_code || 'MAIN',
      storeName: storeRow.name || 'Main Pharmacy Store',
      storeGstin: storeRow.gstin_override || orgRow?.gstin || null,
      counterId,
      counterCode,
      counterName,
      terminalId,
      terminalCode,
      terminalName,
      deviceUuid: resolvedDeviceUuid,
      permissions,
      connectionStatus: 'ONLINE',
      syncStatus: hasPendingSync ? 'PENDING' : 'SYNCED',
    };
  }
}
