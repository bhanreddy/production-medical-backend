import { Router } from "express";
import { requireAuth } from "../middleware/auth";
import { requireRole } from "../middleware/rbac";
import { queryAll, queryOne, queryRaw } from "../lib/postgresDb";
import sql from "../db";
import { AppError } from "../lib/appError";
import { z } from "zod";

export const backupRouter = Router();

// Parent records precede their children in ALL_TABLES. Append-only logs cannot be overwritten. No credentials or platform users are exported.
const CLINIC_SCOPED_TABLES = [
  "suppliers",
  "customers",
  "medicines",
  "purchases",
  "medicine_batches",
  "purchase_items",
  "sales",
  "sale_items",
  "expenses",
  "shortbook",
  "purchase_orders",
  "purchase_returns",
  "purchase_return_lines",
  "stock_ledger",
  "audit_logs",
];

const ORG_SCOPED_TABLES = [
  "stores",
  "warehouses",
  "doctors",
  "prescriptions",
  "prescription_items",
  "dispensing_events",
  "inventory_positions",
  "purchase_order_items",
  "goods_receipts",
  "goods_receipt_items",
  "stock_transfers",
  "stock_transfer_items",
  "orders",
  "order_items",
];

const ALL_TABLES = [
  "stores",
  "warehouses",
  "doctors",
  "suppliers",
  "customers",
  "medicines",
  "prescriptions",
  "purchases",
  "medicine_batches",
  "purchase_items",
  "purchase_orders",
  "purchase_order_items",
  "goods_receipts",
  "goods_receipt_items",
  "purchase_returns",
  "purchase_return_lines",
  "orders",
  "order_items",
  "sales",
  "sale_items",
  "prescription_items",
  "dispensing_events",
  "inventory_positions",
  "stock_transfers",
  "stock_transfer_items",
  "expenses",
  "shortbook",
  "stock_ledger",
  "audit_logs",
];
const IMMUTABLE_TABLES = new Set(["audit_logs", "stock_ledger"]);

const REFERENCES: Record<string, string> = {
  supplier_id: "suppliers",
  customer_id: "customers",
  medicine_id: "medicines",
  batch_id: "medicine_batches",
  purchase_id: "purchases",
  sale_id: "sales",
  return_of: "sales",
  return_id: "purchase_returns",
  sale_item_id: "sale_items",
  store_id: "stores",
  warehouse_id: "warehouses",
  doctor_id: "doctors",
  prescription_id: "prescriptions",
  purchase_order_id: "purchase_orders",
  grn_id: "goods_receipts",
  order_id: "orders",
};

backupRouter.get(
  "/export",
  requireAuth,
  requireRole("OWNER", "SUPER_ADMIN"),
  async (req, res, next) => {
    try {
      const clinicId = req.user?.clinic_id;
      if (!clinicId)
        throw new AppError(400, "Choose a clinic before exporting.");

      const clinic = (await queryOne("clinics", "id = ?", [clinicId])) as any;
      const organizationId: string | null = clinic?.organization_id || null;

      const columns = await queryRaw<{ table_name: string; column_name: string }>(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('clinic_id', 'organization_id')",
      );
      const tableCols = new Map<string, Set<string>>();
      for (const row of columns) {
        if (!tableCols.has(row.table_name)) tableCols.set(row.table_name, new Set());
        tableCols.get(row.table_name)!.add(row.column_name);
      }

      const data: Record<string, unknown[]> = {};
      const missingTables: string[] = [];

      for (const table of CLINIC_SCOPED_TABLES) {
        const cols = tableCols.get(table);
        if (!cols) {
          missingTables.push(table);
          continue;
        }
        if (cols.has("clinic_id")) {
          data[table] = await queryAll(table, "clinic_id = ?", [clinicId]);
        } else if (organizationId && cols.has("organization_id")) {
          data[table] = await queryAll(table, "organization_id = ?", [organizationId]);
        }
      }

      if (organizationId) {
        const schemaTables = await queryRaw<{ table_name: string }>(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        );
        const presentTables = new Set(schemaTables.map((t) => t.table_name));
        for (const table of ORG_SCOPED_TABLES) {
          if (!presentTables.has(table)) continue;
          if (table === "prescription_items") {
            data[table] = await queryRaw(
              `SELECT pi.* FROM prescription_items pi
               JOIN prescriptions p ON p.id = pi.prescription_id
               WHERE p.organization_id = ? AND pi.deleted_at IS NULL AND p.deleted_at IS NULL`,
              [organizationId],
            );
            continue;
          }
          const cols = tableCols.get(table);
          if (!cols) continue;
          if (cols.has("organization_id")) {
            data[table] = await queryAll(table, "organization_id = ?", [organizationId]);
          } else if (cols.has("clinic_id")) {
            data[table] = await queryAll(table, "clinic_id = ?", [clinicId]);
          }
        }
      }

      res.json({
        success: true,
        version: 2,
        exportedAt: new Date().toISOString(),
        clinicId,
        organizationId,
        complete: missingTables.length === 0,
        missingTables,
        data,
      });
    } catch (error) {
      next(error);
    }
  },
);

