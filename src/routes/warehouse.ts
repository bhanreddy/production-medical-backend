// warehouse.ts — Warehouse Bins & Operations Router
import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth";
import { requireRole } from "../middleware/rbac";
import { AppError } from "../lib/appError";
import { POSSessionService } from "../services/posSession";
import { WarehouseOperationsService } from "../services/warehouse/warehouseOperationsService";

const router = Router();
const warehouseWriteRole = requireRole(
  "OWNER",
  "STORE_MANAGER",
  "REGIONAL_MANAGER",
  "HQ_PROCUREMENT",
  "PHARMACIST",
  "ADMIN",
  "SUPER_ADMIN",
);

async function getOrgId(req: any): Promise<string> {
  const ctx = await POSSessionService.resolveSession({
    userId: req.user.id,
    clinicId: req.user.clinic_id,
    requestedStoreId: (req.headers["x-store-id"] as string) || null,
  });
  if (
    req.headers["x-organization-id"] &&
    req.headers["x-organization-id"] !== ctx.organizationId
  ) {
    throw new AppError(403, "Cross-organization access denied");
  }
  return ctx.organizationId;
}

router.get("/bins", requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const { warehouseId } = req.query;
    if (!warehouseId)
      return res.status(400).json({ error: "warehouseId is required" });
    const bins = await WarehouseOperationsService.listBins(
      orgId,
      warehouseId as string,
    );
    res.json(bins);
  } catch (err: any) {
    res
      .status(typeof err.status === "number" ? err.status : 500)
      .json({
        error: err.status ? err.message : "Unable to load warehouse data",
      });
  }
});

const createBinSchema = z.object({
  warehouseId: z.string().min(1),
  binCode: z.string().trim().min(1).max(64),
  binName: z.string().trim().min(1).max(200),
  zone: z.string().max(64).optional(),
  rack: z.string().max(64).optional(),
  shelf: z.string().max(64).optional(),
  binType: z.enum(['STORAGE', 'STAGING', 'PICKING', 'PACKING', 'COLD_ROOM', 'QUARANTINE', 'RECALL', 'DAMAGE']).optional(),
  pickSequence: z.number().int().nonnegative().optional(),
});

router.post("/bins", requireAuth, warehouseWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = createBinSchema.parse(req.body);
    const bin = await WarehouseOperationsService.createBin({
      ...parsed,
      organizationId: orgId,
    });
    res.status(201).json(bin);
  } catch (err: any) {
    res
      .status(typeof err.status === "number" ? err.status : 400)
      .json({ error: err.message });
  }
});

router.get("/bins/positions", requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const { warehouseId, binId } = req.query;
    if (!warehouseId)
      return res.status(400).json({ error: "warehouseId is required" });
    const positions = await WarehouseOperationsService.listBinPositions(
      orgId,
      warehouseId as string,
      binId as string | undefined,
    );
    res.json(positions);
  } catch (err: any) {
    res
      .status(typeof err.status === "number" ? err.status : 500)
      .json({ error: err.status ? err.message : "Unable to load bin positions" });
  }
});

const adjustBinSchema = z.object({
  warehouseId: z.string().min(1),
  binId: z.string().min(1),
  medicineId: z.string().min(1),
  batchId: z.string().min(1),
  quantityDelta: z.number().finite().refine((n) => n !== 0, { message: 'quantityDelta cannot be zero' }),
});

router.post("/bins/adjust", requireAuth, warehouseWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = adjustBinSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid bin adjustment payload", details: parsed.error.issues });
    }
    const { warehouseId, binId, medicineId, batchId, quantityDelta } = parsed.data;
    const updated = await WarehouseOperationsService.adjustBinStock({
      organizationId: orgId,
      warehouseId,
      binId,
      medicineId,
      batchId,
      quantityDelta,
    });
    res.json(updated);
  } catch (err: any) {
    res
      .status(typeof err.status === "number" ? err.status : 400)
      .json({ error: err.message });
  }
});

router.get("/operations/dashboard", requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const { warehouseId } = req.query;
    if (!warehouseId)
      return res.status(400).json({ error: "warehouseId is required" });
    const dashboard = await WarehouseOperationsService.getWarehouseDashboard(
      orgId,
      warehouseId as string,
    );
    res.json(dashboard);
  } catch (err: any) {
    res
      .status(typeof err.status === "number" ? err.status : 500)
      .json({
        error: err.status ? err.message : "Unable to load warehouse data",
      });
  }
});

export default router;
