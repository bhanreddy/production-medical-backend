import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../lib/appError';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive } from '../lib/repo';

export type SupervisorActionType =
  | 'HIGH_DISCOUNT'
  | 'PRICE_OVERRIDE'
  | 'NEAR_EXPIRY_SALE'
  | 'RETURN_OVERRIDE'
  | 'SALE_CANCELLATION'
  | 'BATCH_OVERRIDE'
  | 'CREDIT_LIMIT_OVERRIDE'
  | 'CLINICAL_OVERRIDE';

export interface AuthorizeActionParams {
  organizationId: string;
  storeId: string;
  counterId?: string | null;
  terminalId?: string | null;
  actionType: SupervisorActionType;
  requestingUserId: string;
  supervisorPin?: string;
  supervisorUserId?: string;
  entityType?: string;
  entityId?: string;
  reason: string;
  oldValue?: string;
  newValue?: string;
}

export interface VerifyConsumeSupervisorAuthParams {
  authId: string;
  organizationId: string;
  storeId: string;
  allowedActionTypes?: SupervisorActionType[];
  consumedSaleId?: string;
}

const VALID_SUPERVISOR_PIN_RE = /^\d{4,12}$/;
const AUTHORIZATION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SUPERVISOR_ROLES = new Set(['OWNER', 'SUPER_ADMIN', 'ORG_ADMIN', 'REGIONAL_MANAGER', 'STORE_MANAGER']);

