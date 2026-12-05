// orderPickupService.ts — Click & Collect Pickup Verification Engine
import crypto from 'crypto';
import { dbMutate, dbQueryOne } from '../../lib/repo';
import { AppError } from '../../lib/appError';

export class OrderPickupService {
  /**
   * Generate secure 6-character random pickup code and SHA-256 hash
   */
  static generatePickupCode(): { code: string; hash: string } {
    const code = crypto.randomInt(100000, 1000000).toString();
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    return { code, hash };
  }

  /**
   * Verify pickup code presented by customer at counter
   */
  static async verifyPickupCode(params: {
    orderId: string;
    organizationId: string;
    storeId?: string | null;
    pickupCode: string;
    verifiedByUserId: string;
  }): Promise<{ valid: boolean; order: any }> {
    const { orderId, organizationId, storeId, pickupCode, verifiedByUserId } = params;

    const cleanCode = String(pickupCode || '').trim();
    if (!cleanCode) {
      throw new AppError(400, 'Pickup verification code is required', 'INVALID_PICKUP_CODE');
    }

    const order = await dbQueryOne<any>(
      `SELECT * FROM orders 
       WHERE (id = ? OR order_number = ?) AND organization_id = ? AND _deleted = 0`,
      [orderId, orderId, organizationId]
    );

    if (!order) {
      throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
    }

    if (storeId && order.fulfilment_store_id && order.fulfilment_store_id !== storeId) {
      throw new AppError(403, 'Order belongs to a different fulfilment store', 'WRONG_FULFILMENT_STORE');
    }

    if (order.status !== 'READY_FOR_PICKUP' && order.status !== 'PACKED') {
      throw new AppError(
        400,
        `Order is not ready for pickup (current status: '${order.status}')`,
        'ORDER_NOT_READY'
      );
    }

    const inputHash = crypto.createHash('sha256').update(cleanCode).digest('hex');
    const hashMatches =
      typeof order.pickup_code_hash === 'string' &&
      order.pickup_code_hash.length === inputHash.length &&
      crypto.timingSafeEqual(Buffer.from(order.pickup_code_hash), Buffer.from(inputHash));
    const codeMatches =
      typeof order.pickup_code === 'string' &&
      order.pickup_code.length === cleanCode.length &&
      crypto.timingSafeEqual(Buffer.from(order.pickup_code), Buffer.from(cleanCode));

    if (!hashMatches && !codeMatches) {
      throw new AppError(400, 'Invalid pickup PIN or verification code', 'INVALID_PICKUP_CODE');
    }

    const nowIso = new Date().toISOString();

    await dbMutate({
      table: 'orders',
      operation: 'UPDATE',
      data: {
        id: order.id,
        pickup_verified_at: nowIso,
        pickup_verified_by: verifiedByUserId,
        updated_at: nowIso,
      },
      whereScope: { organization_id: organizationId },
    });

    return { valid: true, order };
  }
}
