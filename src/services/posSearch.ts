import { dbQuery } from '../lib/repo';
import { businessDate } from '../lib/businessDate';

export interface POSSearchResult {
  id: string;
  _local_id: string;
  name: string;
  brand_name: string | null;
  generic_name: string | null;
  composition: string | null;
  dosage_form: string | null;
  strength: string | null;
  pack_size: string | null;
  manufacturer: string | null;
  category: string | null;
  hsn_code: string | null;
  gst_rate: number;
  prescription_required: boolean;
  schedule_classification: string;
  cold_chain_required: boolean;
  base_unit: string;
  sale_unit: string;
  conversion_factor: number;
  mrp: number;
  selling_price: number;
  total_available_stock: number;
  nearest_expiry: string | null;
  matched_barcode?: {
    barcode: string;
    barcode_type: string;
    unit_type: string;
    conversion_factor: number;
  } | null;
  batches: Array<{
    id: string;
    batch_number: string;
    expiry_date: string;
    quantity_remaining: number;
    purchase_price: number;
    mrp: number;
    rack_id?: string | null;
  }>;
  match_rank: number;
}

function normalizeDateStr(value: Date | string): string {
  if (value instanceof Date) return value.toISOString().split('T')[0];
  return String(value || '').slice(0, 10);
}

export class POSSearchService {
  private static levenshtein(a: string, b: string): number {
    const s1 = a.toLowerCase();
    const s2 = b.toLowerCase();
    const m = s1.length;
    const n = s2.length;
    if (Math.abs(m - n) > 3) return 99;

    let previous = Array.from({ length: n + 1 }, (_, i) => i);
    let current = new Array<number>(n + 1);
    for (let i = 1; i <= m; i++) {
      current[0] = i;
      for (let j = 1; j <= n; j++) {
        current[j] = Math.min(
          previous[j] + 1,
          current[j - 1] + 1,
          previous[j - 1] + (s1[i - 1] === s2[j - 1] ? 0 : 1),
        );
      }
      [previous, current] = [current, previous];
    }
    return previous[n];
  }

  private static async loadBatches(
    medicines: any[],
    organizationId: string,
    storeId: string,
    today: string,
  ): Promise<Map<string, any[]>> {
    const ids = [...new Set(medicines.flatMap((med) => [med.id, med._local_id]).filter(Boolean))];
    const grouped = new Map<string, any[]>();
    if (ids.length === 0) return grouped;

    const batches = await dbQuery<any>(
      `SELECT mb.id, mb._local_id, mb.medicine_id, mb.batch_number, mb.expiry_date,
              mb.quantity_remaining, mb.purchase_price, mb.mrp,
              ip.id AS pos_id, ip.quantity_available AS pos_available
       FROM medicine_batches mb
       LEFT JOIN inventory_positions ip
         ON ip.batch_id = mb.id
        AND ip.organization_id = ?
        AND ip.location_type = 'STORE'
        AND ip.store_id = ?
        AND ip._deleted = 0
       WHERE mb.medicine_id IN (${ids.map(() => '?').join(',')})
         AND (
           mb.organization_id = ?
           OR (mb.organization_id IS NULL AND mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
         )
         AND (mb.store_id = ? OR mb.store_id IS NULL)
         AND mb.quantity_remaining > 0
         AND (mb.is_disposed = 0 OR mb.is_disposed IS NULL)
         AND mb.expiry_date >= ?
         AND mb._deleted = 0
       ORDER BY mb.expiry_date ASC, mb._local_id ASC`,
      [organizationId, storeId, ...ids, organizationId, organizationId, storeId, today],
    );

    for (const batch of batches) {
      const legacyQty = Number(batch.quantity_remaining || 0);
      const sellable = batch.pos_id != null ? Math.max(0, Math.min(legacyQty, Number(batch.pos_available ?? 0))) : legacyQty;
      if (sellable <= 0) continue;

      const hydrated = {
        ...batch,
        expiry_date: normalizeDateStr(batch.expiry_date),
        quantity_remaining: sellable,
      };
      const group = grouped.get(batch.medicine_id);
      if (group) group.push(hydrated);
      else grouped.set(batch.medicine_id, [hydrated]);
    }
    return grouped;
  }