backupRouter.post(
  "/import",
  requireAuth,
  requireRole("OWNER", "SUPER_ADMIN"),
  async (req, res, next) => {
    try {
      const clinicId = req.user?.clinic_id;
      if (!clinicId)
        throw new AppError(400, "Choose a clinic before restoring.");

      const data = z
        .record(
          z.string(),
          z.array(z.record(z.string(), z.unknown())).max(50_000),
        )
        .parse(req.body.data);
      const unknownTables = Object.keys(data).filter(
        (table) => !ALL_TABLES.includes(table),
      );
      if (unknownTables.length)
        throw new AppError(400, "Backup contains unsupported tables.");
      if (!Object.keys(data).length)
        throw new AppError(400, "Backup is empty.");

      await sql.begin(async (tx) => {
        const [clinicRow] = await tx<{ organization_id: string | null }[]>`
          SELECT organization_id FROM clinics WHERE id = ${clinicId}
        `;
        const clinicOrgId = clinicRow?.organization_id || null;

        const columns = await tx<
          { table_name: string; column_name: string }[]
        >`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`;
        const schema = new Map<string, Set<string>>();
        for (const column of columns) {
          if (!schema.has(column.table_name))
            schema.set(column.table_name, new Set());
          schema.get(column.table_name)!.add(column.column_name);
        }

        // Validate every row's identity & tenant ownership before mutating anything
        const orgTableSet = new Set(ORG_SCOPED_TABLES);
        const importedOrgData = Object.entries(data).some(([t, r]) => orgTableSet.has(t) && r.length > 0);
        if (importedOrgData && clinicOrgId && req.user!.role !== "SUPER_ADMIN") {
          const orgClinics = await tx<{ cnt: string | number }[]>`
            SELECT COUNT(*) AS cnt FROM clinics WHERE organization_id = ${clinicOrgId} AND deleted_at IS NULL
          `;
          const clinicCount = Number(orgClinics[0]?.cnt || 0);
          if (clinicCount > 1) {
            const orgAccess = await tx<{ role: string }[]>`
              SELECT role FROM user_organization_access
              WHERE user_id = ${req.user!.id} AND organization_id = ${clinicOrgId}
                AND is_active = true AND deleted_at IS NULL LIMIT 1
            `;
            if (!orgAccess.length || !["OWNER", "ADMIN", "ORG_ADMIN"].includes(orgAccess[0].role)) {
              throw new AppError(403, "Organization admin role required to restore multi-clinic organization tables.");
            }
          }
        }

        for (const [table, rows] of Object.entries(data)) {
          const cols = schema.get(table);
          if (!cols)
            throw new AppError(
              409,
              "Apply database migrations before restoring this backup.",
            );
          const hasClinicCol = cols.has("clinic_id");
          const hasOrgCol = cols.has("organization_id");
          if (!hasClinicCol && !hasOrgCol && table !== "prescription_items") {
            throw new AppError(409, "Apply database migrations before restoring this backup.");
          }

          for (const row of rows) {
            const id = z.string().uuid().parse(row.id);
            if (row.clinic_id && row.clinic_id !== clinicId)
              throw new AppError(403, "This backup belongs to another clinic.");
            if (row.organization_id && clinicOrgId && row.organization_id !== clinicOrgId)
              throw new AppError(403, "Backup belongs to another organization.");

            if (table === "prescription_items") {
              const rxId = z.string().uuid().parse(row.prescription_id);
              const existingRx = await tx`SELECT organization_id FROM prescriptions WHERE id = ${rxId}`;
              if (existingRx.some((record) => record.organization_id && clinicOrgId && record.organization_id !== clinicOrgId)) {
                throw new AppError(403, "Backup prescription item belongs to another organization.");
              }
            } else if (hasClinicCol) {
              const existing =
                await tx`SELECT clinic_id FROM ${tx(table)} WHERE id = ${id}`;
              if (existing.some((record) => record.clinic_id && record.clinic_id !== clinicId))
                throw new AppError(403, "Backup conflicts with another clinic.");
            } else if (hasOrgCol && clinicOrgId) {
              const existing =
                await tx`SELECT organization_id FROM ${tx(table)} WHERE id = ${id}`;
              if (existing.some((record) => record.organization_id && record.organization_id !== clinicOrgId))
                throw new AppError(403, "Backup conflicts with another organization.");
            }
          }
        }

        for (const table of ALL_TABLES) {
          const rows = data[table];
          if (!rows || rows.length === 0) continue;
          const cols = schema.get(table)!;
          const sorted = [...rows].sort(
            (a, b) =>
              Number(Boolean(a.return_of || a.sale_item_id)) -
              Number(Boolean(b.return_of || b.sale_item_id)),
          );

          for (const row of sorted) {
            const payload: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(row)) {
              if (cols.has(key) && value !== undefined) payload[key] = value;
            }
            if (cols.has("clinic_id")) payload.clinic_id = clinicId;
            if (cols.has("organization_id") && clinicOrgId && !payload.organization_id) {
              payload.organization_id = clinicOrgId;
            }
            if (cols.has("_local_id") && !payload._local_id && payload.id) {
              payload._local_id = String(payload.id);
            }
            if (cols.has("updated_at") && !IMMUTABLE_TABLES.has(table)) {
              payload.updated_at = new Date().toISOString();
            }

            for (const [field, parent] of Object.entries(REFERENCES)) {
              if (payload[field]) {
                const refId = z.string().uuid().parse(payload[field]);
                const parentCols = schema.get(parent);
                if (parentCols?.has("clinic_id")) {
                  const target =
                    await tx`SELECT clinic_id FROM ${tx(parent)} WHERE id = ${refId}`;
                  if (
                    !target.length ||
                    target.some((record) => record.clinic_id && record.clinic_id !== clinicId)
                  )
                    throw new AppError(403, `Backup contains an unavailable ${field}.`);
                } else if (parentCols?.has("organization_id") && clinicOrgId) {
                  const target =
                    await tx`SELECT organization_id FROM ${tx(parent)} WHERE id = ${refId}`;
                  if (
                    !target.length ||
                    target.some((record) => record.organization_id && record.organization_id !== clinicOrgId)
                  )
                    throw new AppError(403, `Backup contains an unavailable ${field}.`);
                }
              }
            }

            for (const field of ["counter_id", "terminal_id"]) {
              if (payload[field]) {
                const parent = field === "counter_id" ? "counters" : "terminals";
                const target =
                  await tx`SELECT s.clinic_id FROM ${tx(parent)} p JOIN stores s ON s.id = p.store_id WHERE p.id = ${z.string().uuid().parse(payload[field])}`;
                if (
                  !target.length ||
                  target.some((record) => record.clinic_id && record.clinic_id !== clinicId)
                )
                  throw new AppError(403, `Backup contains an unavailable ${field}.`);
              }
            }

            if (payload.organization_id && clinicOrgId !== payload.organization_id) {
              throw new AppError(403, "Backup contains an unavailable organization.");
            }

            if (IMMUTABLE_TABLES.has(table)) {
              // Append-only audit trail and immutable stock ledger: preserve existing rows untouched.
              await tx`INSERT INTO ${tx(table)} ${tx(payload as never)} ON CONFLICT(id) DO NOTHING`;
            } else {
              const update = { ...payload };
              delete update.id;
              await tx`INSERT INTO ${tx(table)} ${tx(payload as never)} ON CONFLICT(id) DO UPDATE SET ${tx(update as never)}`;
            }
          }
        }
      });

      res.json({
        success: true,
        message: "Backup records restored successfully.",
      });
    } catch (error) {
      next(error);
    }
  },
);

export default backupRouter;
