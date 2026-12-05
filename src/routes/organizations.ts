import { Router, type Request } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { AppError } from '../lib/appError';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { invalidateUserProfile } from '../lib/supabaseIdentity';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';
import { InventoryReconciliationService } from '../services/inventoryReconciliation';
import { OrganizationMigrationService } from '../services/organizationMigration';

export const organizationsRouter = Router();
organizationsRouter.use(requireAuth);

async function currentOrganization(req: Request): Promise<string | null> {
  if (req.user?.organization_id) return String(req.user.organization_id);
  if (req.user?.organizationId) return String(req.user.organizationId);
  if (req.user?.clinic_id) {
    const clinic = await dbQueryOne<{ organization_id?: string | null }>(
      'SELECT organization_id FROM clinics WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [req.user.clinic_id, req.user.clinic_id],
    );
    if (clinic?.organization_id) return String(clinic.organization_id);
  }
  return null;
}

async function hasOrganizationAccess(req: Request, orgId: string): Promise<boolean> {
  if (req.user!.role === 'SUPER_ADMIN' && !req.user!.isImpersonating) return true;
  if ((await currentOrganization(req)) === orgId) return true;
  const uoa = await dbQueryOne(
    'SELECT id FROM user_organization_access WHERE user_id = ? AND organization_id = ? AND is_active = 1 AND _deleted = 0 LIMIT 1',
    [req.user!.id, orgId],
  );
  return Boolean(uoa);
}

organizationsRouter.param('id', async (req, _res, next, id) => {
  try {
    const storePath = req.path.startsWith('/stores/');
    const resource = await dbQueryOne<{ id: string; organization_id: string }>(
      storePath
        ? 'SELECT id, organization_id FROM stores WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1'
        : 'SELECT id, id AS organization_id FROM organizations WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [id, id],
    );
    if (!resource || !(await hasOrganizationAccess(req, resource.organization_id))) {
      throw new AppError(404, storePath ? 'Store not found' : 'Organization not found');
    }
    req.params.id = resource.id;

    for (const [field, table] of [
      ['region_id', 'regions'],
      ['parent_region_id', 'regions'],
      ['counter_id', 'counters'],
    ] as const) {
      if (req.body?.[field]) {
        const refRow = await dbQueryOne(
          `SELECT id FROM ${table} WHERE id = ? AND organization_id = ? AND _deleted = 0 LIMIT 1`,
          [req.body[field], resource.organization_id],
        );
        if (!refRow) {
          throw new AppError(400, `${field} does not belong to this organization`);
        }
      }
    }
    next();
  } catch (error) {
    next(error);
  }
});

// GET /api/organizations
organizationsRouter.get('/', requireAuth, async (req, res, next) => {
  try {
    const curOrg = await currentOrganization(req);
    const orgs =
      req.user!.role === 'SUPER_ADMIN' && !req.user!.isImpersonating
        ? await dbQuery('SELECT * FROM organizations WHERE _deleted = 0')
        : await dbQuery(
            `SELECT o.* FROM organizations o
             WHERE o._deleted = 0 AND (
               o.id = ? OR EXISTS (
                 SELECT 1 FROM user_organization_access a
                 WHERE a.organization_id = o.id AND a.user_id = ? AND a.is_active = 1 AND a._deleted = 0
               )
             )`,
            [curOrg, req.user!.id],
          );
    res.json({ data: orgs });
  } catch (err) {
    next(err);
  }
});

