import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { validateV1Headers } from './middleware/requireV1Context';
import { getV1 } from './types';
import { seedFullPage } from './sync/syncService';

export const v1SeedRouter = Router();

v1SeedRouter.get('/full', requireAuth, validateV1Headers, async (req, res, next) => {
  try {
    const v1 = getV1(req);
    const rawPage = Number(req.query.page ?? 1);
    const rawLimit = Number(req.query.limit ?? 500);
    if (req.query.page !== undefined && (!Number.isInteger(rawPage) || rawPage < 1)) {
      return res.status(400).json({ error: 'page must be a positive integer' });
    }
    if (req.query.limit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1)) {
      return res.status(400).json({ error: 'limit must be a positive integer' });
    }
    const page = Math.max(1, rawPage || 1);
    const limit = Math.min(Math.max(1, rawLimit || 500), 1000);
    const data = await seedFullPage(v1.clinicId, page, limit);
    res.json(data);
  } catch (e) {
    next(e);
  }
});
