import { randomUUID } from 'node:crypto';
import { localDb } from '../local-db';
import { AppError } from '../lib/appError';
import { dbExecute, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';
import type { AuthUser } from '../types';

async function loadClinicFromCloud(clinicId: string): Promise<Record<string, any> | undefined> {
  if (isPostgresActive()) {
    try {
      return await dbQueryOne('SELECT * FROM clinics WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1', [
        clinicId,
        clinicId,
      ]);
    } catch {
      throw new AppError(503, 'Store directory is temporarily unavailable. Please retry.');
    }
  }
  const { supabaseAdmin } = await import('../config/supabase');
  const { data, error } = await supabaseAdmin.from('clinics').select('*').eq('id', clinicId).maybeSingle();
  if (error) throw new AppError(503, 'Store directory is temporarily unavailable. Please retry.');
  if (!data || data.deleted_at) return undefined;
  return data;
}

const recent = new Map<string, { organizationId: string | null; at: number }>();
const loading = new Map<string, Promise<string | null>>();

/**
 * Resolve organization/store directory for an authenticated identity.
 * In PostgreSQL mode, queries and provisions missing org/store directory rows natively in PostgreSQL
 * (never writes SQLite, and never alters user or access rows while impersonating).
 */
export async function ensureCloudPosDirectory(
  user: AuthUser,
  fullName?: string,
): Promise<string | null> {
  if (!user.clinic_id) {
    return null;
  }

  const key = `${user.id}:${user.clinic_id}:${user.role}:${user.isImpersonating ? '1' : '0'}`;
  const cached = user.isImpersonating ? undefined : recent.get(key);
  if (cached && Date.now() - cached.at < 30_000) return cached.organizationId;

  const existingLoad = loading.get(key);
  if (existingLoad) return existingLoad;

  const attempt = (async () => {
    if (isPostgresActive()) {
      const clinic = await loadClinicFromCloud(user.clinic_id!);
      if (!clinic) {
        throw new AppError(403, 'Your assigned clinic is unavailable.');
      }

      const organizationId = String(clinic.organization_id || clinic.id);
      const clinicId = String(clinic.id);

      await withDbTransaction(async () => {
        await dbExecute(
          `INSERT INTO organizations (id, _local_id, legal_name, display_name, code, timezone, currency)
           VALUES (?, ?, ?, ?, ?, ?, 'INR')
           ON CONFLICT (id) DO NOTHING`,
          [
            organizationId,
            organizationId,
            clinic.name || 'Medical Store',
            clinic.name || 'Medical Store',
            String(clinic.slug || organizationId),
            clinic.timezone || 'Asia/Kolkata',
          ],
        );

        if (!clinic.organization_id) {
          await dbExecute('UPDATE clinics SET organization_id = ? WHERE id = ? AND organization_id IS NULL', [
            organizationId,
            clinicId,
          ]);
        }

        let store = await dbQueryOne<{ id: string }>(
          'SELECT id FROM stores WHERE organization_id = ? AND clinic_id = ? AND deleted_at IS NULL LIMIT 1',
          [organizationId, clinicId],
        );
        if (!store) {
          await dbExecute(
            `INSERT INTO stores (id, _local_id, organization_id, clinic_id, store_code, name, timezone)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO NOTHING`,
            [
              clinicId,
              clinicId,
              organizationId,
              clinicId,
              String(clinic.slug || clinicId),
              clinic.name || 'Medical Store',
              clinic.timezone || 'Asia/Kolkata',
            ],
          );
          store = { id: clinicId };
        }

        // Security guard: never mutate user role or grant permanent store/org access during SUPER_ADMIN impersonation
        if (!user.isImpersonating) {
          await dbExecute(
            `INSERT INTO user_organization_access (id, _local_id, user_id, organization_id, role, is_active)
             VALUES (?, ?, ?, ?, ?, true)
             ON CONFLICT (user_id, organization_id) DO NOTHING`,
            [randomUUID(), `${user.id}:${organizationId}`, user.id, organizationId, user.role],
          );

          await dbExecute(
            `INSERT INTO user_store_access (id, _local_id, user_id, organization_id, store_id, role, is_default, is_active)
             VALUES (?, ?, ?, ?, ?, ?, true, true)
             ON CONFLICT (user_id, store_id) DO NOTHING`,
            [
              randomUUID(),
              `${user.id}:${store.id}`,
              user.id,
              organizationId,
              store.id,
              user.role,
            ],
          );
        }
      });

      return organizationId;
    }

    // Offline / SQLite mode
    let clinic = localDb
      .prepare('SELECT * FROM clinics WHERE (id = ? OR _local_id = ?) AND (_deleted = 0 OR _deleted IS NULL) LIMIT 1')
      .get(user.clinic_id, user.clinic_id) as Record<string, any> | undefined;
    if (!clinic) {
      clinic = await loadClinicFromCloud(user.clinic_id!);
      if (!clinic) {
        throw new AppError(403, 'Your assigned clinic is unavailable.');
      }
    }

    const organizationId = String(clinic.organization_id || user.clinic_id);
    const now = new Date().toISOString();

    localDb.transaction(() => {
      // Never overwrite user's home clinic or grant permanent roles while SUPER_ADMIN is impersonating
      if (!user.isImpersonating) {
        localDb
          .prepare(
            `INSERT INTO users (id, _local_id, clinic_id, full_name, email, role, _synced, _updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(_local_id) DO UPDATE SET
             clinic_id=excluded.clinic_id, role=excluded.role, full_name=excluded.full_name, email=excluded.email, _synced=1, _updated_at=excluded._updated_at`,
          )
          .run(
            user.id,
            user.id,
            user.clinic_id,
            fullName || user.email.split('@')[0] || 'Operator',
            user.email,
            user.role,
            now,
          );
      }

      localDb
        .prepare(
          `INSERT OR IGNORE INTO organizations (id, _local_id, legal_name, display_name, code, timezone, currency, _synced, _updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'INR', 1, ?)`,
        )
        .run(
          organizationId,
          organizationId,
          clinic.name || 'Medical Store',
          clinic.name || 'Medical Store',
          String(clinic.slug || organizationId),
          clinic.timezone || 'Asia/Kolkata',
          now,
        );

      localDb
        .prepare(
          `INSERT INTO clinics (id, _local_id, name, organization_id, plan, is_active, _synced, _updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(_local_id) DO UPDATE SET organization_id=excluded.organization_id, name=excluded.name, _synced=1`,
        )
        .run(
          user.clinic_id,
          user.clinic_id,
          clinic.name || 'Medical Store',
          organizationId,
          clinic.plan || 'trial',
          clinic.is_active === false ? 0 : 1,
          now,
        );

      let store = localDb
        .prepare('SELECT id FROM stores WHERE organization_id = ? AND clinic_id = ? AND _deleted = 0 LIMIT 1')
        .get(organizationId, user.clinic_id) as { id: string } | undefined;

      if (!store) {
        const id = user.clinic_id!;
        localDb
          .prepare(
            `INSERT OR IGNORE INTO stores (id, _local_id, organization_id, clinic_id, store_code, name, timezone, _synced, _updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          )
          .run(
            id,
            id,
            organizationId,
            user.clinic_id,
            String(clinic.slug || user.clinic_id),
            clinic.name || 'Medical Store',
            clinic.timezone || 'Asia/Kolkata',
            now,
          );
        store = { id };
      }

      if (!user.isImpersonating) {
        const organizationAccess = localDb
          .prepare('SELECT id FROM user_organization_access WHERE user_id = ? AND organization_id = ?')
          .get(user.id, organizationId);
        if (!organizationAccess) {
          const id = `${user.id}:${organizationId}`;
          localDb
            .prepare(
              `INSERT OR IGNORE INTO user_organization_access (id, _local_id, user_id, organization_id, role, is_active, _synced, _updated_at)
               VALUES (?, ?, ?, ?, ?, 1, 1, ?)`,
            )
            .run(id, id, user.id, organizationId, user.role, now);
        } else {
          localDb
            .prepare('UPDATE user_organization_access SET role = ? WHERE user_id = ? AND organization_id = ?')
            .run(user.role, user.id, organizationId);
        }

        const storeAccess = localDb
          .prepare('SELECT id FROM user_store_access WHERE user_id = ? AND store_id = ?')
          .get(user.id, store.id);
        if (!storeAccess) {
          const id = `${user.id}:${store.id}`;
          localDb
            .prepare(
              `INSERT OR IGNORE INTO user_store_access (id, _local_id, user_id, organization_id, store_id, role, is_default, is_active, _synced, _updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, ?)`,
            )
            .run(id, id, user.id, organizationId, store.id, user.role, now);
        } else {
          localDb
            .prepare('UPDATE user_store_access SET role = ? WHERE user_id = ? AND store_id = ?')
            .run(user.role, user.id, store.id);
        }
      }
    })();

    return organizationId;
  })();

  loading.set(key, attempt);
  try {
    const organizationId = await attempt;
    if (!user.isImpersonating) {
      recent.set(key, { organizationId, at: Date.now() });
      if (recent.size > 2000) {
        for (const [k, v] of recent) {
          if (Date.now() - v.at >= 30_000) recent.delete(k);
        }
      }
    }
    return organizationId;
  } finally {
    if (loading.get(key) === attempt) loading.delete(key);
  }
}

export function invalidateCloudPosDirectoryCache(): void {
  recent.clear();
}
