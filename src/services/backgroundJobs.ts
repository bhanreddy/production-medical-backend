import { v4 as uuidv4 } from 'uuid';
import { dbExecute, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';
import { AppError } from '../lib/appError';
import { logger } from '../lib/logger';
import { sendWhatsAppMessage } from './whatsapp';
import { auditLog } from './auditLog';

export type BackgroundJobHandler = (job: {
  id: string;
  organization_id: string | null;
  clinic_id: string | null;
  payload: Record<string, any>;
  created_by: string | null;
}) => Promise<Record<string, any>>;

const handlers = new Map<string, BackgroundJobHandler>();

export function registerJobHandler(jobType: string, handler: BackgroundJobHandler): void {
  handlers.set(jobType, handler);
}

registerJobHandler('WHATSAPP_BROADCAST', async (job) => {
  const { clinicId, userId, templateName, templateParams, recipients } = job.payload as {
    clinicId: string;
    userId: string;
    templateName: string;
    templateParams: string[];
    recipients: Array<{ phone: string; name?: string | null }>;
  };

  const batchSize = 10;
  let sent = 0;
  let failed = 0;

  for (let i = 0; i < recipients.length; i += batchSize) {
    const chunk = recipients.slice(i, i + batchSize);
    const results = await Promise.all(
      chunk.map((c) =>
        sendWhatsAppMessage({
          phoneNumber: String(c.phone),
          templateName,
          templateParams: templateParams.length ? templateParams : [c.name || 'Customer'],
        })
      )
    );
    for (const ok of results) {
      if (ok) sent++;
      else failed++;
    }
    if (i + batchSize < recipients.length) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  try {
    await dbExecute(
      `INSERT INTO whatsapp_broadcast_log (clinic_id, template_name, recipient_count)
       VALUES (?, ?, ?)`,
      [clinicId, templateName, sent]
    );
  } catch (err) {
    logger.warn('Failed to write whatsapp_broadcast_log', { err: err instanceof Error ? err.message : String(err) });
  }

  await auditLog({
    clinicId,
    userId,
    action: 'WHATSAPP_BROADCAST',
    table: 'customers',
    newData: { template: templateName, sent, failed, jobId: job.id },
  });

  return { total: recipients.length, sent, failed };
});

export class BackgroundJobService {
  private static timer: NodeJS.Timeout | null = null;
  private static processing = false;

  static async enqueue(params: {
    organizationId?: string | null;
    clinicId: string;
    jobType: string;
    payload: Record<string, any>;
    createdBy?: string | null;
    maxAttempts?: number;
  }): Promise<{ id: string; status: string; created_at: string }> {
    const id = uuidv4();
    const nowIso = new Date().toISOString();
    const payloadJson = JSON.stringify(params.payload || {});

    await dbExecute(
      isPostgresActive()
        ? `INSERT INTO background_jobs (id, organization_id, clinic_id, job_type, payload, status, attempts, max_attempts, run_after, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?::jsonb, 'PENDING', 0, ?, ?, ?, ?, ?)`
        : `INSERT INTO background_jobs (id, _local_id, organization_id, clinic_id, job_type, payload, status, attempts, max_attempts, run_after, created_by, created_at, updated_at, _updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, ?, ?)`,
      isPostgresActive()
        ? [id, params.organizationId || null, params.clinicId, params.jobType, payloadJson, params.maxAttempts ?? 3, nowIso, params.createdBy || null, nowIso, nowIso]
        : [id, id, params.organizationId || null, params.clinicId, params.jobType, payloadJson, params.maxAttempts ?? 3, nowIso, params.createdBy || null, nowIso, nowIso, nowIso]
    );

    if (process.env.NODE_ENV !== 'test') {
      queueMicrotask(() => {
        void this.processNext().catch((err) => logger.warn('Background job wakeup error', { message: err?.message }));
      });
    }

    return { id, status: 'PENDING', created_at: nowIso };
  }

  static async getJobForClinic(jobId: string, clinicId: string) {
    const row = await dbQueryOne<any>(
      `SELECT id, organization_id, clinic_id, job_type, status, attempts, max_attempts, last_error, result, created_at, updated_at, completed_at
       FROM background_jobs
       WHERE id = ? AND clinic_id = ? LIMIT 1`,
      [jobId, clinicId]
    );
    if (!row) throw new AppError(404, 'Background job not found');
    return {
      ...row,
      result: typeof row.result === 'string' ? JSON.parse(row.result) : row.result,
    };
  }

  static async processNext(): Promise<boolean> {
    if (this.processing) return false;
    this.processing = true;
    try {
      const nowIso = new Date().toISOString();
      const staleCutoffIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      // Recover stale RUNNING leases abandoned by worker crashes or container restarts
      try {
        await dbExecute(
          `UPDATE background_jobs
           SET status = CASE WHEN attempts < max_attempts THEN 'PENDING' ELSE 'FAILED' END,
               last_error = COALESCE(last_error, 'Recovered stale RUNNING lease after worker interruption'),
               completed_at = CASE WHEN attempts >= max_attempts THEN ? ELSE completed_at END,
               updated_at = ?
           WHERE status = 'RUNNING' AND updated_at <= ?`,
          [nowIso, nowIso, staleCutoffIso]
        );
      } catch (err) {
        logger.warn('Failed to sweep stale background job leases', {
          message: err instanceof Error ? err.message : String(err),
        });
      }

      const job = await withDbTransaction(async () => {
        const nextRow = await dbQueryOne<any>(
          `SELECT * FROM background_jobs
           WHERE status = 'PENDING' AND run_after <= ?
           ORDER BY created_at ASC
           LIMIT 1${isPostgresActive() ? ' FOR UPDATE SKIP LOCKED' : ''}`,
          [nowIso]
        );
        if (!nextRow) return null;

        await dbExecute(
          isPostgresActive()
            ? `UPDATE background_jobs SET status = 'RUNNING', attempts = attempts + 1, updated_at = ? WHERE id = ?`
            : `UPDATE background_jobs SET status = 'RUNNING', attempts = attempts + 1, updated_at = ?, _updated_at = ? WHERE id = ?`,
          isPostgresActive() ? [nowIso, nextRow.id] : [nowIso, nowIso, nextRow.id]
        );
        return nextRow;
      });

      if (!job) return false;

      const handler = handlers.get(job.job_type);
      const parsedPayload = typeof job.payload === 'string' ? JSON.parse(job.payload || '{}') : (job.payload || {});
      const finishedAt = new Date().toISOString();

      if (!handler) {
        await dbExecute(
          `UPDATE background_jobs SET status = 'FAILED', last_error = ?, updated_at = ?, completed_at = ? WHERE id = ?`,
          [`No registered handler for job_type: ${job.job_type}`, finishedAt, finishedAt, job.id]
        );
        return true;
      }

      try {
        const result = await handler({
          id: job.id,
          organization_id: job.organization_id || null,
          clinic_id: job.clinic_id || null,
          payload: parsedPayload,
          created_by: job.created_by || null,
        });
        await dbExecute(
          isPostgresActive()
            ? `UPDATE background_jobs SET status = 'COMPLETED', result = ?::jsonb, last_error = NULL, updated_at = ?, completed_at = ? WHERE id = ?`
            : `UPDATE background_jobs SET status = 'COMPLETED', result = ?, last_error = NULL, updated_at = ?, _updated_at = ?, completed_at = ? WHERE id = ?`,
          isPostgresActive()
            ? [JSON.stringify(result), finishedAt, finishedAt, job.id]
            : [JSON.stringify(result), finishedAt, finishedAt, finishedAt, job.id]
        );
      } catch (err: any) {
        const nextAttempts = Number(job.attempts || 0) + 1;
        const maxAttempts = Number(job.max_attempts || 3);
        const shouldRetry = nextAttempts < maxAttempts;
        const backoffIso = new Date(Date.now() + nextAttempts * 15000).toISOString();
        await dbExecute(
          `UPDATE background_jobs SET status = ?, last_error = ?, run_after = ?, updated_at = ?, completed_at = ? WHERE id = ?`,
          [
            shouldRetry ? 'PENDING' : 'FAILED',
            err instanceof Error ? err.message : String(err),
            shouldRetry ? backoffIso : job.run_after,
            finishedAt,
            shouldRetry ? null : finishedAt,
            job.id,
          ]
        );
      }
      return true;
    } finally {
      this.processing = false;
    }
  }

  static startWorker(intervalMs = 5000): void {
    if (this.timer || process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => {
      void this.processNext().catch((err) => logger.warn('Background worker poll error', { message: err?.message }));
    }, intervalMs);
    this.timer.unref?.();
  }

  static async stopWorker(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const deadline = Date.now() + 5000;
    while (this.processing && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