  private static batchesFor(med: any, grouped: Map<string, any[]>): any[] {
    const batches = [...(grouped.get(med.id) || [])];
    if (med._local_id && med._local_id !== med.id) batches.push(...(grouped.get(med._local_id) || []));
    return batches.sort(
      (a, b) =>
        normalizeDateStr(a.expiry_date).localeCompare(normalizeDateStr(b.expiry_date)) ||
        String(a._local_id || a.id).localeCompare(String(b._local_id || b.id)),
    );
  }

  /**
   * Main unified search method (barcode + text + typo tolerance + generic substitutes).
   */
  static async search(params: {
    query?: string;
    barcode?: string;
    organizationId: string;
    storeId: string;
    limit?: number;
  }): Promise<{ results: POSSearchResult[]; substitutes: POSSearchResult[] }> {
    const { query = '', barcode = '', organizationId, storeId } = params;
    const limit = Math.max(1, Math.min(Math.trunc(params.limit || 25), 100));
    const cleanQ = query.trim().toLowerCase();
    const cleanBarcode = barcode.trim();

    if (!cleanQ && !cleanBarcode) {
      return { results: [], substitutes: [] };
    }

    const matchedMedicines = new Map<string, { med: any; rank: number; matchedBarcode?: any }>();
    const medOrgClause = `(m.organization_id = ? OR (m.organization_id IS NULL AND m.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))`;

    // ── 1. EXACT BARCODE LOOKUP ─────────────────────────────────────────────
    if (cleanBarcode) {
      const barcodeRows = await dbQuery<any>(
        `SELECT m.*, pb.barcode AS matched_barcode_value, pb.barcode_type,
                pb.unit_type, pb.conversion_factor AS barcode_conversion
         FROM product_barcodes pb
         JOIN medicines m ON pb.medicine_id = m.id
         WHERE pb.barcode = ? AND pb.organization_id = ? AND pb._deleted = 0
           AND ${medOrgClause}
           AND m.is_active = 1 AND m._deleted = 0`,
        [cleanBarcode, organizationId, organizationId, organizationId],
      );

      for (const row of barcodeRows) {
        matchedMedicines.set(row.id || row._local_id, {
          med: row,
          rank: 1,
          matchedBarcode: {
            barcode: row.matched_barcode_value,
            barcode_type: row.barcode_type,
            unit_type: row.unit_type,
            conversion_factor: row.barcode_conversion || row.conversion_factor || 1.0,
          },
        });
      }

      const primaryBarcodeRows = await dbQuery<any>(
        `SELECT m.* FROM medicines m
         WHERE m.primary_barcode = ? AND ${medOrgClause} AND m.is_active = 1 AND m._deleted = 0`,
        [cleanBarcode, organizationId, organizationId],
      );

      for (const row of primaryBarcodeRows) {
        if (!matchedMedicines.has(row.id || row._local_id)) {
          matchedMedicines.set(row.id || row._local_id, {
            med: row,
            rank: 1,
            matchedBarcode: {
              barcode: row.primary_barcode,
              barcode_type: 'PRIMARY',
              unit_type: row.sale_unit || row.unit || 'STRIP',
              conversion_factor: 1.0,
            },
          });
        }
      }
    }

    // ── 2. TEXT & CODE SEARCH ───────────────────────────────────────────────
    if (cleanQ) {
      const sqlRows = await dbQuery<any>(
        `SELECT m.* FROM medicines m
         WHERE ${medOrgClause}
           AND m.is_active = 1
           AND m._deleted = 0
           AND (
             LOWER(m.name) LIKE ? OR
             LOWER(COALESCE(m.brand_name, '')) LIKE ? OR
             LOWER(COALESCE(m.generic_name, '')) LIKE ? OR
             LOWER(COALESCE(m.composition, '')) LIKE ? OR
             LOWER(COALESCE(m.manufacturer, '')) LIKE ? OR
             COALESCE(m.hsn_code, '') LIKE ?
           )
         ORDER BY CASE
           WHEN LOWER(m.name) = ? THEN 2
           WHEN LOWER(m.name) LIKE ? THEN 3
           WHEN LOWER(COALESCE(m.brand_name, '')) LIKE ? THEN 4
           WHEN LOWER(COALESCE(m.generic_name, '')) LIKE ? THEN 5
           ELSE 6 END, LOWER(m.name), m._local_id
         LIMIT 100`,
        [
          organizationId,
          organizationId,
          `%${cleanQ}%`,
          `%${cleanQ}%`,
          `%${cleanQ}%`,
          `%${cleanQ}%`,
          `%${cleanQ}%`,
          `%${cleanQ}%`,
          cleanQ,
          `${cleanQ}%`,
          `${cleanQ}%`,
          `%${cleanQ}%`,
        ],
      );

      for (const row of sqlRows) {
        const id = row.id || row._local_id;
        const nameLower = (row.name || '').toLowerCase();
        const genericLower = (row.generic_name || '').toLowerCase();
        const brandLower = (row.brand_name || '').toLowerCase();

        let rank = 6;
        if (nameLower === cleanQ) rank = 2;
        else if (nameLower.startsWith(cleanQ)) rank = 3;
        else if (brandLower.startsWith(cleanQ) || brandLower === cleanQ) rank = 4;
        else if (genericLower.includes(cleanQ)) rank = 5;

        if (!matchedMedicines.has(id) || matchedMedicines.get(id)!.rank > rank) {
          matchedMedicines.set(id, { med: row, rank });
        }
      }

      if (matchedMedicines.size < 5 && cleanQ.length >= 4) {
        const candidatePool = await dbQuery<any>(
          `SELECT m.* FROM medicines m
           WHERE ${medOrgClause} AND m.is_active = 1 AND m._deleted = 0
           LIMIT 300`,
          [organizationId, organizationId],
        );

        for (const row of candidatePool) {
          const id = row.id || row._local_id;
          if (matchedMedicines.has(id)) continue;

          const nameWords = (row.name || '').toLowerCase().split(/[\s,/-]+/);
          const genericWords = (row.generic_name || '').toLowerCase().split(/[\s,/-]+/);
          const allWords = [...nameWords, ...genericWords].filter((w) => w.length >= 3);

          let isTypoMatch = false;
          for (const word of allWords) {
            if (this.levenshtein(cleanQ, word) <= 2) {
              isTypoMatch = true;
              break;
            }
          }

          if (isTypoMatch) {
            matchedMedicines.set(id, { med: row, rank: 7 });
          }
        }
      }
    }

    // ── 3. ATTACH BATCHES, POSITIONS & NEAREST EXPIRY ─────────────────────────
    const results: POSSearchResult[] = [];
    const todayStr = businessDate(new Date(), 'Asia/Kolkata');
    const batchGroups = await this.loadBatches(
      [...matchedMedicines.values()].map((entry) => entry.med),
      organizationId,
      storeId,
      todayStr,
    );

    for (const { med, rank, matchedBarcode } of matchedMedicines.values()) {
      const batches = this.batchesFor(med, batchGroups);
      const totalStock = batches.reduce((sum, b) => sum + Number(b.quantity_remaining || 0), 0);
      const nearestExpiry = batches.length > 0 ? batches[0].expiry_date : null;
      const defaultMrp = batches.length > 0 ? Number(batches[0].mrp || 0) : Number(med.mrp || 0);

      results.push({
        id: med.id || med._local_id,
        _local_id: med._local_id || med.id,
        name: med.name,
        brand_name: med.brand_name || null,
        generic_name: med.generic_name || null,
        composition: med.composition || null,
        dosage_form: med.dosage_form || null,
        strength: med.strength || null,
        pack_size: med.pack_size || null,
        manufacturer: med.manufacturer || null,
        category: med.category || null,
        hsn_code: med.hsn_code || null,
        gst_rate: Number(med.gst_rate ?? 12),
        prescription_required: Boolean(med.prescription_required || med.is_schedule_h1),
        schedule_classification: med.schedule_classification || (med.is_schedule_h1 ? 'SCHEDULE_H1' : 'NONE'),
        cold_chain_required: Boolean(med.cold_chain_required),
        base_unit: med.base_unit || 'tablet',
        sale_unit: med.sale_unit || med.unit || 'strip',
        conversion_factor: Number(med.conversion_factor ?? 1.0),
        mrp: defaultMrp,
        selling_price: defaultMrp,
        total_available_stock: totalStock,
        nearest_expiry: nearestExpiry,
        matched_barcode: matchedBarcode || null,
        batches: batches.map((b) => ({
          id: b.id || b._local_id,
          batch_number: b.batch_number,
          expiry_date: b.expiry_date,
          quantity_remaining: Number(b.quantity_remaining || 0),
          purchase_price: Number(b.purchase_price || 0),
          mrp: Number(b.mrp || 0),
          rack_id: b.rack_id || null,
        })),
        match_rank: rank,
      });
    }

    results.sort((a, b) => {
      if (a.match_rank !== b.match_rank) return a.match_rank - b.match_rank;
      return b.total_available_stock - a.total_available_stock || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    });

    const finalResults = results.slice(0, limit);

    // ── 4. FIND GENERIC SUBSTITUTES ──────────────────────────────────────────
    const substitutes: POSSearchResult[] = [];
    const genericNames = finalResults.map((r) => r.generic_name).filter(Boolean) as string[];

    if (genericNames.length > 0) {
      const topGeneric = genericNames[0];
      const resultIds = new Set(finalResults.map((r) => r.id));
      const excludedIds = [...new Set(finalResults.flatMap((r) => [r.id, r._local_id]).filter(Boolean))];
      const excludePlaceholders = excludedIds.map(() => '?').join(',');
      const excludeClause = excludedIds.length > 0
        ? `AND (m.id IS NULL OR m.id NOT IN (${excludePlaceholders}))
           AND (m._local_id IS NULL OR m._local_id NOT IN (${excludePlaceholders}))`
        : '';

      const subRows = await dbQuery<any>(
        `SELECT m.* FROM medicines m
         WHERE LOWER(m.generic_name) = LOWER(?)
           AND ${medOrgClause}
           ${excludeClause}
           AND m.is_active = 1
           AND m._deleted = 0
         LIMIT 15`,
        [topGeneric, organizationId, organizationId, ...(excludedIds.length > 0 ? [...excludedIds, ...excludedIds] : [])],
      );

      const filteredSubRows = subRows.filter((row) => !resultIds.has(row.id || row._local_id)).slice(0, 15);
      const substituteBatches = await this.loadBatches(filteredSubRows, organizationId, storeId, todayStr);

      for (const row of filteredSubRows) {
        const batches = this.batchesFor(row, substituteBatches);
        const totalStock = batches.reduce((sum, b) => sum + Number(b.quantity_remaining || 0), 0);
        substitutes.push({
          id: row.id || row._local_id,
          _local_id: row._local_id || row.id,
          name: row.name,
          brand_name: row.brand_name || null,
          generic_name: row.generic_name || null,
          composition: row.composition || null,
          dosage_form: row.dosage_form || null,
          strength: row.strength || null,
          pack_size: row.pack_size || null,
          manufacturer: row.manufacturer || null,
          category: row.category || null,
          hsn_code: row.hsn_code || null,
          gst_rate: Number(row.gst_rate ?? 12),
          prescription_required: Boolean(row.prescription_required || row.is_schedule_h1),
          schedule_classification: row.schedule_classification || (row.is_schedule_h1 ? 'SCHEDULE_H1' : 'NONE'),
          cold_chain_required: Boolean(row.cold_chain_required),
          base_unit: row.base_unit || 'tablet',
          sale_unit: row.sale_unit || 'strip',
          conversion_factor: Number(row.conversion_factor ?? 1.0),
          mrp: batches.length > 0 ? Number(batches[0].mrp) : 0,
          selling_price: batches.length > 0 ? Number(batches[0].mrp) : 0,
          total_available_stock: totalStock,
          nearest_expiry: batches.length > 0 ? batches[0].expiry_date : null,
          batches: batches.map((b) => ({
            id: b.id || b._local_id,
            batch_number: b.batch_number,
            expiry_date: b.expiry_date,
            quantity_remaining: Number(b.quantity_remaining || 0),
            purchase_price: Number(b.purchase_price || 0),
            mrp: Number(b.mrp || 0),
          })),
          match_rank: 5,
        });
      }
    }

    return { results: finalResults, substitutes };
  }
}
