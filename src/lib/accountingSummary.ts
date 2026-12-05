import { queryRaw } from './postgresDb';
import { computeCogs } from './cogsQuery';
import { Money } from './money';

export interface AccountingSummaryResult {
  gross_revenue: number;
  total_returns: number;
  net_revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin_pct: number;
  total_expenses: number;
  net_profit: number;
  outstanding_receivable: number;
  outstanding_payable: number;
  net_cash_position: number;
  period: { from: string | null; to: string | null };
}

export async function buildAccountingSummary(
  clinicId: string,
  from?: string,
  to?: string,
): Promise<AccountingSummaryResult> {
  const salesConditions = ['deleted_at IS NULL', 'clinic_id = ?'];
  const expConditions = ['deleted_at IS NULL', 'clinic_id = ?'];
  const salesValues: unknown[] = [clinicId];
  const expValues: unknown[] = [clinicId];

  if (from) {
    salesConditions.push('created_at >= ?');
    salesValues.push(from);
    expConditions.push('expense_date >= ?');
    expValues.push(from);
  }
  if (to) {
    salesConditions.push('created_at <= ?');
    salesValues.push(to);
    expConditions.push('expense_date <= ?');
    expValues.push(to);
  }

  const [salesRows, cogsRaw, expRows, custRows, supRows] = await Promise.all([
    queryRaw<{ gross_revenue: number | string | null; total_returns: number | string | null }>(
      `SELECT
         COALESCE(SUM(CASE WHEN NOT COALESCE(is_return, false) THEN net_amount ELSE 0 END), 0) AS gross_revenue,
         COALESCE(SUM(CASE WHEN COALESCE(is_return, false) THEN ABS(net_amount) ELSE 0 END), 0) AS total_returns
       FROM sales WHERE ${salesConditions.join(' AND ')}`,
      salesValues,
    ),
    computeCogs(from, to, clinicId),
    queryRaw<{ total: number | string | null }>(
      `SELECT COALESCE(SUM(amount), 0) as total FROM expenses WHERE ${expConditions.join(' AND ')}`,
      expValues,
    ),
    queryRaw<{ total: number | string | null }>(
      `SELECT COALESCE(SUM(COALESCE(outstanding_balance, 0)), 0) as total
       FROM customers WHERE deleted_at IS NULL AND clinic_id = ?`,
      [clinicId],
    ),
    queryRaw<{ total: number | string | null }>(
      `SELECT COALESCE(SUM(COALESCE(outstanding_balance, 0)), 0) as total
       FROM suppliers WHERE deleted_at IS NULL AND clinic_id = ?`,
      [clinicId],
    ),
  ]);

  const gross_revenue = Money.round2(Number(salesRows[0]?.gross_revenue ?? 0));
  const total_returns = Money.round2(Number(salesRows[0]?.total_returns ?? 0));
  const net_revenue = Money.subtract(gross_revenue, total_returns);
  const cogs = Money.round2(cogsRaw);
  const gross_profit = Money.subtract(net_revenue, cogs);
  const gross_margin_pct = net_revenue > 0 ? Money.round2((gross_profit / net_revenue) * 100) : 0;

  const total_expenses = Money.round2(Number(expRows[0]?.total ?? 0));
  const net_profit = Money.subtract(gross_profit, total_expenses);

  const outstanding_receivable = Money.round2(Number(custRows[0]?.total ?? 0));
  const outstanding_payable = Money.round2(Number(supRows[0]?.total ?? 0));
  // Deduct uncollected credit receivables and supplier payables so credit sales aren't double-counted as cash
  const net_cash_position = Money.subtract(Money.subtract(net_profit, outstanding_receivable), outstanding_payable);

  return {
    gross_revenue,
    total_returns,
    net_revenue,
    cogs,
    gross_profit,
    gross_margin_pct,
    total_expenses,
    net_profit,
    outstanding_receivable,
    outstanding_payable,
    net_cash_position,
    period: { from: from ?? null, to: to ?? null },
  };
}

/** Mobile-friendly camelCase aliases on top of snake_case summary. */
export function toAccountingSummaryPayload(summary: AccountingSummaryResult) {
  return {
    ...summary,
    totalRevenue: summary.gross_revenue,
    totalReturns: summary.total_returns,
    netRevenue: summary.net_revenue,
    totalPurchases: summary.cogs,
    totalExpenses: summary.total_expenses,
    netProfit: summary.net_profit,
    receivables: summary.outstanding_receivable,
    payables: summary.outstanding_payable,
    cashInHand: summary.net_cash_position,
    grossProfit: summary.gross_profit,
    grossMarginPct: summary.gross_margin_pct,
  };
}
