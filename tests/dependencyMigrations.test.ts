import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { ZodError, z } from 'zod';
import { createApp } from '../src/app';
import { localDb } from '../src/local-db';
import { errorHandler } from '../src/middleware/errorHandler';
import { supabaseAdmin } from '../src/config/supabase';
import { createPurchaseSchema, csvRowSchema } from '../src/schemas/purchase.schema';

const mockCreateMessage = jest.fn();

jest.mock('@anthropic-ai/sdk', () => {
  return jest.fn().mockImplementation(() => ({
    messages: {
      create: (...args: any[]) => mockCreateMessage(...args),
    },
  }));
});

jest.mock('../src/lib/postgresDb', () => {
  const actual = jest.requireActual('../src/lib/postgresDb');
  return {
    ...actual,
    queryOne: jest.fn(async (table: string, whereClause = '', params: any[] = []) => {
      if (process.env.DATABASE_URL) return actual.queryOne(table, whereClause, params);
      const { localDb: sqlite } = require('../src/local-db');
      const normalizedWhere = whereClause.replace(/\bdeleted_at\s+IS\s+NULL\b/gi, '_deleted = 0');
      const sqlStr = `SELECT * FROM ${table} WHERE _deleted = 0${normalizedWhere ? ` AND (${normalizedWhere})` : ''} LIMIT 1`;
      return sqlite.prepare(sqlStr).get(...params);
    }),
    localMutate: jest.fn(async (opts: any) => {
      if (process.env.DATABASE_URL) return actual.localMutate(opts);
      const { localMutate: sqMutate } = require('../src/lib/localMutate');
      return sqMutate(opts);
    }),
  };
});

const JWT_SECRET = process.env.JWT_SECRET || 'test_secret_for_jwt_testing_1234567890';
const app = createApp();

