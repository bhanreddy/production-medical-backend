import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { Money } from '../../lib/money';
import { dbMutate, dbQuery, dbQueryOne } from '../../lib/repo';
import {
  PriceBook,
  PriceBookItem,
  PriceBookScope,
  ResolvedPriceHierarchy,
} from '../../domain/commercialTypes';

export interface ResolvePriceParams {
  organizationId: string;
  storeId?: string | null;
  regionId?: string | null;
  customerId?: string | null;
  customerGroupId?: string | null;
  medicineId: string;
  batchId?: string | null;
  unitType?: string;
  conversionFactor?: number;
  asOfDate?: Date;
}

export class PriceBookService {
  /**
   * Resolves the authoritative base price hierarchy within tenant boundaries.
   */
  static async resolveHierarchy(params: ResolvePriceParams): Promise<ResolvedPriceHierarchy> {
    const {
      organizationId,
      storeId,
      regionId,
      customerGroupId,
      medicineId,
      batchId,
      unitType = 'STRIP',
      conversionFactor = 1.0,
      asOfDate = new Date(),
    } = params;

    const asOfIso = asOfDate.toISOString();
    const medScope = `(organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))`;

    const medRow = await dbQueryOne<any>(
      `SELECT * FROM medicines WHERE (id = ? OR _local_id = ?) AND _deleted = 0 AND ${medScope} LIMIT 1`,
      [medicineId, medicineId, organizationId, organizationId],
    );

    let batchRow: any = null;
    if (batchId) {
      batchRow = await dbQueryOne<any>(
        `SELECT * FROM medicine_batches WHERE (id = ? OR _local_id = ?) AND _deleted = 0 AND ${medScope} LIMIT 1`,
        [batchId, batchId, organizationId, organizationId],
      );
    } else {
      batchRow = await dbQueryOne<any>(
        `SELECT * FROM medicine_batches
         WHERE medicine_id = ? AND (store_id = ? OR store_id IS NULL) AND ${medScope}
           AND quantity_remaining > 0 AND _deleted = 0
         ORDER BY expiry_date ASC LIMIT 1`,
        [medicineId, storeId || null, organizationId, organizationId],
      );
    }

    const defaultMrp = Number(batchRow?.mrp ?? medRow?.mrp ?? 0);
    const defaultCost = Number(batchRow?.purchase_price ?? 0);
    const defaultMrpPaise = Money.toPaise(defaultMrp * conversionFactor);
    const defaultCostPaise = Money.toPaise(defaultCost * conversionFactor);

    const defaultHierarchy: ResolvedPriceHierarchy = {
      mrpPaise: defaultMrpPaise,
      basePricePaise: defaultMrpPaise,
      minAllowedPricePaise: defaultCostPaise,
      maxDiscountPct: 100.0,
      source: 'MASTER_CATALOG',
      sourceName: 'Master Product Catalogue',
      priority: 0,
    };

    if (!organizationId) {
      return defaultHierarchy;
    }

    const candidatePriceBooks: Array<PriceBook & { resolvedPriority: number; scope_type: string }> = [];

    if (storeId) {
      const storePbs = await dbQuery<any>(
        `SELECT pb.*, pbs.scope_type, (pb.priority + 400) AS resolved_priority
         FROM price_books pb
         JOIN price_book_scopes pbs ON (pbs.price_book_id = pb.id OR pbs.price_book_id = pb._local_id)
         WHERE pb.organization_id = ?
           AND pb.status = 'ACTIVE' AND pb._deleted = 0 AND pbs._deleted = 0
           AND pbs.scope_type = 'STORE' AND pbs.scope_id = ?
           AND (pb.start_at IS NULL OR pb.start_at <= ?)
           AND (pb.end_at IS NULL OR pb.end_at >= ?)`,
        [organizationId, storeId, asOfIso, asOfIso],
      );
      candidatePriceBooks.push(
        ...storePbs.map((r) => ({ ...r, resolvedPriority: Number(r.resolved_priority ?? r.resolvedPriority ?? 0) })),
      );
    }

    if (regionId) {
      const regionPbs = await dbQuery<any>(
        `SELECT pb.*, pbs.scope_type, (pb.priority + 300) AS resolved_priority
         FROM price_books pb
         JOIN price_book_scopes pbs ON (pbs.price_book_id = pb.id OR pbs.price_book_id = pb._local_id)
         WHERE pb.organization_id = ?
           AND pb.status = 'ACTIVE' AND pb._deleted = 0 AND pbs._deleted = 0
           AND pbs.scope_type = 'REGION' AND pbs.scope_id = ?
           AND (pb.start_at IS NULL OR pb.start_at <= ?)
           AND (pb.end_at IS NULL OR pb.end_at >= ?)`,
        [organizationId, regionId, asOfIso, asOfIso],
      );
      candidatePriceBooks.push(
        ...regionPbs.map((r) => ({ ...r, resolvedPriority: Number(r.resolved_priority ?? r.resolvedPriority ?? 0) })),
      );
    }

    const orgPbs = await dbQuery<any>(
      `SELECT pb.*, 'ORGANIZATION' AS scope_type, (pb.priority + 200) AS resolved_priority
       FROM price_books pb
       WHERE pb.organization_id = ?
         AND pb.status = 'ACTIVE' AND pb._deleted = 0
         AND (pb.scope = 'ORGANIZATION' OR pb.is_default = 1)
         AND (pb.start_at IS NULL OR pb.start_at <= ?)
         AND (pb.end_at IS NULL OR pb.end_at >= ?)`,
      [organizationId, asOfIso, asOfIso],
    );
    candidatePriceBooks.push(
      ...orgPbs.map((r) => ({ ...r, resolvedPriority: Number(r.resolved_priority ?? r.resolvedPriority ?? 0) })),
    );

    if (customerGroupId) {
      const cgPbs = await dbQuery<any>(
        `SELECT pb.*, 'CUSTOMER_GROUP' AS scope_type, (pb.priority + 100) AS resolved_priority
         FROM price_books pb
         JOIN customer_groups cg ON (cg.default_price_book_id = pb.id OR cg.default_price_book_id = pb._local_id)
         WHERE pb.organization_id = ?
           AND (cg.id = ? OR cg._local_id = ?) AND cg.organization_id = ?
           AND pb.status = 'ACTIVE' AND pb._deleted = 0
           AND (pb.start_at IS NULL OR pb.start_at <= ?)
           AND (pb.end_at IS NULL OR pb.end_at >= ?)`,
        [organizationId, customerGroupId, customerGroupId, organizationId, asOfIso, asOfIso],
      );
      candidatePriceBooks.push(
        ...cgPbs.map((r) => ({ ...r, resolvedPriority: Number(r.resolved_priority ?? r.resolvedPriority ?? 0) })),
      );
    }

    candidatePriceBooks.sort((a, b) => b.resolvedPriority - a.resolvedPriority);

    for (const pb of candidatePriceBooks) {
      const pbId = pb.id || pb._local_id;
      const itemRow = await dbQueryOne<any>(
        `SELECT * FROM price_book_items
         WHERE (price_book_id = ? OR price_book_id = ?)
           AND medicine_id = ?
           AND organization_id = ?
           AND is_active = 1 AND _deleted = 0
           AND (start_at IS NULL OR start_at <= ?)
           AND (end_at IS NULL OR end_at >= ?)
         LIMIT 1`,
        [pbId, pbId, medicineId, organizationId, asOfIso, asOfIso],
      );

      if (itemRow) {
        const factor = itemRow.unit_type === unitType ? 1.0 : conversionFactor;
        const itemMrpPaise = Math.round((Number(itemRow.mrp_paise) || defaultMrpPaise) * factor);
        const itemSellingPricePaise = Math.round(Number(itemRow.selling_price_paise) * factor);
        const itemMinPricePaise = Math.round((Number(itemRow.min_price_paise) || defaultCostPaise) * factor);
        const maxDiscountPct = Number(itemRow.max_discount_pct ?? 100.0);

        let source: ResolvedPriceHierarchy['source'] = 'ORG_PRICE_BOOK';
        if (pb.scope_type === 'STORE') source = 'STORE_PRICE_BOOK';
        else if (pb.scope_type === 'REGION') source = 'REGION_PRICE_BOOK';
        else if (pb.scope_type === 'CUSTOMER_GROUP') source = 'CUSTOMER_GROUP_PRICE_BOOK';

        return {
          mrpPaise: itemMrpPaise,
          basePricePaise: itemSellingPricePaise,
          minAllowedPricePaise: itemMinPricePaise,
          maxDiscountPct,
          source,
          sourceId: pbId,
          sourceName: pb.name,
          priority: pb.resolvedPriority,
        };
      }
    }

    return defaultHierarchy;
  }

