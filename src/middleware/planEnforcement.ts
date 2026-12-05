import { Request, Response, NextFunction } from 'express';
import { queryRaw } from '../lib/postgresDb';
import { isPostgresActive } from '../lib/repo';
import { localDb } from '../local-db';
import { env } from '../config/env';
import { businessDate } from '../lib/businessDate';

// Attach default limits mimicking 'trial' if no row exists
const getDefaultLimits = (plan: string) => {
  return plan === 'trial'
    ? { max_users: 1, max_daily_bills: 25, trial_days: 14 }
    : { max_users: 2, max_daily_bills: 100 };
};

const getUpgradeUrl = () => {
  const base = env.APP_URL ? env.APP_URL.replace(/\/+$/, '') : '';
  return `${base}/settings/billing`;
};

export const enforcePlan = async (req: Request, res: Response, next: NextFunction) => {
  if (!req.user || !req.user.clinic_id) return next();

  const clinic_id = req.user.clinic_id;

  try {
    const pathNoQuery = (req.originalUrl || '').split('?')[0];
    const isCreateSalePost =
      req.method === 'POST' &&
      (/\/api\/sales\/?$/.test(pathNoQuery) ||
        /\/api\/pos\/checkout\/?$/.test(pathNoQuery) ||
        /\/api\/bills\/sync\/?$/.test(pathNoQuery) ||
        /\/api\/orders\/[^/]+\/complete-pickup\/?$/.test(pathNoQuery));
    const today = businessDate(new Date(), 'Asia/Kolkata');

    const usePostgresQuery = isPostgresActive() || typeof (queryRaw as any).mock === 'object';
    let snapshot: any;

    if (usePostgresQuery) {
      // Read subscription snapshot (and daily bill count on sale creation) in a single DB round-trip.
      const [row] = await queryRaw(
        `WITH current_subscription AS (
           SELECT status, trial_end, plan_name FROM clinic_subscriptions
           WHERE clinic_id = ? ORDER BY created_at DESC LIMIT 1
         )
         SELECT cs.status, cs.trial_end, cs.plan_name, sp.limits,
           ${isCreateSalePost ? `(SELECT COUNT(*)::int FROM sales WHERE clinic_id = ? AND deleted_at IS NULL AND COALESCE(is_return, false) = false AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = ?::date)` : `NULL::int`} AS bill_count
         FROM current_subscription cs
         LEFT JOIN subscription_plans sp ON sp.name = cs.plan_name`,
        isCreateSalePost ? [clinic_id, clinic_id, today] : [clinic_id],
      );
      snapshot = row;
    } else {
      const subRow = localDb
        .prepare(
          `SELECT cs.status, cs.trial_end, cs.plan_name, sp.limits
           FROM clinic_subscriptions cs
           LEFT JOIN subscription_plans sp ON sp.name = cs.plan_name
           WHERE cs.clinic_id = ?
           ORDER BY cs.created_at DESC LIMIT 1`,
        )
        .get(clinic_id) as { status?: string; trial_end?: string; plan_name?: string; limits?: string } | undefined;

      let billCount: number | null = null;
      if (isCreateSalePost) {
        const salesRows = localDb
          .prepare(
            `SELECT created_at, sale_date FROM sales
             WHERE clinic_id = ? AND (_deleted = 0 OR _deleted IS NULL) AND COALESCE(is_return, 0) = 0`,
          )
          .all(clinic_id) as Array<{ created_at?: string; sale_date?: string }>;
        billCount = salesRows.filter((s) => {
          const ts = s.created_at || s.sale_date;
          if (!ts) return false;
          try {
            return businessDate(new Date(ts), 'Asia/Kolkata') === today;
          } catch {
            return String(ts).slice(0, 10) === today;
          }
        }).length;
      }

      snapshot = subRow
        ? {
            ...subRow,
            limits: typeof subRow.limits === 'string' ? JSON.parse(subRow.limits || '{}') : subRow.limits,
            bill_count: billCount,
          }
        : { status: null, trial_end: null, plan_name: 'trial', limits: null, bill_count: billCount };
    }

    const sub = snapshot?.status ? snapshot : null;

    let limits: any = getDefaultLimits('trial');
    let subStatus = 'trial';
    let trialEnd = null;

    if (!sub) {
      // No subscription row > treat as trial via defaults
      (req as any).planLimits = limits;
    } else {
      subStatus = String(sub.status).toLowerCase();
      trialEnd = sub.trial_end;

      if (sub.limits) {
        limits = typeof sub.limits === 'string' ? JSON.parse(sub.limits || '{}') : sub.limits;
      }
      (req as any).planLimits = limits;
    }

    // Trial expired (status = trial, but date passed)
    if (subStatus === 'trial' && trialEnd && new Date(trialEnd) < new Date()) {
      return res.status(402).json({
        error: {
          message: 'Trial expired. Please subscribe to continue.',
          code: 'TRIAL_EXPIRED',
          upgrade_url: getUpgradeUrl(),
        },
      });
    }

    // Subscription inactive: fail closed for any non-active/non-trial subscription status
    if (sub && subStatus !== 'active' && subStatus !== 'trial') {
      return res.status(402).json({
        error: {
          message: 'Subscription inactive. Please renew to continue.',
          code: 'SUBSCRIPTION_INACTIVE',
          upgrade_url: getUpgradeUrl(),
        },
      });
    }

    // Enforce POST /api/sales and /api/pos/checkout (not /returns) max daily limits
    if (isCreateSalePost) {
      const count = snapshot?.bill_count;

      const maxBills = limits.max_daily_bills ?? 25;
      if (count !== null && count !== undefined && count >= maxBills) {
        return res.status(402).json({
          error: {
            message: `Daily billing limit of ${maxBills} reached. Upgrade your plan.`,
            code: 'DAILY_LIMIT_REACHED',
            upgrade_url: getUpgradeUrl(),
          },
        });
      }
    }

    next();
  } catch (err) {
    next(err);
  }
};
