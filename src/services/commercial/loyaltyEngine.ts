import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, withDbTransaction } from '../../lib/repo';
import {
  LoyaltyProgram,
  LoyaltyAccount,
  LoyaltyTransaction,
  LoyaltyTransactionType,
} from '../../domain/commercialTypes';
import { CustomerGroupService } from './customerGroupService';

export interface CalculateLoyaltyEarnParams {
  organizationId: string;
  customerId: string;
  eligibleSpendPaise: number;
  asOfDate?: Date;
}

export interface CalculateLoyaltyRedeemParams {
  organizationId: string;
  customerId: string;
  requestedCredits: number;
  billTotalPaise: number;
}

export class LoyaltyEngine {
  static async getOrCreateProgram(organizationId: string): Promise<LoyaltyProgram> {
    const existing = await dbQueryOne<LoyaltyProgram>(
      'SELECT * FROM loyalty_programs WHERE organization_id = ? AND is_active = 1 AND _deleted = 0 LIMIT 1',
      [organizationId],
    );
    if (existing) return existing;

    const id = uuidv4();
    const created = await dbMutate({
      table: 'loyalty_programs',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: organizationId,
        name: 'Standard Customer Rewards Program',
        earn_rate_spend_paise: 10000,
        credits_per_earn_unit: 1.0,
        redemption_rate_paise_per_credit: 25,
        min_redemption_credits: 50,
        max_redemption_pct: 50.0,
        credit_expiry_days: 365,
        exclude_taxes_from_earn: 1,
        exclude_discounted_items: 0,
        status: 'ACTIVE',
        is_active: 1,
      },
    });
    return created as LoyaltyProgram;
  }

  static async getOrCreateAccount(organizationId: string, customerId: string): Promise<LoyaltyAccount> {
    const existing = await dbQueryOne<LoyaltyAccount>(
      'SELECT * FROM loyalty_accounts WHERE organization_id = ? AND customer_id = ? AND _deleted = 0 LIMIT 1',
      [organizationId, customerId],
    );
    if (existing) return existing;

    const program = await this.getOrCreateProgram(organizationId);
    const id = uuidv4();
    const created = await dbMutate({
      table: 'loyalty_accounts',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: organizationId,
        customer_id: customerId,
        program_id: program.id || program._local_id,
        available_balance: 0,
        pending_balance: 0,
        lifetime_earned: 0,
        lifetime_redeemed: 0,
        status: 'ACTIVE',
      },
    });
    return created as LoyaltyAccount;
  }

  static async calculateEarning(params: CalculateLoyaltyEarnParams): Promise<{
    creditsEarned: number;
    eligibleSpendPaise: number;
    multiplier: number;
  }> {
    const { organizationId, customerId, eligibleSpendPaise } = params;
    if (eligibleSpendPaise <= 0 || !customerId) {
      return { creditsEarned: 0, eligibleSpendPaise: 0, multiplier: 1.0 };
    }

    const program = await this.getOrCreateProgram(organizationId);
    const membership = await CustomerGroupService.getActiveMembership(customerId, organizationId);
    const multiplier = Number(membership?.loyalty_multiplier ?? 1.0);

    const earnRate = Math.max(1, Number(program.earn_rate_spend_paise || 10000));
    const spendUnits = Math.floor(eligibleSpendPaise / earnRate);
    const baseCredits = spendUnits * Number(program.credits_per_earn_unit || 1);
    const creditsEarned = Math.floor(baseCredits * multiplier);

    return {
      creditsEarned,
      eligibleSpendPaise,
      multiplier,
    };
  }

  static async calculateRedemption(params: CalculateLoyaltyRedeemParams): Promise<{
    allowed: boolean;
    creditsToRedeem: number;
    monetaryValuePaise: number;
    reason?: string;
  }> {
    const { organizationId, customerId, requestedCredits, billTotalPaise } = params;
    if (requestedCredits <= 0 || !customerId || billTotalPaise <= 0) {
      return { allowed: false, creditsToRedeem: 0, monetaryValuePaise: 0 };
    }

    const account = await this.getOrCreateAccount(organizationId, customerId);
    const program = await this.getOrCreateProgram(organizationId);
    const availableCredits = Number(account.available_balance || 0);

    if (requestedCredits > availableCredits) {
      return {
        allowed: false,
        creditsToRedeem: 0,
        monetaryValuePaise: 0,
        reason: `Requested ${requestedCredits} credits exceeds available balance (${availableCredits} credits)`,
      };
    }

    if (requestedCredits < program.min_redemption_credits) {
      return {
        allowed: false,
        creditsToRedeem: 0,
        monetaryValuePaise: 0,
        reason: `Minimum redemption is ${program.min_redemption_credits} credits`,
      };
    }

    const ratePaise = Math.max(1, Number(program.redemption_rate_paise_per_credit));
    const valuePaise = requestedCredits * ratePaise;
    const maxAllowedDiscountPaise = Math.round((billTotalPaise * Number(program.max_redemption_pct)) / 100);

    if (valuePaise > maxAllowedDiscountPaise) {
      const maxCredits = Math.floor(maxAllowedDiscountPaise / ratePaise);
      const cappedValuePaise = maxCredits * ratePaise;
      return {
        allowed: maxCredits > 0,
        creditsToRedeem: maxCredits,
        monetaryValuePaise: cappedValuePaise,
        reason: `Redemption capped to maximum allowed ${program.max_redemption_pct}% of bill value`,
      };
    }

    return {
      allowed: true,
      creditsToRedeem: requestedCredits,
      monetaryValuePaise: valuePaise,
    };
  }

  /**
   * Atomically locks the loyalty account and records a ledger movement, rejecting overdrafts.
   */
  static async recordTransaction(params: {
    organizationId: string;
    customerId: string;
    transactionType: LoyaltyTransactionType;
    credits: number;
    monetaryValuePaise?: number;
    saleId?: string | null;
    returnId?: string | null;
    notes?: string;
    idempotencyKey?: string;
  }): Promise<LoyaltyTransaction> {
    const {
      organizationId,
      customerId,
      transactionType,
      credits,
      monetaryValuePaise = 0,
      saleId = null,
      returnId = null,
      notes = '',
      idempotencyKey,
    } = params;

    return await withDbTransaction(async () => {
      if (idempotencyKey) {
        const existing = await dbQueryOne<LoyaltyTransaction>(
          'SELECT * FROM loyalty_transactions WHERE idempotency_key = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
          [idempotencyKey, organizationId],
        );
        if (existing) return existing;
      }

      const custRow = await dbQueryOne(
        `SELECT id FROM customers
         WHERE (id = ? OR _local_id = ?) AND _deleted = 0
           AND (organization_id = ? OR clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
         LIMIT 1`,
        [customerId, customerId, organizationId, organizationId],
      );
      if (!custRow) {
        throw new AppError(404, 'Customer not found in organization', 'CUSTOMER_NOT_FOUND');
      }

      const accountInit = await this.getOrCreateAccount(organizationId, customerId);
      const account = await dbQueryOne<any>(
        'SELECT * FROM loyalty_accounts WHERE (id = ? OR _local_id = ?) AND organization_id = ? LIMIT 1 FOR UPDATE',
        [accountInit.id || accountInit._local_id, accountInit._local_id || accountInit.id, organizationId],
      );

      const currentBalance = Number(account?.available_balance || 0);
      const rawNextBalance = currentBalance + credits;

      if ((transactionType === 'REDEEM' || transactionType === 'ADJUSTMENT') && rawNextBalance < 0) {
        throw new AppError(
          409,
          `Insufficient loyalty balance (${currentBalance} available, requested change ${credits})`,
          'INSUFFICIENT_LOYALTY_BALANCE',
        );
      }

      const newBalance = Math.max(0, rawNextBalance);
      const txId = uuidv4();
      const now = new Date().toISOString();

      const tx = await dbMutate({
        table: 'loyalty_transactions',
        operation: 'INSERT',
        data: {
          id: txId,
          _local_id: txId,
          organization_id: organizationId,
          account_id: account.id || account._local_id,
          customer_id: customerId,
          sale_id: saleId,
          return_id: returnId,
          transaction_type: transactionType,
          credits,
          credits_balance_after: newBalance,
          monetary_value_paise: monetaryValuePaise,
          notes,
          idempotency_key: idempotencyKey || null,
          created_at: now,
        },
      });

      let lifetimeEarned = Number(account.lifetime_earned || 0);
      let lifetimeRedeemed = Number(account.lifetime_redeemed || 0);

      if (transactionType === 'EARN' || transactionType === 'BONUS') {
        lifetimeEarned += credits;
      } else if (transactionType === 'REDEEM') {
        lifetimeRedeemed += Math.abs(credits);
      } else if (transactionType === 'REVERSAL') {
        if (credits < 0) {
          lifetimeEarned = Math.max(0, lifetimeEarned - Math.abs(credits));
        } else {
          lifetimeRedeemed = Math.max(0, lifetimeRedeemed - credits);
        }
      }

      await dbExecute(
        `UPDATE loyalty_accounts
         SET available_balance = ?, lifetime_earned = ?, lifetime_redeemed = ?, updated_at = ?
         WHERE id = ? OR _local_id = ?`,
        [newBalance, lifetimeEarned, lifetimeRedeemed, now, account.id, account._local_id],
      );

      return tx as LoyaltyTransaction;
    });
  }

  static async processReturnReversal(params: {
    organizationId: string;
    customerId: string;
    originalSaleId: string;
    returnId: string;
    returnRatio: number;
  }) {
    const { organizationId, customerId, originalSaleId, returnId, returnRatio } = params;
    if (!customerId || returnRatio <= 0) return;

    const earnTx = await dbQueryOne<any>(
      `SELECT * FROM loyalty_transactions
       WHERE sale_id = ? AND organization_id = ? AND transaction_type = 'EARN' AND _deleted = 0
       LIMIT 1`,
      [originalSaleId, organizationId],
    );

    if (earnTx && Number(earnTx.credits) > 0) {
      const earnedCredits = Number(earnTx.credits);
      const creditsToReverse = Math.round(earnedCredits * Math.min(1.0, returnRatio));
      if (creditsToReverse > 0) {
        await this.recordTransaction({
          organizationId,
          customerId,
          transactionType: 'REVERSAL',
          credits: -creditsToReverse,
          saleId: originalSaleId,
          returnId,
          notes: `Reversal of ${creditsToReverse} earned credits for return (Invoice #${originalSaleId.slice(-6)})`,
          idempotencyKey: `rev_earn_${returnId}`,
        });
      }
    }

    const redeemTx = await dbQueryOne<any>(
      `SELECT * FROM loyalty_transactions
       WHERE sale_id = ? AND organization_id = ? AND transaction_type = 'REDEEM' AND _deleted = 0
       LIMIT 1`,
      [originalSaleId, organizationId],
    );

    if (redeemTx && Number(redeemTx.credits) < 0) {
      const redeemedCredits = Math.abs(Number(redeemTx.credits));
      const creditsToRestore = Math.round(redeemedCredits * Math.min(1.0, returnRatio));
      if (creditsToRestore > 0) {
        await this.recordTransaction({
          organizationId,
          customerId,
          transactionType: 'REVERSAL',
          credits: creditsToRestore,
          saleId: originalSaleId,
          returnId,
          notes: `Restoration of ${creditsToRestore} redeemed credits on return refund`,
          idempotencyKey: `rest_red_${returnId}`,
        });
      }
    }
  }

  /**
   * Fetches customer loyalty history strictly within organizationId.
   */
  static async getCustomerHistory(organizationId: string, customerId: string): Promise<{
    account: LoyaltyAccount | undefined;
    program: LoyaltyProgram | undefined;
    transactions: LoyaltyTransaction[];
  }> {
    const custRow = await dbQueryOne(
      `SELECT id FROM customers
       WHERE (id = ? OR _local_id = ?) AND _deleted = 0
         AND (organization_id = ? OR clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
       LIMIT 1`,
      [customerId, customerId, organizationId, organizationId],
    );
    if (!custRow) {
      throw new AppError(404, 'Customer not found in organization', 'CUSTOMER_NOT_FOUND');
    }

    const accountRow = await dbQueryOne<LoyaltyAccount>(
      'SELECT * FROM loyalty_accounts WHERE customer_id = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
      [customerId, organizationId],
    );

    const programRow = accountRow?.program_id
      ? await dbQueryOne<LoyaltyProgram>(
          'SELECT * FROM loyalty_programs WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
          [accountRow.program_id, accountRow.program_id, organizationId],
        )
      : await dbQueryOne<LoyaltyProgram>(
          'SELECT * FROM loyalty_programs WHERE organization_id = ? AND is_active = 1 AND _deleted = 0 LIMIT 1',
          [organizationId],
        );

    const transactions = await dbQuery<LoyaltyTransaction>(
      'SELECT * FROM loyalty_transactions WHERE customer_id = ? AND organization_id = ? AND _deleted = 0 ORDER BY created_at DESC LIMIT 200',
      [customerId, organizationId],
    );

    return {
      account: accountRow,
      program: programRow,
      transactions,
    };
  }
}