export function hashSupervisorPin(pin: string): string {
  if (!VALID_SUPERVISOR_PIN_RE.test(pin)) {
    throw new AppError(400, 'Supervisor PIN must be 4 to 12 digits', 'INVALID_SUPERVISOR_PIN_FORMAT');
  }
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(pin, salt, 32).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifySupervisorPin(pin: string, storedHash: string | null | undefined): boolean {
  if (!pin || !storedHash || !storedHash.startsWith('scrypt:')) {
    return false;
  }
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = scryptSync(pin, salt, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export class SupervisorAuthService {
  /**
   * Configure or update a manager/owner supervisor PIN (stored as a salted scrypt hash).
   */
  static async setSupervisorPin(params: {
    organizationId: string;
    targetUserId: string;
    actingUserId: string;
    actingUserRole: string;
    currentPin?: string;
    newPin: string;
  }) {
    const { organizationId, targetUserId, actingUserId, actingUserRole, currentPin, newPin } = params;

    if (!VALID_SUPERVISOR_PIN_RE.test(newPin)) {
      throw new AppError(400, 'Supervisor PIN must be 4 to 12 digits', 'INVALID_SUPERVISOR_PIN_FORMAT');
    }

    const isSelf = targetUserId === actingUserId;
    const isAdminActor = actingUserRole === 'OWNER' || actingUserRole === 'SUPER_ADMIN';
    if (!isSelf && !isAdminActor) {
      throw new AppError(403, 'Only OWNER or SUPER_ADMIN can set another manager PIN', 'FORBIDDEN');
    }

    const userIdJoin = isPostgresActive() ? 'u.id' : 'COALESCE(u.id, u._local_id)';
    const targetUser = await dbQueryOne<any>(
      `SELECT u.id, u._local_id, u.role, u.clinic_id, u.is_active, u.supervisor_pin_hash,
              uoa.role AS org_role, usa.role AS store_role
       FROM users u
       LEFT JOIN user_organization_access uoa
         ON uoa.user_id = ${userIdJoin} AND uoa.organization_id = ? AND uoa.is_active = 1 AND uoa._deleted = 0
       LEFT JOIN user_store_access usa
         ON usa.user_id = ${userIdJoin} AND usa.organization_id = ? AND usa.is_active = 1 AND usa._deleted = 0
       WHERE (u.id = ? OR u._local_id = ?) AND u._deleted = 0 AND u.is_active = 1
       LIMIT 1`,
      [organizationId, organizationId, targetUserId, targetUserId],
    );

    if (!targetUser) {
      throw new AppError(404, 'Target supervisor user not found or inactive', 'USER_NOT_FOUND');
    }

    const belongsToOrg =
      targetUser.role === 'SUPER_ADMIN' ||
      Boolean(targetUser.org_role || targetUser.store_role) ||
      Boolean(
        targetUser.clinic_id &&
          (await dbQueryOne(
            'SELECT id FROM stores WHERE clinic_id = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
            [targetUser.clinic_id, organizationId],
          )),
      );

    if (!belongsToOrg) {
      throw new AppError(403, 'Target user does not belong to your organization', 'FORBIDDEN');
    }

    const effectiveRoles = [targetUser.role, targetUser.org_role, targetUser.store_role].filter(Boolean);
    if (!effectiveRoles.some((r) => SUPERVISOR_ROLES.has(String(r)))) {
      throw new AppError(403, 'Only OWNER or STORE_MANAGER roles may hold a supervisor PIN', 'SUPERVISOR_ROLE_REQUIRED');
    }

    if (isSelf && !isAdminActor) {
      if (!targetUser.supervisor_pin_hash) {
        throw new AppError(403, 'Initial supervisor PIN must be assigned by an administrator', 'FORBIDDEN');
      }
      if (!currentPin || !verifySupervisorPin(currentPin, targetUser.supervisor_pin_hash)) {
        throw new AppError(403, 'Current supervisor PIN is incorrect', 'SUPERVISOR_AUTH_FAILED');
      }
    }

    const hash = hashSupervisorPin(newPin);
    await dbExecute(
      'UPDATE users SET supervisor_pin_hash = ? WHERE (id = ? OR _local_id = ?)',
      [hash, targetUserId, targetUserId],
    );

    return { updated: true, user_id: targetUser.id || targetUser._local_id || targetUserId };
  }

  /**
   * Validates supervisor PIN against scoped, active managers in the organization
   * and issues an expiring (5-minute), single-use authorization record.
   */
  static async authorize(params: AuthorizeActionParams) {
    const {
      organizationId,
      storeId,
      counterId = null,
      terminalId = null,
      actionType,
      requestingUserId,
      supervisorPin,
      supervisorUserId,
      entityType = 'SALE',
      entityId = '',
      reason,
      oldValue = '',
      newValue = '',
    } = params;

    if (!supervisorPin || typeof supervisorPin !== 'string' || !supervisorPin.trim()) {
      throw new AppError(403, 'Supervisor PIN is required for authorization', 'SUPERVISOR_PIN_REQUIRED');
    }
    if (!reason || typeof reason !== 'string' || !reason.trim()) {
      throw new AppError(400, 'Supervisor override reason is required', 'REASON_REQUIRED');
    }

    const userIdJoin = isPostgresActive() ? 'u.id' : 'COALESCE(u.id, u._local_id)';
    const candidates = await dbQuery<any>(
      `SELECT DISTINCT u.id, u._local_id, u.full_name, u.role, u.clinic_id, u.supervisor_pin_hash,
              uoa.role AS org_role, usa.role AS store_role
       FROM users u
       LEFT JOIN user_organization_access uoa
         ON uoa.user_id = ${userIdJoin}
        AND uoa.organization_id = ?
        AND uoa.is_active = 1
        AND uoa._deleted = 0
       LEFT JOIN user_store_access usa
         ON usa.user_id = ${userIdJoin}
        AND usa.organization_id = ?
        AND usa.store_id = ?
        AND usa.is_active = 1
        AND usa._deleted = 0
       LEFT JOIN stores s
         ON s.clinic_id = u.clinic_id
        AND s.organization_id = ?
        AND s._deleted = 0
       WHERE u.is_active = 1
         AND u._deleted = 0
         AND u.supervisor_pin_hash IS NOT NULL
         AND (
           uoa.user_id IS NOT NULL
           OR usa.user_id IS NOT NULL
           OR s.id IS NOT NULL
           ${supervisorUserId ? "OR u.role = 'SUPER_ADMIN'" : ''}
         )
         ${supervisorUserId ? 'AND (u.id = ? OR u._local_id = ?)' : ''}`,
      supervisorUserId
        ? [organizationId, organizationId, storeId, organizationId, supervisorUserId, supervisorUserId]
        : [organizationId, organizationId, storeId, organizationId],
    );

    const ORG_WIDE_SUPERVISOR_ROLES = new Set(['OWNER', 'ADMIN', 'ORG_ADMIN', 'REGIONAL_MANAGER', 'SUPER_ADMIN']);
    const eligible = candidates.filter((candidate) => {
      const roles = [candidate.role, candidate.org_role, candidate.store_role].filter(Boolean).map(String);
      if (!roles.some((r) => SUPERVISOR_ROLES.has(r))) return false;
      // Store-level managers must be assigned to the target store; only org-wide roles may override across stores
      if (roles.some((r) => ORG_WIDE_SUPERVISOR_ROLES.has(r))) return true;
      return Boolean(candidate.store_role);
    });

    const authorizingUser = eligible.find((candidate) =>
      verifySupervisorPin(supervisorPin.trim(), candidate.supervisor_pin_hash),
    );

    if (!authorizingUser) {
      throw new AppError(403, 'Invalid supervisor PIN or unauthorized manager credentials', 'SUPERVISOR_AUTH_FAILED');
    }

    const authId = uuidv4();
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + AUTHORIZATION_TTL_MS).toISOString();

    await dbMutate({
      table: 'supervisor_authorizations',
      operation: 'INSERT',
      data: {
        id: authId,
        _local_id: authId,
        organization_id: organizationId,
        store_id: storeId,
        counter_id: counterId,
        terminal_id: terminalId,
        action_type: actionType,
        requesting_user_id: requestingUserId,
        authorizing_user_id: authorizingUser.id || authorizingUser._local_id,
        entity_type: entityType,
        entity_id: entityId,
        reason: reason.trim(),
        old_value: String(oldValue),
        new_value: String(newValue),
        status: 'APPROVED',
        expires_at: expiresAt,
        consumed_at: null,
        consumed_sale_id: null,
        created_at: now,
      },
    });

    return {
      authorization_id: authId,
      authorizing_user_id: authorizingUser.id || authorizingUser._local_id,
      authorizing_user_name: authorizingUser.full_name || 'Supervisor',
      action_type: actionType,
      status: 'APPROVED',
      expires_at: expiresAt,
      created_at: now,
    };
  }

  /**
   * Atomically verify and consume a single-use, unexpired, store-scoped supervisor authorization.
   * Must be called inside the owning checkout or return DB transaction.
   */
  static async verifyAndConsume(params: VerifyConsumeSupervisorAuthParams) {
    const { authId, organizationId, storeId, allowedActionTypes, consumedSaleId } = params;

    if (!authId || typeof authId !== 'string') {
      throw new AppError(403, 'Supervisor authorization ID is required', 'SUPERVISOR_AUTH_REQUIRED');
    }

    const row = await dbQueryOne<any>(
      'SELECT * FROM supervisor_authorizations WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1 FOR UPDATE',
      [authId, authId],
    );

    if (!row || row.status !== 'APPROVED') {
      throw new AppError(403, 'Invalid supervisor authorization record', 'SUPERVISOR_AUTH_INVALID');
    }

    if (String(row.organization_id || '') !== String(organizationId) || String(row.store_id || '') !== String(storeId)) {
      throw new AppError(403, 'Supervisor authorization does not belong to this store', 'SUPERVISOR_AUTH_SCOPE_MISMATCH');
    }

    if (allowedActionTypes && allowedActionTypes.length > 0 && !allowedActionTypes.includes(row.action_type)) {
      throw new AppError(
        403,
        `Supervisor authorization action mismatch (${row.action_type})`,
        'SUPERVISOR_AUTH_ACTION_MISMATCH',
      );
    }

    if (row.consumed_at) {
      throw new AppError(403, 'Supervisor authorization has already been used', 'SUPERVISOR_AUTH_CONSUMED');
    }

    const expiresMs = row.expires_at ? new Date(row.expires_at).getTime() : NaN;
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      throw new AppError(403, 'Supervisor authorization has expired', 'SUPERVISOR_AUTH_EXPIRED');
    }

    const now = new Date().toISOString();
    const res = await dbExecute(
      `UPDATE supervisor_authorizations
       SET consumed_at = ?, consumed_sale_id = ?
       WHERE (id = ? OR _local_id = ?) AND consumed_at IS NULL`,
      [now, consumedSaleId || null, authId, authId],
    );

    if (res.changes !== 1) {
      throw new AppError(403, 'Supervisor authorization has already been consumed', 'SUPERVISOR_AUTH_CONSUMED');
    }

    return {
      authorization_id: row.id || row._local_id || authId,
      authorizing_user_id: row.authorizing_user_id,
      action_type: row.action_type,
      consumed_at: now,
    };
  }
}
