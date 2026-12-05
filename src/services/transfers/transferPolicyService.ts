// transferPolicyService.ts — Transfer Policies & Approval Tier Evaluation
import { dbQueryOne, dbMutate, isPostgresActive } from '../../lib/repo';
import { v4 as uuidv4 } from 'uuid';
import { TransferPolicy, TransferType } from '../../domain/transferTypes';

export class TransferPolicyService {
  /**
   * Get policy for an organization with sensible defaults
   */
  static async getPolicy(organizationId: string): Promise<TransferPolicy> {
    const row = await dbQueryOne<any>(
      `SELECT * FROM transfer_policies
       WHERE organization_id = ? AND _deleted = 0 LIMIT 1`,
      [organizationId]
    );

    if (row) {
      return {
        id: row.id,
        organizationId: row.organization_id,
        autoApproveRoutineTransfers: Boolean(row.auto_approve_routine_transfers),
        autoApproveValueLimitPaise: Number(row.auto_approve_value_limit_paise || 1000000),
        storeManagerApprovalLimitPaise: Number(row.store_manager_approval_limit_paise || 5000000),
        regionalManagerApprovalLimitPaise: Number(row.regional_manager_approval_limit_paise || 20000000),
        enforceMakerChecker: Boolean(row.enforce_maker_checker),
        requirePackVerification: Boolean(row.require_pack_verification ?? true),
        requireFefoAllocation: Boolean(row.require_fefo_allocation ?? true),
        minShelfLifeDaysTransfer: Number(row.min_shelf_life_days_transfer || 60),
        allowPartialReceipt: Boolean(row.allow_partial_receipt ?? true),
        autoCloseOnExactReceipt: Boolean(row.auto_close_on_exact_receipt ?? true),
      };
    }

    return {
      organizationId,
      autoApproveRoutineTransfers: false,
      autoApproveValueLimitPaise: 1000000,
      storeManagerApprovalLimitPaise: 5000000,
      regionalManagerApprovalLimitPaise: 20000000,
      enforceMakerChecker: false,
      requirePackVerification: true,
      requireFefoAllocation: true,
      minShelfLifeDaysTransfer: 60,
      allowPartialReceipt: true,
      autoCloseOnExactReceipt: true,
    };
  }

  /**
   * Set or update policy for an organization
   */
  static async setPolicy(policy: Partial<TransferPolicy> & { organizationId: string }): Promise<TransferPolicy> {
    const existing = await this.getPolicy(policy.organizationId);
    const id = existing.id || uuidv4();
    const boolVal = (b: boolean) => (isPostgresActive() ? b : b ? 1 : 0);

    await dbMutate({
      table: 'transfer_policies',
      operation: existing.id ? 'UPDATE' : 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: policy.organizationId,
        auto_approve_routine_transfers: boolVal(policy.autoApproveRoutineTransfers ?? existing.autoApproveRoutineTransfers),
        auto_approve_value_limit_paise: policy.autoApproveValueLimitPaise ?? existing.autoApproveValueLimitPaise,
        store_manager_approval_limit_paise: policy.storeManagerApprovalLimitPaise ?? existing.storeManagerApprovalLimitPaise,
        regional_manager_approval_limit_paise: policy.regionalManagerApprovalLimitPaise ?? existing.regionalManagerApprovalLimitPaise,
        enforce_maker_checker: boolVal(policy.enforceMakerChecker ?? existing.enforceMakerChecker),
        require_pack_verification: boolVal(policy.requirePackVerification ?? existing.requirePackVerification),
        require_fefo_allocation: boolVal(policy.requireFefoAllocation ?? existing.requireFefoAllocation),
        min_shelf_life_days_transfer: policy.minShelfLifeDaysTransfer ?? existing.minShelfLifeDaysTransfer,
        allow_partial_receipt: boolVal(policy.allowPartialReceipt ?? existing.allowPartialReceipt),
        auto_close_on_exact_receipt: boolVal(policy.autoCloseOnExactReceipt ?? existing.autoCloseOnExactReceipt),
      },
    });

    return await this.getPolicy(policy.organizationId);
  }

  /**
   * Determine required approval role based on value and transfer type
   */
  static async getRequiredApprovalRole(
    organizationId: string,
    amountPaise: number,
    transferType: TransferType,
    isControlled: boolean = false
  ): Promise<'AUTO' | 'STORE_MANAGER' | 'REGIONAL_MANAGER' | 'HQ_PROCUREMENT'> {
    const policy = await this.getPolicy(organizationId);

    if (transferType === 'WAREHOUSE_TO_STORE' && policy.autoApproveRoutineTransfers && amountPaise <= policy.autoApproveValueLimitPaise && !isControlled) {
      return 'AUTO';
    }

    if (isControlled) {
      return 'HQ_PROCUREMENT';
    }

    if (amountPaise <= policy.storeManagerApprovalLimitPaise) {
      return 'STORE_MANAGER';
    }

    if (amountPaise <= policy.regionalManagerApprovalLimitPaise) {
      return 'REGIONAL_MANAGER';
    }

    return 'HQ_PROCUREMENT';
  }
}
