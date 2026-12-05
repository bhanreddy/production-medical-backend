import type { SupabaseClient } from '@supabase/supabase-js';
import { dbQueryOne, isPostgresActive, withDbTransaction, dbExecute } from '../lib/repo';

export function amountPaiseForClinicPlan(
  plan: { price_monthly: number | string; price_annual: number | string },
  billingCycle: 'monthly' | 'annual'
): number {
  const inr =
    billingCycle === 'annual' ? Number(plan.price_annual) : Number(plan.price_monthly);
  return Math.round(inr * 100);
}

export function computeClinicBillingPeriodEndIso(billingCycle: string): { startIso: string; endIso: string } {
  const start = new Date();
  const end = new Date(start);
  if (billingCycle === 'annual') {
    end.setFullYear(end.getFullYear() + 1);
  } else {
    end.setMonth(end.getMonth() + 1);
  }
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

type ClinicSubRow = {
  id: string;
  clinic_id: string;
  plan_name: string;
  billing_cycle: string;
};

export async function finalizeClinicPhonePePayment(
  admin: SupabaseClient,
  row: ClinicSubRow,
  merchantOrderId: string,
  transactionId: string,
  providerOrderId: string | null,
  amountInr: number
): Promise<{ alreadyDone: boolean }> {
  const { startIso, endIso } = computeClinicBillingPeriodEndIso(row.billing_cycle);
  const paidAtIso = new Date().toISOString();

  // Prefer native atomic PostgreSQL transaction with conditional update + ON CONFLICT DO NOTHING
  if (isPostgresActive()) {
    return await withDbTransaction(async () => {
      const locked = await dbQueryOne<{ id: string; status: string }>(
        `SELECT id, status FROM clinic_subscriptions WHERE id = ? FOR UPDATE`,
        [row.id]
      );
      if (locked?.status === 'active') {
        return { alreadyDone: true };
      }

      const upd = await dbExecute(
        `UPDATE clinic_subscriptions
         SET status = 'active',
             current_period_start = ?,
             current_period_end = ?,
             payment_provider_order_id = ?
         WHERE id = ? AND status != 'active'`,
        [startIso, endIso, providerOrderId, row.id]
      );
      if (upd.changes === 0) {
        return { alreadyDone: true };
      }

      await dbExecute(
        `UPDATE clinics SET plan = ?, updated_at = ? WHERE id = ?`,
        [row.plan_name, paidAtIso, row.clinic_id]
      );

      await dbExecute(
        `INSERT INTO subscription_invoices (
          clinic_id, subscription_id, razorpay_invoice_id, razorpay_payment_id, amount, status, paid_at
        ) VALUES (?, ?, ?, ?, ?, 'paid', ?)
        ON CONFLICT (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL DO NOTHING`,
        [row.clinic_id, row.id, merchantOrderId, transactionId, amountInr, paidAtIso]
      );

      return { alreadyDone: false };
    });
  }

  // Supabase fallback (conditional update guard + unique error swallow on duplicate payment_id)
  const { data: updatedRows, error: updErr } = await admin
    .from('clinic_subscriptions')
    .update({
      status: 'active',
      current_period_start: startIso,
      current_period_end: endIso,
      payment_provider_order_id: providerOrderId,
    })
    .eq('id', row.id)
    .neq('status', 'active')
    .select('id');

  if (updErr) throw updErr;
  if (!updatedRows || updatedRows.length === 0) {
    return { alreadyDone: true };
  }

  const { error: clinicPlanErr } = await admin
    .from('clinics')
    .update({ plan: row.plan_name, updated_at: paidAtIso })
    .eq('id', row.clinic_id);
  if (clinicPlanErr) throw clinicPlanErr;

  const { error: invErr } = await admin.from('subscription_invoices').insert({
    clinic_id: row.clinic_id,
    subscription_id: row.id,
    razorpay_invoice_id: merchantOrderId,
    razorpay_payment_id: transactionId,
    amount: amountInr,
    status: 'paid',
    paid_at: paidAtIso,
  });
  if (invErr && (invErr as any).code !== '23505') throw invErr;

  return { alreadyDone: false };
}