// POST /api/organizations
organizationsRouter.post('/', requireAuth, requireRole('SUPER_ADMIN', 'OWNER'), async (req, res, next) => {
  try {
    const {
      legal_name,
      display_name,
      code,
      gstin,
      pan,
      registered_address,
      billing_address,
      phone,
      email,
      timezone = 'Asia/Kolkata',
      currency = 'INR',
      financial_year_start = '04-01',
      default_state_code = '36',
    } = req.body;

    if (!legal_name || !code) {
      return res.status(400).json({ error: 'legal_name and code are required' });
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    await withDbTransaction(async () => {
      await dbMutate({
        table: 'organizations',
        operation: 'INSERT',
        data: {
          id,
          _local_id: id,
          legal_name,
          display_name: display_name || legal_name,
          code,
          gstin: gstin || null,
          pan: pan || null,
          registered_address: registered_address || null,
          billing_address: billing_address || null,
          phone: phone || null,
          email: email || null,
          status: 'active',
          timezone,
          currency,
          financial_year_start,
          default_state_code,
          created_at: now,
          updated_at: now,
        },
      });

      await dbExecute(
        isPostgresActive()
          ? `INSERT INTO user_organization_access (id, _local_id, user_id, organization_id, role, is_active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, true, ?, ?) ON CONFLICT (user_id, organization_id) DO NOTHING`
          : `INSERT OR IGNORE INTO user_organization_access (id, _local_id, user_id, organization_id, role, is_active, created_at, updated_at, _updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        isPostgresActive()
          ? [uuidv4(), uuidv4(), req.user!.id, id, req.user!.role, now, now]
          : [uuidv4(), uuidv4(), req.user!.id, id, req.user!.role, now, now, now],
      );
    });

    const created = await dbQueryOne('SELECT * FROM organizations WHERE id = ? LIMIT 1', [id]);
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

// GET /api/organizations/:id/stores
organizationsRouter.get('/:id/stores', requireAuth, async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const stores = await dbQuery(
      'SELECT * FROM stores WHERE organization_id = ? AND _deleted = 0',
      [orgId],
    );
    res.json({ data: stores });
  } catch (err) {
    next(err);
  }
});

// POST /api/organizations/:id/stores
organizationsRouter.post('/:id/stores', requireAuth, requireRole('SUPER_ADMIN', 'OWNER'), async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const {
      store_code,
      name,
      display_name,
      region_id,
      address,
      locality,
      city,
      district,
      state,
      state_code,
      pincode,
      gstin_override,
      drug_licence_number,
      phone,
      email,
      opening_time = '09:00',
      closing_time = '22:00',
    } = req.body;

    if (!store_code || !name) {
      return res.status(400).json({ error: 'store_code and name are required' });
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'stores',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: orgId,
        region_id: region_id || null,
        store_code,
        name,
        display_name: display_name || name,
        address: address || null,
        locality: locality || null,
        city: city || null,
        district: district || null,
        state: state || null,
        state_code: state_code || null,
        pincode: pincode || null,
        gstin_override: gstin_override || null,
        drug_licence_number: drug_licence_number || null,
        phone: phone || null,
        email: email || null,
        opening_time,
        closing_time,
        status: 'active',
        fulfilment_enabled: 1,
        created_at: now,
        updated_at: now,
      },
    });

    const created = await dbQueryOne('SELECT * FROM stores WHERE id = ? LIMIT 1', [id]);
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

// GET /api/organizations/:id/regions
organizationsRouter.get('/:id/regions', requireAuth, async (req, res, next) => {
  try {
    const regions = await dbQuery('SELECT * FROM regions WHERE organization_id = ? AND _deleted = 0', [req.params.id]);
    res.json({ data: regions });
  } catch (err) {
    next(err);
  }
});

// POST /api/organizations/:id/regions
organizationsRouter.post('/:id/regions', requireAuth, requireRole('SUPER_ADMIN', 'OWNER'), async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const { code, name, parent_region_id, manager_user_id } = req.body;
    if (!code || !name) {
      return res.status(400).json({ error: 'code and name are required' });
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'regions',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: orgId,
        code,
        name,
        parent_region_id: parent_region_id || null,
        manager_user_id: manager_user_id || null,
        status: 'active',
        created_at: now,
        updated_at: now,
      },
    });

    const created = await dbQueryOne('SELECT * FROM regions WHERE id = ? LIMIT 1', [id]);
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

// GET /api/organizations/:id/warehouses
organizationsRouter.get('/:id/warehouses', requireAuth, async (req, res, next) => {
  try {
    const warehouses = await dbQuery(
      'SELECT * FROM warehouses WHERE organization_id = ? AND _deleted = 0',
      [req.params.id],
    );
    res.json({ data: warehouses });
  } catch (err) {
    next(err);
  }
});

// POST /api/organizations/:id/warehouses
organizationsRouter.post('/:id/warehouses', requireAuth, requireRole('SUPER_ADMIN', 'OWNER'), async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const { warehouse_code, name, address, gstin, state_code, cold_storage_supported = false } = req.body;
    if (!warehouse_code || !name) {
      return res.status(400).json({ error: 'warehouse_code and name are required' });
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'warehouses',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: orgId,
        warehouse_code,
        name,
        address: address || null,
        gstin: gstin || null,
        state_code: state_code || null,
        status: 'active',
        cold_storage_supported: cold_storage_supported ? 1 : 0,
        created_at: now,
        updated_at: now,
      },
    });

    const created = await dbQueryOne('SELECT * FROM warehouses WHERE id = ? LIMIT 1', [id]);
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

// GET /api/organizations/stores/:id/counters
organizationsRouter.get('/stores/:id/counters', requireAuth, async (req, res, next) => {
  try {
    const counters = await dbQuery('SELECT * FROM counters WHERE store_id = ? AND _deleted = 0', [req.params.id]);
    res.json({ data: counters });
  } catch (err) {
    next(err);
  }
});

// POST /api/organizations/stores/:id/counters
organizationsRouter.post('/stores/:id/counters', requireAuth, requireRole('SUPER_ADMIN', 'OWNER'), async (req, res, next) => {
  try {
    const storeId = req.params.id;
    const { counter_code, name } = req.body;
    if (!counter_code || !name) {
      return res.status(400).json({ error: 'counter_code and name are required' });
    }

    const store = await dbQueryOne<{ organization_id?: string }>(
      'SELECT organization_id FROM stores WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [storeId, storeId],
    );
    if (!store?.organization_id) throw new AppError(404, 'Store not found');

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'counters',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: store.organization_id,
        store_id: storeId,
        counter_code,
        name,
        status: 'active',
        created_at: now,
        updated_at: now,
      },
    });

    const created = await dbQueryOne('SELECT * FROM counters WHERE id = ? LIMIT 1', [id]);
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

// GET /api/organizations/stores/:id/terminals
organizationsRouter.get('/stores/:id/terminals', requireAuth, async (req, res, next) => {
  try {
    const terminals = await dbQuery('SELECT * FROM terminals WHERE store_id = ? AND _deleted = 0', [req.params.id]);
    res.json({ data: terminals });
  } catch (err) {
    next(err);
  }
});

const createTerminalSchema = z.object({
  device_uuid: z.string().trim().min(1).max(128),
  terminal_code: z.string().trim().min(1).max(64),
  terminal_name: z.string().trim().min(1).max(200),
  platform: z.enum(['WEB', 'DESKTOP', 'ANDROID', 'IOS', 'ELECTRON', 'POS']).optional().default('WEB'),
  counter_id: z.string().min(1).optional().nullable(),
  app_version: z.string().max(64).optional(),
});

const assignStoreUserSchema = z.object({
  user_id: z.string().min(1),
  role: z.enum([
    'OWNER', 'ADMIN', 'ORG_ADMIN', 'REGIONAL_MANAGER', 'STORE_MANAGER',
    'HQ_PROCUREMENT', 'PHARMACIST', 'CASHIER', 'STAFF',
  ]).optional().default('CASHIER'),
  counter_id: z.string().min(1).optional().nullable(),
  is_default: z.boolean().optional().default(false),
});

const migrateTenantSchema = z.object({
  clinic_id: z.string().min(1).optional(),
});

// POST /api/organizations/stores/:id/terminals
organizationsRouter.post('/stores/:id/terminals', requireAuth, requireRole('SUPER_ADMIN', 'OWNER', 'ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
  try {
    const storeId = req.params.id;
    const { device_uuid, terminal_code, terminal_name, platform, counter_id, app_version } = createTerminalSchema.parse(req.body);

    const store = await dbQueryOne<{ organization_id?: string }>(
      'SELECT organization_id FROM stores WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [storeId, storeId],
    );
    if (!store?.organization_id) throw new AppError(404, 'Store not found');

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'terminals',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: store.organization_id,
        store_id: storeId,
        counter_id: counter_id || null,
        device_uuid,
        terminal_code,
        terminal_name,
        platform,
        app_version: app_version || '1.0.0',
        last_seen_at: now,
        status: 'active',
        created_at: now,
        updated_at: now,
      },
    });

    const created = await dbQueryOne('SELECT * FROM terminals WHERE id = ? LIMIT 1', [id]);
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

// POST /api/organizations/stores/:id/users
organizationsRouter.post('/stores/:id/users', requireAuth, requireRole('SUPER_ADMIN', 'OWNER', 'ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
  try {
    const storeId = req.params.id;
    const { user_id, role, counter_id = null, is_default } = assignStoreUserSchema.parse(req.body);

    const store = await dbQueryOne<{ organization_id?: string }>(
      'SELECT organization_id FROM stores WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [storeId, storeId],
    );
    if (!store?.organization_id) throw new AppError(404, 'Store not found');
    const orgId = store.organization_id;

    if (!['OWNER', 'ADMIN', 'REGIONAL_MANAGER', 'HQ_PROCUREMENT', 'STORE_MANAGER', 'PHARMACIST', 'CASHIER', 'DOCTOR', 'STAFF', 'VIEWER'].includes(role)) {
      throw new AppError(400, 'Invalid store role');
    }

    const member = await dbQueryOne<{ id: string }>(
      `SELECT u.id FROM users u
       LEFT JOIN clinics c ON c.id = u.clinic_id
       WHERE u.id = ? AND u._deleted = 0
         AND (c.organization_id = ? OR EXISTS (
           SELECT 1 FROM user_organization_access a
           WHERE a.user_id = u.id AND a.organization_id = ? AND a.is_active = 1 AND a._deleted = 0
         ))
       LIMIT 1`,
      [user_id, orgId, orgId],
    );
    if (!member) throw new AppError(404, 'Organization member not found');

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbExecute(
      isPostgresActive()
        ? `INSERT INTO user_store_access (
             id, _local_id, user_id, organization_id, store_id, counter_id, role,
             is_default, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, true, ?, ?)
           ON CONFLICT (user_id, store_id) DO UPDATE SET
             counter_id = EXCLUDED.counter_id,
             role = EXCLUDED.role,
             is_default = EXCLUDED.is_default,
             is_active = true,
             updated_at = EXCLUDED.updated_at`
        : `INSERT OR REPLACE INTO user_store_access (
             id, _local_id, user_id, organization_id, store_id, counter_id, role,
             is_default, is_active, created_at, updated_at, _updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      isPostgresActive()
        ? [id, id, user_id, orgId, storeId, counter_id, role, Boolean(is_default), now, now]
        : [id, id, user_id, orgId, storeId, counter_id, role, is_default ? 1 : 0, now, now, now],
    );

    invalidateUserProfile(user_id);

    const created = await dbQueryOne(
      'SELECT * FROM user_store_access WHERE user_id = ? AND store_id = ? LIMIT 1',
      [user_id, storeId],
    );
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

// GET /api/organizations/inventory/reconciliation
organizationsRouter.get('/inventory/reconciliation', requireAuth, async (req, res, next) => {
  try {
    const batchId = req.query.batch_id as string;
    const storeId = req.query.store_id as string;
    if (!batchId) {
      return res.status(400).json({ error: 'batch_id query parameter is required' });
    }

    const batch = await dbQueryOne<{ organization_id: string; clinic_id: string }>(
      'SELECT organization_id, clinic_id FROM medicine_batches WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [batchId, batchId],
    );
    if (!batch || !(batch.clinic_id === req.user!.clinic_id || (await hasOrganizationAccess(req, batch.organization_id)))) {
      throw new AppError(404, 'Batch not found');
    }
    if (storeId) {
      const store = await dbQueryOne<{ organization_id: string }>(
        'SELECT organization_id FROM stores WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
        [storeId, storeId],
      );
      if (!store || !(await hasOrganizationAccess(req, store.organization_id))) {
        throw new AppError(404, 'Store not found');
      }
    }

    const report = await InventoryReconciliationService.reconcileBatch({
      batchId,
      storeId,
      organizationId: batch.organization_id || (await currentOrganization(req)) || undefined,
    });
    res.json({ data: report });
  } catch (err) {
    next(err);
  }
});

// POST /api/organizations/migrate-tenant
organizationsRouter.post('/migrate-tenant', requireAuth, requireRole('SUPER_ADMIN', 'OWNER'), async (req, res, next) => {
  try {
    const parsed = migrateTenantSchema.parse(req.body || {});
    const clinicId =
      req.user!.role === 'SUPER_ADMIN' && !req.user!.isImpersonating
        ? parsed.clinic_id || req.user!.clinic_id
        : req.user!.clinic_id;
    if (!clinicId) {
      return res.status(400).json({ error: 'clinic_id is required' });
    }
    const result = await OrganizationMigrationService.migrateClinic(clinicId);
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
});

export default organizationsRouter;