  static async ensureDefaultRetailPriceBook(organizationId: string): Promise<PriceBook> {
    const existing = await dbQueryOne<PriceBook>(
      'SELECT * FROM price_books WHERE organization_id = ? AND is_default = 1 AND _deleted = 0 LIMIT 1',
      [organizationId],
    );
    if (existing) return existing;

    const id = uuidv4();
    const pb = await dbMutate({
      table: 'price_books',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: organizationId,
        code: 'STD_RETAIL',
        name: 'Standard Retail Price Book',
        description: 'Default store retail price book',
        currency: 'INR',
        priority: 10,
        status: 'ACTIVE',
        scope: 'ORGANIZATION',
        is_default: 1,
      },
    });
    return pb as PriceBook;
  }

  static async listPriceBooks(organizationId: string): Promise<PriceBook[]> {
    return (await dbQuery<PriceBook>(
      `SELECT pb.*,
        (SELECT COUNT(*) FROM price_book_items pbi
         WHERE (pbi.price_book_id = pb.id OR pbi.price_book_id = pb._local_id) AND pbi._deleted = 0) AS item_count
       FROM price_books pb
       WHERE pb.organization_id = ? AND pb._deleted = 0
       ORDER BY pb.priority DESC, pb.created_at DESC`,
      [organizationId],
    )) as PriceBook[];
  }

  static async createPriceBook(data: Partial<PriceBook> & { scopes?: PriceBookScope[] }): Promise<PriceBook> {
    if (!data.organization_id) {
      throw new AppError(400, 'organization_id is required', 'ORG_REQUIRED');
    }
    const id = data.id || uuidv4();
    const pb = await dbMutate({
      table: 'price_books',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: data.organization_id,
        code: data.code || `PB_${Date.now()}`,
        name: data.name,
        description: data.description || '',
        currency: data.currency || 'INR',
        priority: data.priority ?? 10,
        status: data.status || 'ACTIVE',
        scope: data.scope || 'ORGANIZATION',
        is_default: data.is_default ? 1 : 0,
        start_at: data.start_at || null,
        end_at: data.end_at || null,
      },
    });

    if (Array.isArray(data.scopes) && data.scopes.length > 0) {
      for (const s of data.scopes) {
        const sId = uuidv4();
        await dbMutate({
          table: 'price_book_scopes',
          operation: 'INSERT',
          data: {
            id: sId,
            _local_id: sId,
            organization_id: data.organization_id,
            price_book_id: id,
            scope_type: s.scope_type,
            scope_id: s.scope_id,
          },
        });
      }
    }

    return pb as PriceBook;
  }

  static async setPriceBookItem(data: Partial<PriceBookItem>): Promise<PriceBookItem> {
    const orgId = data.organization_id;
    if (!orgId || !data.price_book_id) {
      throw new AppError(400, 'organization_id and price_book_id are required', 'INVALID_INPUT');
    }

    const pbRow = await dbQueryOne(
      'SELECT id FROM price_books WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
      [data.price_book_id, data.price_book_id, orgId],
    );
    if (!pbRow) {
      throw new AppError(404, 'Price book not found in organization', 'PRICE_BOOK_NOT_FOUND');
    }

    const existing = await dbQueryOne<any>(
      `SELECT * FROM price_book_items
       WHERE (price_book_id = ? OR price_book_id = ?)
         AND medicine_id = ?
         AND organization_id = ?
         AND _deleted = 0
       LIMIT 1`,
      [data.price_book_id, data.price_book_id, data.medicine_id, orgId],
    );

    if (existing) {
      const updated = await dbMutate({
        table: 'price_book_items',
        operation: 'UPDATE',
        whereScope: { organization_id: orgId },
        data: {
          _local_id: existing._local_id || existing.id,
          id: existing.id,
          mrp_paise: data.mrp_paise ?? existing.mrp_paise,
          selling_price_paise: data.selling_price_paise ?? existing.selling_price_paise,
          min_price_paise: data.min_price_paise ?? existing.min_price_paise,
          max_discount_pct: data.max_discount_pct ?? existing.max_discount_pct,
          is_active: data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1,
          start_at: data.start_at || existing.start_at,
          end_at: data.end_at || existing.end_at,
        },
      });
      return updated as PriceBookItem;
    }

    const id = data.id || uuidv4();
    const created = await dbMutate({
      table: 'price_book_items',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: orgId,
        price_book_id: data.price_book_id,
        medicine_id: data.medicine_id,
        batch_id: data.batch_id || null,
        unit_type: data.unit_type || 'STRIP',
        mrp_paise: data.mrp_paise,
        selling_price_paise: data.selling_price_paise,
        min_price_paise: data.min_price_paise ?? 0,
        max_discount_pct: data.max_discount_pct ?? 100.0,
        start_at: data.start_at || null,
        end_at: data.end_at || null,
        is_active: data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1,
      },
    });
    return created as PriceBookItem;
  }

  static async setPriceBookScope(data: Partial<PriceBookScope>): Promise<PriceBookScope> {
    if (!data.organization_id || !data.price_book_id) {
      throw new AppError(400, 'organization_id and price_book_id are required', 'INVALID_INPUT');
    }
    const pbRow = await dbQueryOne(
      'SELECT id FROM price_books WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
      [data.price_book_id, data.price_book_id, data.organization_id],
    );
    if (!pbRow) {
      throw new AppError(404, 'Price book not found in organization', 'PRICE_BOOK_NOT_FOUND');
    }

    const id = data.id || uuidv4();
    const created = await dbMutate({
      table: 'price_book_scopes',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: data.organization_id,
        price_book_id: data.price_book_id,
        scope_type: data.scope_type || 'ORGANIZATION',
        scope_id: data.scope_id || null,
      },
    });
    return created as PriceBookScope;
  }
}
