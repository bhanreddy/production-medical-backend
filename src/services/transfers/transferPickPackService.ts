// transferPickPackService.ts — Mobile Picking & Packaging Engine with Warehouse Bin Routing
import { dbQuery, dbQueryOne, dbMutate, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { v4 as uuidv4 } from 'uuid';
import { TransferPackage } from '../../domain/transferTypes';

export class TransferPickPackService {
  /**
   * Generate prioritized pick list with bin routing
   */
  static async generatePickList(transferId: string, organizationId: string): Promise<any> {
    const transfer = await dbQueryOne<any>(
      `SELECT * FROM stock_transfers
       WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [transferId, transferId, organizationId]
    );

    if (!transfer) throw new AppError(404, 'Transfer not found');

    const allocations = await dbQuery<any>(
      `SELECT stba.*, m.name as medicine_name, m.primary_barcode, wb.bin_code, wb.zone, wb.pick_sequence
       FROM stock_transfer_batch_allocations stba
       JOIN medicines m ON m.id = stba.medicine_id OR m._local_id = stba.medicine_id
       LEFT JOIN warehouse_bins wb ON wb.id = stba.source_bin_id
       WHERE stba.transfer_id = ? AND stba.organization_id = ? AND stba._deleted = 0
       ORDER BY COALESCE(wb.pick_sequence, 100) ASC, stba.expiry_date ASC`,
      [transfer.id, organizationId]
    );

    return {
      transferId: transfer.id,
      transferNumber: transfer.transfer_number,
      priority: transfer.priority,
      sourceLocationType: transfer.source_location_type,
      sourceLocationId: transfer.source_location_id,
      status: transfer.status,
      allocations: allocations.map((a) => ({
        id: a.id,
        transferItemId: a.transfer_item_id,
        medicineId: a.medicine_id,
        medicineName: a.medicine_name,
        primaryBarcode: a.primary_barcode,
        batchId: a.batch_id,
        batchNumber: a.batch_number,
        expiryDate: a.expiry_date,
        binCode: a.bin_code || 'DEFAULT-BIN',
        zone: a.zone || null,
        quantityAllocated: Number(a.quantity_allocated),
        quantityPicked: Number(a.quantity_picked || 0),
        isPicked: Boolean(a.is_picked),
      })),
    };
  }

  /**
   * Record a pick scan event with strict barcode/batch validation
   */
  static async recordPick(params: {
    transferId: string;
    allocationId: string;
    organizationId: string;
    scannedBarcode?: string;
    scannedBatchNumber?: string;
    quantityPicked: number;
    pickedBy: string;
  }): Promise<any> {
    const {
      transferId,
      allocationId,
      organizationId,
      scannedBarcode,
      scannedBatchNumber,
      quantityPicked,
      pickedBy,
    } = params;

    if (!Number.isFinite(Number(quantityPicked)) || Number(quantityPicked) <= 0) {
      throw new AppError(400, 'Picked quantity must be greater than zero');
    }

    return await withDbTransaction(async () => {
      const alloc = await dbQueryOne<any>(
        `SELECT stba.*, m.primary_barcode
         FROM stock_transfer_batch_allocations stba
         JOIN medicines m ON m.id = stba.medicine_id OR m._local_id = stba.medicine_id
         WHERE (stba.id = ? OR stba._local_id = ?)
           AND stba.transfer_id = ?
           AND stba.organization_id = ?
           AND stba._deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE OF stba' : ''}`,
        [allocationId, allocationId, transferId, organizationId]
      );

      if (!alloc) throw new AppError(404, 'Batch allocation line not found for this transfer');

      if (Number(quantityPicked) > Number(alloc.quantity_allocated)) {
        throw new AppError(
          400,
          `Picked quantity (${quantityPicked}) exceeds allocated quantity (${alloc.quantity_allocated})`
        );
      }

      if (scannedBarcode && scannedBarcode.trim()) {
        const cleanScanned = scannedBarcode.trim();
        const barcodeRow =
          cleanScanned === alloc.primary_barcode
            ? { matched: 1 }
            : await dbQueryOne<any>(
                `SELECT 1 AS matched FROM product_barcodes
                 WHERE barcode = ? AND organization_id = ? AND medicine_id = ? AND _deleted = 0 LIMIT 1`,
                [cleanScanned, organizationId, alloc.medicine_id]
              );

        if (!barcodeRow) {
          throw new AppError(
            400,
            `Validation Error: Scanned barcode ${scannedBarcode} does not match allocated product`
          );
        }
      }

      if (scannedBatchNumber && scannedBatchNumber.trim()) {
        if (scannedBatchNumber.trim().toUpperCase() !== String(alloc.batch_number).toUpperCase()) {
          throw new AppError(
            400,
            `Validation Error: Scanned batch ${scannedBatchNumber} does not match allocated batch ${alloc.batch_number}`
          );
        }
      }

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'stock_transfer_batch_allocations',
        operation: 'UPDATE',
        data: {
          _local_id: alloc._local_id || alloc.id,
          quantity_picked: quantityPicked,
          is_picked: isPostgresActive() ? true : 1,
          picked_at: nowIso,
        },
      });

      const totalPickedRow = await dbQueryOne<any>(
        `SELECT COALESCE(SUM(quantity_picked), 0) as total_picked
         FROM stock_transfer_batch_allocations
         WHERE transfer_item_id = ? AND organization_id = ? AND _deleted = 0`,
        [alloc.transfer_item_id, organizationId]
      );

      await dbMutate({
        table: 'stock_transfer_items',
        operation: 'UPDATE',
        data: {
          _local_id: alloc.transfer_item_id,
          picked_quantity: Number(totalPickedRow?.total_picked || 0),
        },
      });

      await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transferId,
          status: 'PICKING',
          pick_started_at: nowIso,
          picked_by: pickedBy,
        },
      });

      return {
        allocationId: alloc.id,
        quantityAllocated: Number(alloc.quantity_allocated),
        quantityPicked,
        variance: quantityPicked - Number(alloc.quantity_allocated),
        status: 'PICKED',
      };
    });
  }

  /**
   * Complete entire picking process
   */
  static async completePicking(transferId: string, organizationId: string, pickedBy: string): Promise<any> {
    return await withDbTransaction(async () => {
      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [transferId, transferId, organizationId]
      );

      if (!transfer) throw new AppError(404, 'Transfer not found');

      const allocs = await dbQuery<any>(
        `SELECT * FROM stock_transfer_batch_allocations WHERE transfer_id = ? AND organization_id = ? AND _deleted = 0`,
        [transfer.id, organizationId]
      );

      if (allocs.length === 0) {
        throw new AppError(400, 'Cannot complete picking with zero allocations');
      }

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transfer._local_id || transfer.id,
          status: 'PICKED',
          picked_by: pickedBy,
          picked_at: nowIso,
        },
      });

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transfer.id,
          organization_id: organizationId,
          event_type: 'PICK_COMPLETE',
          from_status: transfer.status,
          to_status: 'PICKED',
          performed_by: pickedBy,
          notes: `Completed pick for ${allocs.length} lines`,
        },
      });

      return { status: 'PICKED', transferId: transfer.id };
    });
  }

  /**
   * Create packaging box/container and generate shipping labels
   */
  static async createPackage(params: {
    transferId: string;
    organizationId: string;
    packageType?: 'BOX' | 'BAG' | 'CONTAINER' | 'COLD_BOX' | 'PALLET';
    isColdChain?: boolean;
    items: Array<{
      transferItemId: string;
      batchAllocationId: string;
      medicineId: string;
      batchId: string;
      quantityPacked: number;
    }>;
    packedBy: string;
    weightKg?: number;
    specialInstructions?: string;
    sealNumber?: string;
  }): Promise<TransferPackage> {
    const {
      transferId,
      organizationId,
      packageType = 'BOX',
      isColdChain = false,
      items,
      packedBy,
      weightKg,
      specialInstructions,
      sealNumber,
    } = params;

    if (!items || items.length === 0) {
      throw new AppError(400, 'Package must contain at least one item');
    }

    return await withDbTransaction(async () => {
      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [transferId, transferId, organizationId]
      );

      if (!transfer) throw new AppError(404, 'Transfer not found');

      const existingPackages = await dbQueryOne<any>(
        'SELECT COUNT(*) as cnt FROM transfer_packages WHERE transfer_id = ? AND organization_id = ? AND _deleted = 0',
        [transfer.id, organizationId]
      );

      const nextPkgNum = Number(existingPackages?.cnt || 0) + 1;
      const pkgId = uuidv4();
      const pkgIdentifier = `${transfer.transfer_number}/PKG-${String(nextPkgNum).padStart(2, '0')}`;
      const nowIso = new Date().toISOString();

      const pkg = await dbMutate({
        table: 'transfer_packages',
        operation: 'INSERT',
        data: {
          id: pkgId,
          _local_id: pkgId,
          transfer_id: transfer.id,
          organization_id: organizationId,
          package_identifier: pkgIdentifier,
          package_number: nextPkgNum,
          package_type: packageType,
          is_cold_chain: isPostgresActive() ? Boolean(isColdChain) : isColdChain ? 1 : 0,
          packed_by: packedBy,
          packed_at: nowIso,
          weight_kg: weightKg || null,
          special_instructions: specialInstructions || null,
          seal_number: sealNumber || null,
        },
      });

      for (const item of items) {
        if (!Number.isFinite(Number(item.quantityPacked)) || Number(item.quantityPacked) <= 0) {
          throw new AppError(400, `Invalid quantityPacked for batch ${item.batchId}`);
        }
        await dbMutate({
          table: 'transfer_package_items',
          operation: 'INSERT',
          data: {
            id: uuidv4(),
            package_id: pkgId,
            transfer_id: transfer.id,
            transfer_item_id: item.transferItemId,
            batch_allocation_id: item.batchAllocationId,
            medicine_id: item.medicineId,
            batch_id: item.batchId,
            quantity_packed: item.quantityPacked,
          },
        });
      }

      const coldVal = Boolean(isColdChain || transfer.is_cold_chain);
      await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transfer._local_id || transfer.id,
          status: 'PACKED',
          package_count: nextPkgNum,
          packed_by: packedBy,
          packed_at: nowIso,
          is_cold_chain: isPostgresActive() ? coldVal : coldVal ? 1 : 0,
        },
      });

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transfer.id,
          organization_id: organizationId,
          event_type: 'PACKED',
          from_status: transfer.status,
          to_status: 'PACKED',
          performed_by: packedBy,
          notes: `Created package ${pkgIdentifier}`,
        },
      });

      return pkg as any;
    });
  }
}
