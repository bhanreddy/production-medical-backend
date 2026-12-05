import { v4 as uuidv4 } from 'uuid';
import { DocumentType } from '../domain/units';
import { dbExecute, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';
import { businessDate } from '../lib/businessDate';

export interface GenerateDocNumberOptions {
  organizationId: string;
  storeId?: string | null;
  documentType: DocumentType;
  financialYearId?: string | null;
  date?: Date;
  customPrefix?: string;
}

export class DocumentNumberingService {
  /**
   * Derive Indian Financial Year code (e.g., "26-27" for FY 2026-2027) in store timezone.
   */
  static getFinancialYearCode(date: Date = new Date()): string {
    const istDate = businessDate(date, 'Asia/Kolkata');
    const [yearStr, monthStr] = istDate.split('-');
    const year = Number(yearStr);
    const month = Number(monthStr); // 1-12
    const startYear = month >= 4 ? year : year - 1;
    const endYear = startYear + 1;
    return `${String(startYear).slice(-2)}-${String(endYear).slice(-2)}`;
  }

  static getDefaultPrefix(documentType: DocumentType, storeCode: string = 'MAIN'): string {
    const code = storeCode.toUpperCase();
    switch (documentType) {
      case 'SALE_INVOICE':
        return `${code}/INV`;
      case 'SALE_RETURN':
        return `${code}/RET`;
      case 'PURCHASE':
        return `${code}/PUR`;
      case 'PURCHASE_RETURN':
        return `${code}/PRET`;
      case 'PURCHASE_ORDER':
        return `${code}/PO`;
      case 'PURCHASE_REQUISITION':
        return `${code}/REQ`;
      case 'PURCHASE_QUOTATION':
        return `${code}/QTN`;
      case 'PURCHASE_INVOICE':
        return `${code}/PINV`;
      case 'GRN':
        return `${code}/GRN`;
      case 'SUPPLIER_PAYMENT':
        return `${code}/PAY`;
      case 'TRANSFER':
        return `${code}/TRF`;
      case 'STOCK_ADJUSTMENT':
        return `${code}/ADJ`;
      case 'CREDIT_NOTE':
        return `${code}/CN`;
      case 'DEBIT_NOTE':
        return `${code}/DN`;
      case 'DELIVERY_ORDER':
        return `${code}/DO`;
      case 'ORDER':
        return `${code}/ORD`;
      default:
        return `${code}/DOC`;
    }
  }

  /**
   * Generates the next sequential document number atomically using row locking.
   */
  static async generate(options: GenerateDocNumberOptions): Promise<string> {
    const {
      organizationId,
      storeId = null,
      documentType,
      financialYearId = null,
      date = new Date(),
      customPrefix,
    } = options;

    const fyCode = this.getFinancialYearCode(date);
    const nowIso = new Date().toISOString();

    let storeCode = 'MAIN';
    if (storeId) {
      const storeRow = await dbQueryOne<{ store_code?: string }>(
        'SELECT store_code FROM stores WHERE (id = ? OR _local_id = ?) LIMIT 1',
        [storeId, storeId],
      );
      if (storeRow?.store_code) {
        storeCode = storeRow.store_code;
      }
    }

    const defaultPrefix = customPrefix || this.getDefaultPrefix(documentType, storeCode);

    const findSeqSql = (hasStore: boolean, hasFy: boolean) => `
      SELECT * FROM document_sequences
      WHERE organization_id = ?
        AND ${hasStore ? 'store_id = ?' : 'store_id IS NULL'}
        AND document_type = ?
        AND ${hasFy ? 'financial_year_id = ?' : 'financial_year_id IS NULL'}
        AND _deleted = 0
      LIMIT 1 FOR UPDATE
    `;

    const findParams: unknown[] = [organizationId];
    if (storeId) findParams.push(storeId);
    findParams.push(documentType);
    if (financialYearId) findParams.push(financialYearId);

    const result = await withDbTransaction(async () => {
      let seqRow = await dbQueryOne<any>(findSeqSql(Boolean(storeId), Boolean(financialYearId)), findParams);

      if (!seqRow) {
        const newSeqId = uuidv4();
        const insertSql = isPostgresActive()
          ? `INSERT INTO document_sequences (
               id, _local_id, organization_id, store_id, document_type, financial_year_id,
               prefix, suffix, padding, current_sequence, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 4, 0, ?, ?)
             ON CONFLICT DO NOTHING`
          : `INSERT OR IGNORE INTO document_sequences (
               id, _local_id, organization_id, store_id, document_type, financial_year_id,
               prefix, suffix, padding, current_sequence, created_at, updated_at, _updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, '', 4, 0, ?, ?, ?)`;

        const insertParams = isPostgresActive()
          ? [newSeqId, newSeqId, organizationId, storeId, documentType, financialYearId, defaultPrefix, nowIso, nowIso]
          : [newSeqId, newSeqId, organizationId, storeId, documentType, financialYearId, defaultPrefix, nowIso, nowIso, nowIso];

        try {
          await dbExecute(insertSql, insertParams);
        } catch (err: any) {
          if (err?.code !== '23505') throw err;
        }
        seqRow = await dbQueryOne<any>(findSeqSql(Boolean(storeId), Boolean(financialYearId)), findParams);
      }

      if (!seqRow) {
        throw new Error(`Failed to resolve document sequence for ${documentType}`);
      }

      const newSeq = Number(seqRow.current_sequence || 0) + 1;
      await dbExecute(
        isPostgresActive()
          ? 'UPDATE document_sequences SET current_sequence = ?, updated_at = ? WHERE id = ?'
          : 'UPDATE document_sequences SET current_sequence = ?, updated_at = ?, _updated_at = ? WHERE _local_id = ? OR id = ?',
        isPostgresActive()
          ? [newSeq, nowIso, seqRow.id]
          : [newSeq, nowIso, nowIso, seqRow._local_id, seqRow.id],
      );

      return {
        prefix: seqRow.prefix || defaultPrefix,
        suffix: seqRow.suffix || '',
        padding: Number(seqRow.padding || 4),
        sequence: newSeq,
      };
    });

    const paddedSeq = String(result.sequence).padStart(result.padding, '0');
    if (result.prefix.includes('/')) {
      return `${result.prefix}/${fyCode}/${paddedSeq}${result.suffix}`;
    }
    return `${result.prefix}-${fyCode}-${paddedSeq}${result.suffix}`;
  }
}
