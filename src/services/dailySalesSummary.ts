import { queryRaw } from '../lib/postgresDb';
import { supabaseAdmin } from '../config/supabase';
import { Money } from '../lib/money';
import { logger } from '../lib/logger';

export interface DailySalesSummaryRow {
  clinic_id: string;
  sale_day: string;
  bill_count: number;
  revenue: number;
  gst_total: number;
  avg_basket: number;
  unique_customers: number;
}

/**
 * Enterprise Pharmacy POS — Daily Sales Summary Service
 * ─────────────────────────────────────────────────────────────────────────────
 * Refreshes the materialized view `daily_sales_summary` and provides fast,
 * indexed retrieval of pre-aggregated revenue metrics with safe real-time fallback.
 */
export const DailySalesSummaryService = {
  /**
   * Triggers background refresh of daily_sales_summary materialized view in PostgreSQL.
   */
  async refresh(): Promise<boolean> {
    try {
      await queryRaw('SELECT refresh_daily_sales_summary()');
      return true;
    } catch (err) {
      try {
        await queryRaw('REFRESH MATERIALIZED VIEW daily_sales_summary');
        return true;
      } catch (innerErr) {
        logger.warn('daily_sales_summary refresh fallback', { message: innerErr instanceof Error ? innerErr.message : String(innerErr) });
        return false;
      }
    }
  },

  /**
   * Query daily sales metrics for a clinic over a date range.
   * Tries the materialized view first; if empty or unpopulated, computes live from `sales`.
   */
  async getSummary(clinicId: string, fromDate?: string, toDate?: string): Promise<DailySalesSummaryRow[]> {
    try {
      const conditions = ['clinic_id = ?'];
      const params: any[] = [clinicId];

      if (fromDate) {
        conditions.push('sale_day >= ?::date');
        params.push(fromDate);
      }
      if (toDate) {
        conditions.push('sale_day <= ?::date');
        params.push(toDate);
      }

      const rows = await queryRaw<any>(
        `SELECT clinic_id, sale_day::text as sale_day, bill_count::int, revenue::numeric as revenue,
                gst_total::numeric as gst_total, avg_basket::numeric as avg_basket, unique_customers::int
         FROM daily_sales_summary
         WHERE ${conditions.join(' AND ')}
         ORDER BY sale_day ASC`,
        params
      );

      if (rows && rows.length > 0) {
        return rows.map(r => ({
          clinic_id: r.clinic_id,
          sale_day: r.sale_day,
          bill_count: Number(r.bill_count || 0),
          revenue: Money.round2(r.revenue || 0),
          gst_total: Money.round2(r.gst_total || 0),
          avg_basket: Money.round2(r.avg_basket || 0),
          unique_customers: Number(r.unique_customers || 0),
        }));
      }
    } catch (err) {
      // Fall through to direct query fallback
    }

    // Direct aggregation fallback from sales table (Asia/Kolkata local date & net returns)
    const liveConditions = ['clinic_id = ?', 'deleted_at IS NULL'];
    const liveParams: any[] = [clinicId];

    if (fromDate) {
      liveConditions.push("(COALESCE(sale_date, created_at) AT TIME ZONE 'Asia/Kolkata')::date >= ?::date");
      liveParams.push(fromDate);
    }
    if (toDate) {
      liveConditions.push("(COALESCE(sale_date, created_at) AT TIME ZONE 'Asia/Kolkata')::date <= ?::date");
      liveParams.push(toDate);
    }

    const liveRows = await queryRaw<any>(
      `SELECT clinic_id,
              ((COALESCE(sale_date, created_at) AT TIME ZONE 'Asia/Kolkata')::date)::text AS sale_day,
              COUNT(*) FILTER (WHERE COALESCE(is_return, false) = false)::int AS bill_count,
              COALESCE(SUM(CASE WHEN COALESCE(is_return, false) THEN -ABS(net_amount) ELSE net_amount END), 0)::numeric AS revenue,
              COALESCE(SUM(CASE WHEN COALESCE(is_return, false) THEN -ABS(gst_amount) ELSE gst_amount END), 0)::numeric AS gst_total,
              COALESCE(AVG(CASE WHEN COALESCE(is_return, false) = false THEN net_amount END), 0)::numeric AS avg_basket,
              COUNT(DISTINCT customer_id) FILTER (WHERE COALESCE(is_return, false) = false)::int AS unique_customers
       FROM sales
       WHERE ${liveConditions.join(' AND ')}
       GROUP BY clinic_id, ((COALESCE(sale_date, created_at) AT TIME ZONE 'Asia/Kolkata')::date)
       ORDER BY sale_day ASC`,
      liveParams
    );

    return (liveRows || []).map(r => ({
      clinic_id: r.clinic_id,
      sale_day: r.sale_day,
      bill_count: Number(r.bill_count || 0),
      revenue: Money.round2(r.revenue || 0),
      gst_total: Money.round2(r.gst_total || 0),
      avg_basket: Money.round2(r.avg_basket || 0),
      unique_customers: Number(r.unique_customers || 0),
    }));
  }
};
