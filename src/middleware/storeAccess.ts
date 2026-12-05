import { Request, Response, NextFunction } from 'express';
import { AppError } from '../lib/appError';
import { dbQueryOne, joinIdOrLocal } from '../lib/repo';

export interface StoreContext {
  organizationId: string;
  storeId: string;
  counterId?: string | null;
  role: string;
  isOrgAdmin: boolean;
}

declare global {
  namespace Express {
    interface Request {
      storeContext?: StoreContext;
    }
  }
}

export interface RequireStoreAccessOptions {
  paramName?: string; // e.g., 'storeId' or 'id'
  allowOrgAdminBypass?: boolean;
}

function isTruthyFlag(val: unknown): boolean {
  return val === 1 || val === true || val === '1' || val === 'true';
}

export function requireStoreAccess(options: RequireStoreAccessOptions = {}) {
  const { paramName = 'store_id', allowOrgAdminBypass = true } = options;

  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        return next(new AppError(401, 'Unauthorized', 'UNAUTHORIZED'));
      }

      const userId = req.user.id;
      const clinicId = req.user.clinic_id;
      const isSuperAdmin = req.user.role === 'SUPER_ADMIN';

      const requestedStoreIdRaw =
        req.body?.[paramName] ||
        req.params?.[paramName] ||
        (req.query?.[paramName] as string) ||
        null;
      const requestedStoreId =
        typeof requestedStoreIdRaw === 'string' && requestedStoreIdRaw.trim()
          ? requestedStoreIdRaw.trim()
          : null;

      // 1. Resolve Organization ID cleanly without any shared 'default-org' fallback
      let organizationId: string | null = req.user.organization_id || req.user.organizationId || null;

      if (!organizationId && clinicId) {
        const clinicRow = await dbQueryOne<{ organization_id?: string | null }>(
          'SELECT organization_id FROM clinics WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
          [clinicId, clinicId],
        );
        organizationId = clinicRow?.organization_id || null;
      }

      if (!organizationId && !isSuperAdmin) {
        const accessOrg = await dbQueryOne<{ organization_id?: string | null }>(
          'SELECT organization_id FROM user_organization_access WHERE user_id = ? AND is_active = 1 LIMIT 1',
          [userId],
        );
        organizationId = accessOrg?.organization_id || null;
      }

      // 2. If a specific store was requested, verify it exists and belongs to the caller's organization
      let verifiedStore: { id: string; organization_id?: string | null; clinic_id?: string | null } | undefined;
      if (requestedStoreId) {
        verifiedStore = await dbQueryOne<{ id: string; organization_id?: string | null; clinic_id?: string | null }>(
          'SELECT id, organization_id, clinic_id FROM stores WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
          [requestedStoreId, requestedStoreId],
        );
        if (!verifiedStore) {
          return next(new AppError(404, `Store not found: ${requestedStoreId}`, 'STORE_NOT_FOUND'));
        }
        if (!organizationId && isSuperAdmin && verifiedStore.organization_id) {
          organizationId = String(verifiedStore.organization_id);
        }
        if (
          !isSuperAdmin &&
          organizationId &&
          String(verifiedStore.organization_id || '') !== String(organizationId)
        ) {
          return next(
            new AppError(
              403,
              `Access denied to store outside your organization: ${requestedStoreId}`,
              'FORBIDDEN_STORE_ACCESS',
            ),
          );
        }
      }

      if (!organizationId) {
        return next(new AppError(403, 'Organization context could not be resolved', 'ORG_REQUIRED'));
      }

      // 3. Check User Organization Access within verified organization
      const uoaRow = await dbQueryOne<{ role?: string; is_active?: any }>(
        'SELECT role, is_active FROM user_organization_access WHERE user_id = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
        [userId, organizationId],
      );

      const hasActiveOrgAccess = uoaRow ? isTruthyFlag(uoaRow.is_active) : false;
      const isOrgOwner =
        req.user.role === 'OWNER' ||
        (hasActiveOrgAccess && (uoaRow?.role === 'OWNER' || uoaRow?.role === 'REGIONAL_MANAGER'));

      // 4. Resolve default store when none explicitly requested
      let targetStoreId = verifiedStore ? String(verifiedStore.id) : requestedStoreId;
      let counterId: string | null = null;
      let userStoreRole: string = req.user.role;

      if (!targetStoreId) {
        const defaultAccess = await dbQueryOne<{ store_id: string; counter_id?: string | null; role?: string }>(
          `SELECT usa.store_id, usa.counter_id, usa.role
           FROM user_store_access usa
           JOIN stores s ON ${joinIdOrLocal('usa.store_id', 's.id', 's._local_id')}
           WHERE usa.user_id = ? AND usa.is_active = 1 AND usa._deleted = 0
             AND s.organization_id = ? AND s._deleted = 0
           ORDER BY usa.is_default DESC LIMIT 1`,
          [userId, organizationId],
        );

        if (defaultAccess) {
          targetStoreId = defaultAccess.store_id;
          counterId = defaultAccess.counter_id ?? null;
          userStoreRole = defaultAccess.role || userStoreRole;
        } else if (clinicId) {
          const storeRow = await dbQueryOne<{ id: string }>(
            'SELECT id FROM stores WHERE clinic_id = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
            [clinicId, organizationId],
          );
          if (storeRow) {
            targetStoreId = storeRow.id;
          } else if (isSuperAdmin || isOrgOwner) {
            const orgStoreRow = await dbQueryOne<{ id: string }>(
              'SELECT id FROM stores WHERE organization_id = ? AND _deleted = 0 LIMIT 1',
              [organizationId],
            );
            if (orgStoreRow) targetStoreId = orgStoreRow.id;
          }
        }
      }

      if (!targetStoreId) {
        return next(new AppError(400, 'Store context could not be resolved', 'STORE_REQUIRED'));
      }

      // 5. Verify user access to the specific store
      if (isSuperAdmin || (isOrgOwner && allowOrgAdminBypass)) {
        req.storeContext = {
          organizationId,
          storeId: targetStoreId,
          counterId,
          role: userStoreRole,
          isOrgAdmin: true,
        };
        return next();
      }

      const storeAccessRow = await dbQueryOne<{ role?: string; counter_id?: string | null; is_active?: any }>(
        `SELECT role, counter_id, is_active
         FROM user_store_access
         WHERE user_id = ? AND store_id = ? AND organization_id = ? AND _deleted = 0
         LIMIT 1`,
        [userId, targetStoreId, organizationId],
      );

      if (!storeAccessRow || !isTruthyFlag(storeAccessRow.is_active)) {
        return next(
          new AppError(403, `Access denied to store: ${targetStoreId}`, 'FORBIDDEN_STORE_ACCESS'),
        );
      }

      req.storeContext = {
        organizationId,
        storeId: targetStoreId,
        counterId: storeAccessRow.counter_id || counterId,
        role: storeAccessRow.role || userStoreRole,
        isOrgAdmin: false,
      };

      next();
    } catch (err) {
      next(err);
    }
  };
}
