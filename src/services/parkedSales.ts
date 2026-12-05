import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../lib/appError';
import { dbMutate, dbQuery, dbQueryOne, withDbTransaction } from '../lib/repo';
import { businessDate } from '../lib/businessDate';

export interface ParkSaleParams {
  organizationId: string;
  storeId: string;
  counterId?: string | null;
  terminalId?: string | null;
  cashierId: string;
  customerId?: string | null;
  cartSnapshot: any;
  customerSnapshot?: any;
  totalsSnapshot?: any;
  notes?: string;
  expiresInMinutes?: number;
}

function parseJsonSafe(val: unknown): any {
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return {};
  }
}

export class ParkedSalesService {
  /**
   * Generates next sequential park token for store atomically inside transaction.
   */
  private static async generateToken(storeId: string): Promise<string> {
    const todayStr = businessDate(new Date(), 'Asia/Kolkata');
    const countRow = await dbQueryOne<{ cnt?: number }>(
      `SELECT COUNT(*) AS cnt FROM parked_sales
       WHERE store_id = ? AND created_at >= ?`,
      [storeId, `${todayStr}T00:00:00+05:30`],
    );
    let seq = Number(countRow?.cnt || 0) + 1;
    let candidate = `P${String(seq).padStart(3, '0')}`;
    while (
      await dbQueryOne(
        "SELECT id FROM parked_sales WHERE store_id = ? AND park_token = ? AND status = 'PARKED' AND _deleted = 0 LIMIT 1",
        [storeId, candidate],
      )
    ) {
      seq += 1;
      candidate = `P${String(seq).padStart(3, '0')}`;
    }
    return candidate;
  }

  /**
   * Parks an active transaction.
   */
  static async parkSale(params: ParkSaleParams) {
    const {
      organizationId,
      storeId,
      counterId = null,
      terminalId = null,
      cashierId,
      customerId = null,
      cartSnapshot,
      customerSnapshot = {},
      totalsSnapshot = {},
      notes = '',
      expiresInMinutes = 1440,
    } = params;

    return await withDbTransaction(async () => {
      const id = uuidv4();
      const token = await this.generateToken(storeId);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + expiresInMinutes * 60 * 1000).toISOString();

      const record = await dbMutate({
        table: 'parked_sales',
        operation: 'INSERT',
        data: {
          id,
          _local_id: id,
          organization_id: organizationId,
          store_id: storeId,
          counter_id: counterId,
          terminal_id: terminalId,
          cashier_id: cashierId,
          customer_id: customerId,
          park_token: token,
          cart_snapshot: typeof cartSnapshot === 'string' ? cartSnapshot : JSON.stringify(cartSnapshot),
          customer_snapshot: typeof customerSnapshot === 'string' ? customerSnapshot : JSON.stringify(customerSnapshot),
          totals_snapshot: typeof totalsSnapshot === 'string' ? totalsSnapshot : JSON.stringify(totalsSnapshot),
          notes,
          status: 'PARKED',
          expires_at: expiresAt,
        },
      });

      return {
        ...record,
        park_token: token,
        expires_at: expiresAt,
      };
    });
  }

  /**
   * Lists active parked sales for a store.
   */
  static async listParked(storeId: string, organizationId: string) {
    if (!organizationId) throw new AppError(400, 'Organization scope is required', 'ORG_REQUIRED');
    const nowIso = new Date().toISOString();
    const rows = await dbQuery<any>(
      `SELECT * FROM parked_sales
       WHERE store_id = ? AND organization_id = ? AND status = 'PARKED' AND expires_at > ? AND _deleted = 0
       ORDER BY created_at DESC`,
      [storeId, organizationId, nowIso],
    );

    return rows.map((r) => ({
      ...r,
      cart_snapshot: parseJsonSafe(r.cart_snapshot),
      customer_snapshot: parseJsonSafe(r.customer_snapshot),
      totals_snapshot: parseJsonSafe(r.totals_snapshot),
    }));
  }

  /**
   * Resumes a parked sale atomically (supports cross-counter recall in the same store).
   */
  static async resumeParked(params: {
    parkedId: string;
    storeId: string;
    organizationId: string;
    resumingCounterId?: string | null;
    resumingTerminalId?: string | null;
    resumingUserId: string;
  }) {
    const {
      parkedId,
      storeId,
      organizationId,
      resumingCounterId = null,
      resumingTerminalId = null,
      resumingUserId,
    } = params;
    if (!organizationId) throw new AppError(400, 'Organization scope is required', 'ORG_REQUIRED');

    return await withDbTransaction(async () => {
      const row = await dbQueryOne<any>(
        `SELECT * FROM parked_sales
         WHERE (id = ? OR _local_id = ? OR park_token = ?) AND store_id = ? AND organization_id = ? AND _deleted = 0
         ORDER BY CASE WHEN status = 'PARKED' THEN 0 ELSE 1 END, created_at DESC
         LIMIT 1 FOR UPDATE`,
        [parkedId, parkedId, parkedId, storeId, organizationId],
      );

      if (!row) {
        throw new AppError(404, `Parked bill not found in this store: ${parkedId}`, 'PARKED_BILL_NOT_FOUND');
      }

      if (row.status !== 'PARKED') {
        throw new AppError(400, `Parked bill is already ${row.status}`, 'PARKED_BILL_NOT_ACTIVE');
      }

      const nowIso = new Date().toISOString();
      if (row.expires_at && new Date(row.expires_at).toISOString() < nowIso) {
        await dbMutate({
          table: 'parked_sales',
          operation: 'UPDATE',
          data: {
            _local_id: row._local_id || row.id,
            status: 'EXPIRED',
          },
          whereScope: { organization_id: organizationId },
        });
        throw new AppError(400, 'Parked bill has expired', 'PARKED_BILL_EXPIRED');
      }

      await dbMutate({
        table: 'parked_sales',
        operation: 'UPDATE',
        data: {
          _local_id: row._local_id || row.id,
          status: 'RESUMED',
          resumed_at: nowIso,
          resumed_counter_id: resumingCounterId,
          resumed_terminal_id: resumingTerminalId,
          resumed_by: resumingUserId,
        },
        whereScope: { organization_id: organizationId },
      });

      return {
        id: row.id || row._local_id,
        park_token: row.park_token,
        cart_snapshot: parseJsonSafe(row.cart_snapshot),
        customer_snapshot: parseJsonSafe(row.customer_snapshot),
        totals_snapshot: parseJsonSafe(row.totals_snapshot),
        original_counter_id: row.counter_id,
        original_cashier_id: row.cashier_id,
      };
    });
  }

  /**
   * Cancels a parked sale safely within store/organization scope.
   */
  static async cancelParked(parkedId: string, storeId: string, organizationId: string) {
    if (!organizationId) throw new AppError(400, 'Organization scope is required', 'ORG_REQUIRED');
    const row = await dbQueryOne<any>(
      `SELECT * FROM parked_sales
       WHERE (id = ? OR _local_id = ?) AND store_id = ? AND organization_id = ? AND _deleted = 0
       LIMIT 1`,
      [parkedId, parkedId, storeId, organizationId],
    );

    if (!row) throw new AppError(404, 'Parked bill not found', 'PARKED_BILL_NOT_FOUND');

    await dbMutate({
      table: 'parked_sales',
      operation: 'UPDATE',
      data: {
        _local_id: row._local_id || row.id,
        status: 'CANCELLED',
      },
      whereScope: { organization_id: organizationId },
    });

    return { success: true };
  }
}
