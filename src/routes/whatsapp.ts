import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { dbQuery } from '../lib/repo';
import { BackgroundJobService } from '../services/backgroundJobs';
import { AppError } from '../lib/appError';
import { validateUUID } from '../middleware/security';

export const whatsappRouter = Router();

const broadcastBodySchema = z.object({
  template_name: z.string().min(1),
  customer_filter: z.object({
    segment: z.enum(['all', 'high_value', 'at_risk', 'lost']),
    last_purchase_days: z.number().optional(),
  }),
  template_params: z.array(z.string()).default([]),
});

const broadcastLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 1,
  skipFailedRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const cid = (req as any).user?.clinic_id;
    return cid ? `broadcast:${cid}` : req.ip || 'unknown';
  },
  handler: (_req, res) => {
    res.status(429).json({
      error: {
        message: 'Maximum one broadcast per 24 hours per clinic.',
        code: 'BROADCAST_RATE_LIMIT',
      },
    });
  },
});

whatsappRouter.post(
  '/broadcast',
  requireAuth,
  requireRole('OWNER', 'STORE_MANAGER', 'ADMIN', 'SUPER_ADMIN'),
  broadcastLimiter,
  async (req, res, next) => {
    try {
      const clinicId = req.user?.clinic_id;
      if (!clinicId) throw new AppError(400, 'Clinic assignment is required');

      const parsed = broadcastBodySchema.parse(req.body);

      const subs = await dbQuery<{ plan_name?: string; status?: string; current_period_end?: string | null }>(
        `SELECT plan_name, status, current_period_end FROM clinic_subscriptions
         WHERE clinic_id = ? ORDER BY created_at DESC LIMIT 1`,
        [clinicId]
      );
      const currentSub = subs[0];
      const plan = currentSub?.plan_name || 'trial';
      const isActiveSub = currentSub?.status === 'active';
      const isWithinPeriod =
        !currentSub?.current_period_end || new Date(currentSub.current_period_end).getTime() >= Date.now();
      if (!currentSub || !isActiveSub || !isWithinPeriod || !['pro', 'custom'].includes(plan)) {
        throw new AppError(402, 'Bulk WhatsApp broadcast requires an active Pro plan.', 'PRO_PLAN_REQUIRED');
      }

      const now = new Date();
      let filterSql = `clinic_id = ? AND phone IS NOT NULL AND phone != '' AND _deleted = 0`;
      const args: any[] = [clinicId];

      if (parsed.customer_filter.segment === 'high_value') {
        filterSql += ` AND importance_score >= 80`;
      } else if (parsed.customer_filter.segment === 'at_risk') {
        const from = new Date(now);
        from.setDate(from.getDate() - 60);
        const to = new Date(now);
        to.setDate(to.getDate() - 31);
        filterSql += ` AND last_purchase_date >= ? AND last_purchase_date <= ?`;
        args.push(from.toISOString().split('T')[0], to.toISOString().split('T')[0]);
      } else if (parsed.customer_filter.segment === 'lost') {
        const cut = new Date(now);
        cut.setDate(cut.getDate() - 61);
        filterSql += ` AND (last_purchase_date < ? OR last_purchase_date IS NULL)`;
        args.push(cut.toISOString().split('T')[0]);
      }

      const customers = await dbQuery<{ phone: string; name?: string }>(
        `SELECT phone, name FROM customers WHERE ${filterSql}`,
        args
      );
      const recipients = customers.filter((c) => Boolean(c.phone));

      const job = await BackgroundJobService.enqueue({
        clinicId,
        jobType: 'WHATSAPP_BROADCAST',
        createdBy: req.user!.id,
        payload: {
          clinicId,
          userId: req.user!.id,
          templateName: parsed.template_name,
          templateParams: parsed.template_params,
          recipients,
        },
      });

      const minutes = Math.ceil((recipients.length / 10) * (1000 / 60000)) || 1;
      res.status(202).json({
        job_id: job.id,
        status: job.status,
        queued: recipients.length,
        estimated_completion_minutes: minutes,
      });
    } catch (err) {
      next(err);
    }
  }
);

whatsappRouter.get(
  '/jobs/:id',
  requireAuth,
  requireRole('OWNER', 'STORE_MANAGER', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res, next) => {
    try {
      const clinicId = req.user?.clinic_id;
      if (!clinicId) throw new AppError(400, 'Clinic assignment is required');
      if (!validateUUID(req.params.id)) {
        throw new AppError(400, 'Invalid job ID', 'INVALID_ID');
      }
      const job = await BackgroundJobService.getJobForClinic(req.params.id, clinicId);
      res.json({ data: job });
    } catch (err) {
      next(err);
    }
  }
);
