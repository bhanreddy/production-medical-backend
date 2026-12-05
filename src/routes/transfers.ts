// transfers.ts — Enterprise Multi-Store Transfers & Central Replenishment Router
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { AppError } from '../lib/appError';
import { dbQueryOne } from '../lib/repo';
import { POSSessionService } from '../services/posSession';
import { StockTransferService } from '../services/transfers/stockTransferService';
import { TransferAllocationService } from '../services/transfers/transferAllocationService';
import { TransferPickPackService } from '../services/transfers/transferPickPackService';
import { TransferDispatchService } from '../services/transfers/transferDispatchService';
import { TransferReceivingService } from '../services/transfers/transferReceivingService';
import { TransferVarianceService } from '../services/transfers/transferVarianceService';
import { InternalReplenishmentEngine } from '../services/transfers/internalReplenishmentEngine';
import { StoreRebalancingEngine } from '../services/transfers/storeRebalancingEngine';
import { ExpiryRedistributionEngine } from '../services/transfers/expiryRedistributionEngine';
import { LocationService } from '../services/transfers/locationService';
import { TransferPolicyService } from '../services/transfers/transferPolicyService';

const router = Router();

const transferWriteRole = requireRole(
  'OWNER',
  'STORE_MANAGER',
  'REGIONAL_MANAGER',
  'HQ_PROCUREMENT',
  'PHARMACIST',
  'STAFF',
  'ADMIN',
  'SUPER_ADMIN'
);
const transferManagerRole = requireRole(
  'OWNER',
  'STORE_MANAGER',
  'REGIONAL_MANAGER',
  'HQ_PROCUREMENT',
  'ADMIN',
  'SUPER_ADMIN'
);

async function getOrgId(req: any): Promise<string> {
  const ctx = await POSSessionService.resolveSession({
    userId: req.user.id,
    clinicId: req.user.clinic_id,
    requestedStoreId: (req.headers['x-store-id'] as string) || null,
  });
  if (req.headers['x-organization-id'] && req.headers['x-organization-id'] !== ctx.organizationId) {
    throw new AppError(403, 'Cross-organization access denied');
  }
  return ctx.organizationId;
}

