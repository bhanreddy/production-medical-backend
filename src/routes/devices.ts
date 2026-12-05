import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { dbExecute, dbMutate, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';

export const devicesRouter = Router();

const registerDeviceSchema = z.object({
  expo_push_token: z.string().trim().min(1).max(512),
  platform: z.string().trim().min(1).max(32).transform((v) => v.toLowerCase()),
});

const unregisterDeviceSchema = z.object({
  expo_push_token: z.string().trim().min(1).max(512),
});

devicesRouter.post('/register', requireAuth, async (req: any, res, next) => {
  try {
    if (!req.user?.clinic_id) {
      return res.status(400).json({ error: 'Clinic context is required' });
    }
    const parsed = registerDeviceSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Missing token or platform', details: parsed.error.issues });
    }
    const tokenStr = parsed.data.expo_push_token;
    const platformStr = parsed.data.platform;
    const deterministicLocalId = `${req.user.id}:${tokenStr}`;
    const nowIso = new Date().toISOString();

    await withDbTransaction(async () => {
      const existing = await dbQueryOne<any>(
        `SELECT * FROM device_tokens
         WHERE (user_id = ? AND expo_push_token = ?) OR _local_id = ?
         LIMIT 1`,
        [req.user.id, tokenStr, deterministicLocalId]
      );

      if (existing) {
        await dbExecute(
          isPostgresActive()
            ? `UPDATE device_tokens
               SET clinic_id = ?, platform = ?, _local_id = ?, is_active = true, updated_at = ?
               WHERE id = ?`
            : `UPDATE device_tokens
               SET clinic_id = ?, platform = ?, _local_id = ?, is_active = 1, _deleted = 0, updated_at = ?, _updated_at = ?
               WHERE id = ? OR _local_id = ?`,
          isPostgresActive()
            ? [req.user.clinic_id, platformStr, deterministicLocalId, nowIso, existing.id]
            : [
                req.user.clinic_id,
                platformStr,
                deterministicLocalId,
                nowIso,
                nowIso,
                existing.id || deterministicLocalId,
                existing._local_id || deterministicLocalId,
              ]
        );
      } else {
        await dbMutate({
          table: 'device_tokens',
          operation: 'INSERT',
          data: {
            id: uuidv4(),
            _local_id: deterministicLocalId,
            clinic_id: req.user.clinic_id,
            user_id: req.user.id,
            expo_push_token: tokenStr,
            platform: platformStr,
            is_active: isPostgresActive() ? true : 1,
            updated_at: nowIso,
          },
        });
      }
    });

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

devicesRouter.delete('/unregister', requireAuth, async (req: any, res, next) => {
  try {
    const parsed = unregisterDeviceSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Missing token', details: parsed.error.issues });
    }

    const tokenStr = parsed.data.expo_push_token;
    const deterministicLocalId = `${req.user.id}:${tokenStr}`;
    const nowIso = new Date().toISOString();

    await dbExecute(
      isPostgresActive()
        ? `UPDATE device_tokens
           SET is_active = false, updated_at = ?
           WHERE user_id = ? AND (expo_push_token = ? OR _local_id = ?)`
        : `UPDATE device_tokens
           SET is_active = 0, _deleted = 1, updated_at = ?, _updated_at = ?
           WHERE user_id = ? AND (expo_push_token = ? OR _local_id = ?)`,
      isPostgresActive()
        ? [nowIso, req.user.id, tokenStr, deterministicLocalId]
        : [nowIso, nowIso, req.user.id, tokenStr, deterministicLocalId]
    );

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});