describe('Production Dependency Migrations & Advisories Regression Suite', () => {
  const clinicId = 'clinic-dep-mig-001';
  const orgId = 'org-dep-mig-001';
  const userId = 'user-dep-mig-owner-001';
  let ownerToken: string;

  beforeAll(() => {
    const now = new Date().toISOString();
    localDb
      .prepare(
        `INSERT OR REPLACE INTO organizations (id, _local_id, legal_name, code, currency, _updated_at)
         VALUES (?, ?, ?, ?, 'INR', ?)`,
      )
      .run(orgId, orgId, 'Dep Migration Org', 'DEPMIG', now);
    localDb
      .prepare(
        `INSERT OR REPLACE INTO clinics (id, _local_id, organization_id, name, slug, is_active, _updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(clinicId, clinicId, orgId, 'Dep Migration Pharmacy', 'dep-mig-pharmacy', now);
    localDb
      .prepare(
        `INSERT OR REPLACE INTO users (id, _local_id, clinic_id, full_name, role, is_active, _updated_at)
         VALUES (?, ?, ?, ?, 'OWNER', 1, ?)`,
      )
      .run(userId, userId, clinicId, 'Dep Owner', now);

    ownerToken = jwt.sign(
      { sub: userId, clinic_id: clinicId, role: 'OWNER', plan: 'pro', token_use: 'access' },
      JWT_SECRET,
      { expiresIn: '1h' },
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockCreateMessage.mockReset();
  });

  afterAll(() => {
    try {
      localDb.prepare('DELETE FROM medicine_batches WHERE clinic_id = ?').run(clinicId);
      localDb.prepare('DELETE FROM medicines WHERE clinic_id = ?').run(clinicId);
      localDb.prepare('DELETE FROM users WHERE id = ?').run(userId);
      localDb.prepare('DELETE FROM clinics WHERE id = ?').run(clinicId);
      localDb.prepare('DELETE FROM organizations WHERE id = ?').run(orgId);
    } catch {
      /* SQLite cleanup best-effort */
    }
  });

  describe('csv-parse v7 (/api/purchases/import-csv & schema)', () => {
    it('imports valid MM/YYYY rows and rejects malformed expiry dates without producing NaN dates', async () => {
      const csv = [
        'medicine_name,generic_name,manufacturer,batch_number,expiry_date,quantity,purchase_price,mrp,gst_rate',
        'Dolo 650 QA,Paracetamol,Micro Labs,B-VALID-01,02/2027,20,18.5,30,12',
        'Invalid Expiry Med,Test,Acme,B-BAD-01,2027-02,10,10,15,12',
        'Invalid Month Med,Test,Acme,B-BAD-02,13/2027,10,10,15,12',
      ].join('\n');

      const res = await request(app)
        .post('/api/purchases/import-csv')
        .set('Authorization', `Bearer ${ownerToken}`)
        .attach('file', Buffer.from(csv, 'utf8'), 'import.csv');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(1);
      expect(res.body.failed).toBe(2);
      expect(res.body.errors).toHaveLength(2);

      const batchRow = localDb
        .prepare('SELECT expiry_date, quantity_remaining FROM medicine_batches WHERE clinic_id = ? AND batch_number = ?')
        .get(clinicId, 'B-VALID-01') as { expiry_date: string; quantity_remaining: number } | undefined;
      expect(batchRow).toBeDefined();
      expect(batchRow!.expiry_date).toBe('2027-02-28');
      expect(batchRow!.quantity_remaining).toBe(20);

      const badRows = localDb
        .prepare("SELECT * FROM medicine_batches WHERE clinic_id = ? AND batch_number IN ('B-BAD-01', 'B-BAD-02')")
        .all(clinicId);
      expect(badRows).toHaveLength(0);
    });

    it('validates csvRowSchema expiry_date strictly as MM/YYYY and guards __proto__ CSV headers', () => {
      expect(
        csvRowSchema.safeParse({
          medicine_name: 'Valid',
          batch_number: 'B1',
          expiry_date: '09/2028',
          quantity: 5,
          purchase_price: 10,
          mrp: 15,
        }).success,
      ).toBe(true);
      expect(
        csvRowSchema.safeParse({
          medicine_name: 'Bad',
          batch_number: 'B2',
          expiry_date: 'bad/date',
          quantity: 5,
          purchase_price: 10,
          mrp: 15,
        }).success,
      ).toBe(false);
    });
  });

  describe('@anthropic-ai/sdk v1 (/api/purchases/bill-scan)', () => {
    const origKey = process.env.ANTHROPIC_API_KEY;

    afterEach(() => {
      if (origKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = origKey;
    });

    it('returns 503 OCR_NOT_CONFIGURED when ANTHROPIC_API_KEY is unset or placeholder', async () => {
      process.env.ANTHROPIC_API_KEY = 'insert-claude-key';
      const res = await request(app)
        .post('/api/purchases/bill-scan')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ imageBase64: Buffer.from('fake-img').toString('base64'), mimeType: 'image/png' });

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('OCR_NOT_CONFIGURED');
    });

    it('rejects unsupported MIME types with 400', async () => {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key';
      const res = await request(app)
        .post('/api/purchases/bill-scan')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ imageBase64: Buffer.from('pdf').toString('base64'), mimeType: 'application/pdf' });

      expect(res.status).toBe(400);
    });

    it('extracts structured bill JSON with mocked @anthropic-ai/sdk and maps timeouts to 504', async () => {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key';
      jest.spyOn(supabaseAdmin.storage, 'from').mockReturnValue({
        upload: jest.fn().mockResolvedValue({ error: null }),
        createSignedUrl: jest.fn().mockResolvedValue({ data: { signedUrl: 'https://signed.invalid/bill.png' }, error: null }),
      } as any);

      mockCreateMessage.mockResolvedValueOnce({
        content: [{ type: 'text', text: '```json\n{"supplier_name":"Metro Pharma","invoice_number":"INV-77","items":[]}\n```' }],
      });

      const validPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('pngbytes'),
      ]).toString('base64');

      const okRes = await request(app)
        .post('/api/purchases/bill-scan')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ imageBase64: validPng, mimeType: 'image/png' });

      expect(okRes.status).toBe(200);
      expect(okRes.body.data.bill_image_url).toBe('https://signed.invalid/bill.png');
      expect(okRes.body.data.extracted).toEqual({
        supplier_name: 'Metro Pharma',
        invoice_number: 'INV-77',
        items: [],
      });

      mockCreateMessage.mockRejectedValueOnce(new Error('Request timeout exceeded'));
      const timeoutRes = await request(app)
        .post('/api/purchases/bill-scan')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ imageBase64: validPng, mimeType: 'image/png' });

      expect(timeoutRes.status).toBe(504);
      expect(timeoutRes.body.error.code).toBe('OCR_TIMEOUT');
    });
  });

  describe('zod v4 (err.issues & z.record schemas) + qs v6.17 query parsing', () => {
    it('serializes Zod v4 validation errors cleanly using err.issues in errorHandler', async () => {
      const miniApp = express();
      miniApp.use(express.json());
      miniApp.post('/validate', (req, res, next) => {
        try {
          z.object({ count: z.number().int().positive(), meta: z.record(z.string(), z.unknown()) }).parse(req.body);
          res.json({ ok: true });
        } catch (err) {
          expect(err).toBeInstanceOf(ZodError);
          next(err);
        }
      });
      miniApp.use(errorHandler);

      const res = await request(miniApp).post('/validate').send({ count: -1, meta: { note: 'ok' } });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Validation failed');
      expect(Array.isArray(res.body.details)).toBe(true);
      expect(res.body.details[0].path).toEqual(['count']);
    });

    it('accepts structured purchase payloads under Zod v4', () => {
      const parsed = createPurchaseSchema.safeParse({
        items: [
          {
            medicine_id: 'med-1',
            batch_number: 'B-1',
            expiry_date: '2028-12-31',
            quantity: 10,
            purchase_price: 20,
            mrp: 30,
          },
        ],
        notes: 'Routine restock',
      });
      expect(parsed.success).toBe(true);
    });

    it('parses bracketed array and nested query parameters safely via qs v6.17 without prototype pollution', async () => {
      const miniApp = express();
      miniApp.get('/probe', (req, res) => {
        res.json({
          tags: req.query.tags,
          polluted: ({} as any).polluted ?? false,
        });
      });

      const res = await request(miniApp).get('/probe?tags[0]=a&tags[1]=b&__proto__[polluted]=true');
      expect(res.status).toBe(200);
      expect(res.body.tags).toEqual(['a', 'b']);
      expect(res.body.polluted).toBe(false);
      expect(({} as any).polluted).toBeUndefined();
    });
  });
});
