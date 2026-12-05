import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../lib/appError';
import { dbExecute, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';
import { InventoryPositionService } from './inventoryPosition';

export interface ClinicMigrationResult {
  clinicId: string;
  organizationId: string;
  storeId: string;
  counterId: string;
  terminalId: string;
  financialYearId: string;
  batchesMigrated: number;
  transactionsUpdated: number;
}

export class OrganizationMigrationService {
  /**
   * Migrate a single legacy clinic tenant into the enterprise organization hierarchy atomically.
   */
  static async migrateClinic(clinicId: string): Promise<ClinicMigrationResult> {
    const now = new Date().toISOString();

    const clinic = await dbQueryOne<any>(
      'SELECT * FROM clinics WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [clinicId, clinicId],
    );

    if (!clinic) {
      throw new AppError(404, `Clinic not found: ${clinicId}`, 'CLINIC_NOT_FOUND');
    }

    const pg = isPostgresActive();

    return await withDbTransaction(async () => {
      // 1. Resolve or Create Organization
      const orgCode = `ORG-${(clinic.slug || clinic.name || clinicId)
        .replace(/[^a-zA-Z0-9]/g, '')
        .slice(0, 10)
        .toUpperCase()}-${clinicId.slice(0, 4).toUpperCase()}`;

      let org: any = null;
      if (clinic.organization_id) {
        org = await dbQueryOne<any>(
          'SELECT * FROM organizations WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
          [clinic.organization_id, clinic.organization_id],
        );
      }
      if (!org) {
        org = await dbQueryOne<any>('SELECT * FROM organizations WHERE code = ? AND _deleted = 0 LIMIT 1', [
          orgCode,
        ]);
      }

      let organizationId: string;
      if (!org) {
        organizationId = uuidv4();
        await dbExecute(
          pg
            ? `INSERT INTO organizations (
                 id, _local_id, legal_name, display_name, code, gstin, phone, email,
                 status, timezone, currency, financial_year_start, default_state_code,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'Asia/Kolkata', 'INR', '04-01', '36', ?, ?)
               ON CONFLICT DO NOTHING`
            : `INSERT OR IGNORE INTO organizations (
                 id, _local_id, legal_name, display_name, code, gstin, phone, email,
                 status, timezone, currency, financial_year_start, default_state_code,
                 created_at, updated_at, _updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'Asia/Kolkata', 'INR', '04-01', '36', ?, ?, ?)`,
          pg
            ? [
                organizationId,
                organizationId,
                clinic.name || 'Main Pharmacy Org',
                clinic.name || 'Main Pharmacy Org',
                orgCode,
                clinic.gstin || null,
                clinic.phone || null,
                clinic.email || null,
                now,
                now,
              ]
            : [
                organizationId,
                organizationId,
                clinic.name || 'Main Pharmacy Org',
                clinic.name || 'Main Pharmacy Org',
                orgCode,
                clinic.gstin || null,
                clinic.phone || null,
                clinic.email || null,
                now,
                now,
                now,
              ],
        );
      } else {
        organizationId = org.id || org._local_id;
      }

      await dbExecute(
        pg
          ? 'UPDATE clinics SET organization_id = ?, updated_at = ? WHERE id = ?'
          : 'UPDATE clinics SET organization_id = ?, _updated_at = ? WHERE id = ? OR _local_id = ?',
        pg ? [organizationId, now, clinic.id] : [organizationId, now, clinic.id, clinic._local_id],
      );

      // 2. Resolve or Create Default Store
      let store = await dbQueryOne<any>(
        `SELECT * FROM stores
         WHERE (clinic_id = ? OR (organization_id = ? AND store_code = 'MAIN')) AND _deleted = 0
         LIMIT 1`,
        [clinic.id, organizationId],
      );

      let storeId: string;
      if (!store) {
        storeId = uuidv4();
        await dbExecute(
          pg
            ? `INSERT INTO stores (
                 id, _local_id, organization_id, clinic_id, store_code, name, display_name,
                 address, gstin_override, drug_licence_number, phone, email, status,
                 fulfilment_enabled, created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'MAIN', ?, ?, ?, ?, ?, ?, ?, 'active', true, ?, ?)
               ON CONFLICT DO NOTHING`
            : `INSERT OR IGNORE INTO stores (
                 id, _local_id, organization_id, clinic_id, store_code, name, display_name,
                 address, gstin_override, drug_licence_number, phone, email, status,
                 fulfilment_enabled, created_at, updated_at, _updated_at
               ) VALUES (?, ?, ?, ?, 'MAIN', ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
          pg
            ? [
                storeId,
                storeId,
                organizationId,
                clinic.id,
                `${clinic.name} — Main Store`,
                `${clinic.name} — Main Store`,
                clinic.address || null,
                clinic.gstin || null,
                clinic.drug_licence_number || null,
                clinic.phone || null,
                clinic.email || null,
                now,
                now,
              ]
            : [
                storeId,
                storeId,
                organizationId,
                clinic.id,
                `${clinic.name} — Main Store`,
                `${clinic.name} — Main Store`,
                clinic.address || null,
                clinic.gstin || null,
                clinic.drug_licence_number || null,
                clinic.phone || null,
                clinic.email || null,
                now,
                now,
                now,
              ],
        );
      } else {
        storeId = store.id || store._local_id;
      }

      // 3. Resolve or Create Default Billing Counter
      let counter = await dbQueryOne<any>(
        "SELECT * FROM counters WHERE store_id = ? AND counter_code = 'C1' AND _deleted = 0 LIMIT 1",
        [storeId],
      );
      let counterId: string;
      if (!counter) {
        counterId = uuidv4();
        await dbExecute(
          pg
            ? `INSERT INTO counters (
                 id, _local_id, organization_id, store_id, counter_code, name, status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'C1', 'Main Billing Counter', 'active', ?, ?) ON CONFLICT DO NOTHING`
            : `INSERT OR IGNORE INTO counters (
                 id, _local_id, organization_id, store_id, counter_code, name, status, created_at, updated_at, _updated_at
               ) VALUES (?, ?, ?, ?, 'C1', 'Main Billing Counter', 'active', ?, ?, ?)`,
          pg
            ? [counterId, counterId, organizationId, storeId, now, now]
            : [counterId, counterId, organizationId, storeId, now, now, now],
        );
      } else {
        counterId = counter.id || counter._local_id;
      }

      // 4. Resolve or Create Default Terminal
      let terminal = await dbQueryOne<any>(
        "SELECT * FROM terminals WHERE store_id = ? AND terminal_code = 'T1' AND _deleted = 0 LIMIT 1",
        [storeId],
      );
      let terminalId: string;
      if (!terminal) {
        terminalId = uuidv4();
        const deviceUuid = uuidv4();
        await dbExecute(
          pg
            ? `INSERT INTO terminals (
                 id, _local_id, organization_id, store_id, counter_id, device_uuid,
                 terminal_code, terminal_name, platform, status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, 'T1', 'Primary Billing Terminal', 'WEB', 'active', ?, ?)
               ON CONFLICT DO NOTHING`
            : `INSERT OR IGNORE INTO terminals (
                 id, _local_id, organization_id, store_id, counter_id, device_uuid,
                 terminal_code, terminal_name, platform, status, created_at, updated_at, _updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, 'T1', 'Primary Billing Terminal', 'WEB', 'active', ?, ?, ?)`,
          pg
            ? [terminalId, terminalId, organizationId, storeId, counterId, deviceUuid, now, now]
            : [terminalId, terminalId, organizationId, storeId, counterId, deviceUuid, now, now, now],
        );
      } else {
        terminalId = terminal.id || terminal._local_id;
      }

      // 5. Create Default Financial Year
      let fy = await dbQueryOne<any>(
        "SELECT * FROM financial_years WHERE organization_id = ? AND name = '2026-27' AND _deleted = 0 LIMIT 1",
        [organizationId],
      );
      let financialYearId: string;
      if (!fy) {
        financialYearId = uuidv4();
        await dbExecute(
          pg
            ? `INSERT INTO financial_years (
                 id, _local_id, organization_id, name, start_date, end_date, status, created_at, updated_at
               ) VALUES (?, ?, ?, '2026-27', '2026-04-01', '2027-03-31', 'OPEN', ?, ?)
               ON CONFLICT DO NOTHING`
            : `INSERT OR IGNORE INTO financial_years (
                 id, _local_id, organization_id, name, start_date, end_date, status, created_at, updated_at, _updated_at
               ) VALUES (?, ?, ?, '2026-27', '2026-04-01', '2027-03-31', 'OPEN', ?, ?, ?)`,
          pg
            ? [financialYearId, financialYearId, organizationId, now, now]
            : [financialYearId, financialYearId, organizationId, now, now, now],
        );
      } else {
        financialYearId = fy.id || fy._local_id;
      }

      // 6. Backfill location context on existing data
      await dbExecute('UPDATE medicines SET organization_id = ? WHERE clinic_id = ? AND organization_id IS NULL', [
        organizationId,
        clinic.id,
      ]);
      for (const table of [
        'medicine_batches',
        'customers',
        'suppliers',
        'sales',
        'sale_items',
        'purchases',
        'purchase_items',
        'expenses',
        'stock_ledger',
      ]) {
        await dbExecute(
          `UPDATE ${table} SET organization_id = COALESCE(organization_id, ?), store_id = COALESCE(store_id, ?) WHERE clinic_id = ? AND (organization_id IS NULL OR store_id IS NULL)`,
          [organizationId, storeId, clinic.id],
        );
      }

      // 7. Seed initial Inventory Positions from existing Batches
      const batches = await dbQuery<any>(
        'SELECT * FROM medicine_batches WHERE clinic_id = ? AND _deleted = 0',
        [clinic.id],
      );

      let batchesMigrated = 0;
      for (const b of batches) {
        const batchId = b.id || b._local_id;
        const medId = b.medicine_id;
        const qty = Number(b.quantity_remaining || 0);

        await InventoryPositionService.getOrCreatePosition({
          organizationId,
          medicineId: medId,
          batchId,
          locationType: 'STORE',
          storeId,
          initialStock: qty,
        });
        batchesMigrated++;
      }

      // 8. Assign existing clinic users to organization and store
      const clinicUsers = await dbQuery<any>(
        'SELECT * FROM users WHERE clinic_id = ? AND _deleted = 0',
        [clinic.id],
      );

      for (const u of clinicUsers) {
        const userId = u.id || u._local_id;
        const uoaId = uuidv4();
        const usaId = uuidv4();

        await dbExecute(
          pg
            ? `INSERT INTO user_organization_access (
                 id, _local_id, user_id, organization_id, role, is_active, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, true, ?, ?) ON CONFLICT (user_id, organization_id) DO NOTHING`
            : `INSERT OR IGNORE INTO user_organization_access (
                 id, _local_id, user_id, organization_id, role, is_active, created_at, updated_at, _updated_at
               ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          pg
            ? [uoaId, uoaId, userId, organizationId, u.role || 'OWNER', now, now]
            : [uoaId, uoaId, userId, organizationId, u.role || 'OWNER', now, now, now],
        );

        await dbExecute(
          pg
            ? `INSERT INTO user_store_access (
                 id, _local_id, user_id, organization_id, store_id, role, is_default, is_active, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, true, true, ?, ?) ON CONFLICT (user_id, store_id) DO NOTHING`
            : `INSERT OR IGNORE INTO user_store_access (
                 id, _local_id, user_id, organization_id, store_id, role, is_default, is_active, created_at, updated_at, _updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
          pg
            ? [usaId, usaId, userId, organizationId, storeId, u.role || 'OWNER', now, now]
            : [usaId, usaId, userId, organizationId, storeId, u.role || 'OWNER', now, now, now],
        );
      }

      return {
        clinicId: clinic.id,
        organizationId,
        storeId,
        counterId,
        terminalId,
        financialYearId,
        batchesMigrated,
        transactionsUpdated: batches.length,
      };
    });
  }

  /**
   * Migrate all clinics in the database.
   */
  static async migrateAllClinics(): Promise<ClinicMigrationResult[]> {
    const clinics = await dbQuery<{ id?: string; _local_id?: string }>(
      'SELECT id, _local_id FROM clinics WHERE _deleted = 0',
    );
    const results: ClinicMigrationResult[] = [];
    for (const c of clinics) {
      const cid = c.id || c._local_id;
      if (cid) {
        results.push(await this.migrateClinic(cid));
      }
    }
    return results;
  }
}