// ──────────────────────────────────────────
// 1. TRANSFER LIST & DETAIL
// ──────────────────────────────────────────
router.get('/', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const { status, transferType, priority, sourceLocationId, destinationLocationId, search, page, limit } = req.query;
    const result = await StockTransferService.listTransfers({
      organizationId: orgId,
      status: status as string,
      transferType: transferType as string,
      priority: priority as string,
      sourceLocationId: sourceLocationId as string,
      destinationLocationId: destinationLocationId as string,
      search: search as string,
      page: page ? Number(page) : 1,
      limit: limit ? Math.min(Math.max(1, Number(limit) || 50), 100) : 50,
    });
    res.json(result);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

router.get('/locations', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const locs = await LocationService.listLocations(orgId);
    res.json(locs);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

router.get('/policy', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const policy = await TransferPolicyService.getPolicy(orgId);
    res.json(policy);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

const transferPolicySchema = z.object({
  autoApproveRoutineTransfers: z.boolean().optional(),
  autoApproveValueLimitPaise: z.number().int().nonnegative().optional(),
  storeManagerApprovalLimitPaise: z.number().int().nonnegative().optional(),
  regionalManagerApprovalLimitPaise: z.number().int().nonnegative().optional(),
  requireFefoAllocation: z.boolean().optional(),
  requirePackVerification: z.boolean().optional(),
  allowPartialReceipt: z.boolean().optional(),
  autoCloseOnExactReceipt: z.boolean().optional(),
  maxVarianceTolerancePct: z.number().min(0).max(100).optional(),
});

const createTransferSchema = z.object({
  transferType: z.enum([
    'STORE_TO_STORE', 'WAREHOUSE_TO_STORE', 'STORE_TO_WAREHOUSE', 'WAREHOUSE_TO_WAREHOUSE',
    'RETURN_TO_SOURCE', 'RECALL_TRANSFER', 'EMERGENCY_TRANSFER', 'REBALANCING',
  ]),
  sourceLocationType: z.enum(['STORE', 'WAREHOUSE']),
  sourceLocationId: z.string().min(1),
  destinationLocationType: z.enum(['STORE', 'WAREHOUSE']),
  destinationLocationId: z.string().min(1),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT', 'CRITICAL']).optional(),
  reason: z.enum([
    'MANUAL', 'REORDER_ENGINE', 'WAREHOUSE_REPLENISHMENT', 'STORE_REBALANCING',
    'STOCKOUT', 'PRESCRIPTION_DEMAND', 'SHORTBOOK', 'NEAR_EXPIRY', 'RECALL', 'EMERGENCY',
  ]).optional(),
  requiredByDate: z.string().optional(),
  stockStateTransferred: z.enum(['AVAILABLE', 'QUARANTINED', 'RECALLED', 'DAMAGED']).optional(),
  notes: z.string().max(2000).optional(),
  idempotencyKey: z.string().max(128).optional(),
  items: z.array(z.object({
    medicineId: z.string().min(1),
    requestedUnit: z.string().max(32).optional(),
    conversionFactor: z.number().positive().optional(),
    requestedQuantity: z.number().positive(),
    notes: z.string().max(500).optional(),
  })).min(1).max(500),
});

router.put('/policy', requireAuth, transferManagerRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = transferPolicySchema.parse(req.body);
    const updated = await TransferPolicyService.setPolicy({ ...parsed, organizationId: orgId });
    res.json(updated);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.get('/dashboard/summary', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const [requestedCount, approvedCount, readyToPickCount, inTransitCount, varianceCount] = await Promise.all([
      dbQueryOne<any>(
        `SELECT COUNT(*) as cnt FROM stock_transfers WHERE organization_id = ? AND status = 'REQUESTED' AND _deleted = 0`,
        [orgId]
      ),
      dbQueryOne<any>(
        `SELECT COUNT(*) as cnt FROM stock_transfers WHERE organization_id = ? AND status = 'APPROVED' AND _deleted = 0`,
        [orgId]
      ),
      dbQueryOne<any>(
        `SELECT COUNT(*) as cnt FROM stock_transfers WHERE organization_id = ? AND status IN ('READY_TO_PICK', 'PICKING') AND _deleted = 0`,
        [orgId]
      ),
      dbQueryOne<any>(
        `SELECT COUNT(*) as cnt FROM stock_transfers WHERE organization_id = ? AND status IN ('DISPATCHED', 'IN_TRANSIT') AND _deleted = 0`,
        [orgId]
      ),
      dbQueryOne<any>(
        `SELECT COUNT(*) as cnt FROM transfer_variances WHERE organization_id = ? AND status = 'REPORTED' AND _deleted = 0`,
        [orgId]
      ),
    ]);

    res.json({
      requestedCount: Number(requestedCount?.cnt || 0),
      approvedCount: Number(approvedCount?.cnt || 0),
      readyToPickCount: Number(readyToPickCount?.cnt || 0),
      inTransitCount: Number(inTransitCount?.cnt || 0),
      varianceCount: Number(varianceCount?.cnt || 0),
    });
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

router.get('/:id', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const transfer = await StockTransferService.getTransferById(req.params.id, orgId);
    if (!transfer) return res.status(404).json({ error: 'Transfer not found' });
    res.json(transfer);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

// ──────────────────────────────────────────
// 2. LIFECYCLE MUTATIONS
// ──────────────────────────────────────────
router.post('/', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = createTransferSchema.parse(req.body);
    const transfer = await StockTransferService.createTransfer({
      ...parsed,
      organizationId: orgId,
      requestedBy: req.user.id,
    });
    res.status(201).json(transfer);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/approve', requireAuth, transferManagerRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const transfer = await StockTransferService.approveTransfer({
      transferId: req.params.id,
      organizationId: orgId,
      approvedBy: req.user.id,
      userRole: req.user.role,
    });
    res.json(transfer);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/reject', requireAuth, transferManagerRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const transfer = await StockTransferService.rejectTransfer({
      transferId: req.params.id,
      organizationId: orgId,
      rejectedBy: req.user.id,
      rejectionReason: req.body.reason || 'Rejected by supervisor',
    });
    res.json(transfer);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/allocate', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const allocs = await TransferAllocationService.allocateTransfer({
      transferId: req.params.id,
      organizationId: orgId,
      allocatedBy: req.user.id,
      customAllocations: req.body.customAllocations,
    });
    res.json(allocs);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.get('/:id/picklist', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const pickList = await TransferPickPackService.generatePickList(req.params.id, orgId);
    res.json(pickList);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

const transferPickSchema = z.object({
  allocationId: z.string().min(1),
  scannedBarcode: z.string().max(128).optional(),
  scannedBatchNumber: z.string().max(128).optional(),
  quantityPicked: z.number().finite().positive().max(100000),
});

const transferPackSchema = z.object({
  packageType: z.enum(['BOX', 'BAG', 'CONTAINER', 'COLD_BOX', 'PALLET']).optional(),
  isColdChain: z.boolean().optional(),
  items: z.array(z.record(z.string(), z.unknown())).optional(),
  weightKg: z.number().finite().nonnegative().optional(),
  specialInstructions: z.string().max(1000).optional(),
});

const transferDispatchSchema = z.object({
  carrierName: z.string().max(200).optional(),
  trackingReference: z.string().max(128).optional(),
  estimatedArrivalAt: z.string().optional(),
  idempotencyKey: z.string().max(128).optional(),
  notes: z.string().max(2000).optional(),
});

const transferReceiveSchema = z.object({
  conditionStatus: z.enum(['GOOD', 'DAMAGED_PACKAGING', 'TEMPERATURE_BREACH', 'TAMPERED']).optional(),
  items: z.array(z.object({
    transferItemId: z.string().min(1).optional(),
    allocationId: z.string().min(1).optional(),
    quantityReceived: z.number().finite().nonnegative().optional(),
    quantityDamaged: z.number().finite().nonnegative().optional(),
    quantityRejected: z.number().finite().nonnegative().optional(),
    destinationBinId: z.string().optional(),
    notes: z.string().max(500).optional(),
  }).passthrough()).min(1).max(500),
  idempotencyKey: z.string().max(128).optional(),
  notes: z.string().max(2000).optional(),
});

const resolveVarianceSchema = z.object({
  resolution: z.string().min(1).max(64),
  resolutionNotes: z.string().max(2000).optional(),
});

const generateReplenishmentSchema = z.object({
  storeId: z.string().min(1),
  decisions: z.array(z.record(z.string(), z.unknown())).min(1).max(500),
});

router.post('/:id/pick', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = transferPickSchema.parse(req.body);
    const result = await TransferPickPackService.recordPick({
      transferId: req.params.id,
      allocationId: parsed.allocationId,
      organizationId: orgId,
      scannedBarcode: parsed.scannedBarcode,
      scannedBatchNumber: parsed.scannedBatchNumber,
      quantityPicked: parsed.quantityPicked,
      pickedBy: req.user.id,
    });
    res.json(result);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/complete-pick', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const result = await TransferPickPackService.completePicking(req.params.id, orgId, req.user.id);
    res.json(result);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/pack', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = transferPackSchema.parse(req.body || {});
    const pkg = await TransferPickPackService.createPackage({
      transferId: req.params.id,
      organizationId: orgId,
      packageType: parsed.packageType,
      isColdChain: parsed.isColdChain,
      items: parsed.items as any,
      packedBy: req.user.id,
      weightKg: parsed.weightKg,
      specialInstructions: parsed.specialInstructions,
    });
    res.status(201).json(pkg);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/dispatch', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = transferDispatchSchema.parse(req.body || {});
    const transfer = await TransferDispatchService.dispatchTransfer({
      transferId: req.params.id,
      organizationId: orgId,
      dispatchedBy: req.user.id,
      carrierName: parsed.carrierName,
      trackingReference: parsed.trackingReference,
      estimatedArrivalAt: parsed.estimatedArrivalAt,
      idempotencyKey: parsed.idempotencyKey,
      notes: parsed.notes,
    });
    res.json(transfer);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/receive', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = transferReceiveSchema.parse(req.body);
    const result = await TransferReceivingService.receiveTransfer({
      transferId: req.params.id,
      organizationId: orgId,
      receivedBy: req.user.id,
      conditionStatus: parsed.conditionStatus,
      items: parsed.items as any,
      idempotencyKey: parsed.idempotencyKey,
      notes: parsed.notes,
    });
    res.json(result);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/cancel', requireAuth, transferManagerRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const transfer = await StockTransferService.cancelTransfer({
      transferId: req.params.id,
      organizationId: orgId,
      cancelledBy: req.user.id,
      cancellationReason: req.body.reason,
    });
    res.json(transfer);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.post('/:id/return', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const returnTrf = await StockTransferService.createReturnTransfer({
      originalTransferId: req.params.id,
      organizationId: orgId,
      reason: req.body.reason || 'Rejected destination delivery',
      returnedBy: req.user.id,
      lines: req.body.lines,
    });
    res.status(201).json(returnTrf);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

// ──────────────────────────────────────────
// 3. VARIANCES
// ──────────────────────────────────────────
router.get('/variances/list', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const { transferId, status } = req.query;
    const variances = await TransferVarianceService.listVariances({
      organizationId: orgId,
      transferId: transferId as string,
      status: status as string,
    });
    res.json(variances);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

router.post('/variances/:id/resolve', requireAuth, transferManagerRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = resolveVarianceSchema.parse(req.body);
    const resolved = await TransferVarianceService.resolveVariance({
      varianceId: req.params.id,
      organizationId: orgId,
      resolution: parsed.resolution as any,
      resolutionNotes: parsed.resolutionNotes || 'Variance resolved',
      resolvedBy: req.user.id,
      userRole: req.user.role,
    });
    res.json(resolved);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

// ──────────────────────────────────────────
// 4. INTELLIGENCE ENGINES
// ──────────────────────────────────────────
router.get('/replenishment/recommendations', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const { storeId, lookbackDays } = req.query;
    if (!storeId) return res.status(400).json({ error: 'storeId is required' });
    const decisions = await InternalReplenishmentEngine.evaluateStoreReplenishment({
      organizationId: orgId,
      destinationStoreId: storeId as string,
      lookbackDays: lookbackDays ? Number(lookbackDays) : 30,
    });
    res.json(decisions);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

router.post('/replenishment/generate-transfers', requireAuth, transferWriteRole, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const parsed = generateReplenishmentSchema.parse(req.body);
    const transfers = await InternalReplenishmentEngine.createTransferFromReplenishment({
      organizationId: orgId,
      destinationStoreId: parsed.storeId,
      decisions: parsed.decisions as any,
      requestedBy: req.user.id,
    });
    res.status(201).json(transfers);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 400).json({ error: err.message });
  }
});

router.get('/rebalancing/recommendations', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const recs = await StoreRebalancingEngine.evaluateRebalancing({ organizationId: orgId });
    res.json(recs);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

router.get('/expiry/redistributions', requireAuth, async (req: any, res) => {
  try {
    const orgId = await getOrgId(req);
    const plans = await ExpiryRedistributionEngine.evaluateExpiryRedistribution({ organizationId: orgId });
    res.json(plans);
  } catch (err: any) {
    res.status(typeof err.status === 'number' ? err.status : 500).json({ error: err.message });
  }
});

export default router;
