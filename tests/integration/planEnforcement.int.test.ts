import './initQaEnv';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import sql from '../../src/db';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { supabaseAdmin } from '../../src/config/supabase';
import { sha256HexUtf8 } from '../../src/payment/phonePePG';
import { finalizeClinicPhonePePayment } from '../../src/services/clinicSubscriptionPayment';
import { seedPgTenant, cleanupPgTenant, type TenantSeed } from './integrationEnv';

const app = createApp();
const JWT_SECRET = process.env.JWT_SECRET || 'test_secret_for_jwt_testing_1234567890';

function signOwnerToken(tenant: TenantSeed): string {
  return jwt.sign(
    { sub: tenant.userId, clinic_id: tenant.clinicId, role: 'OWNER', plan: 'trial', token_use: 'access' },
    JWT_SECRET,
    { expiresIn: '1h' },
  );
}

describe('PostgreSQL Subscription Plans, Quotas, WhatsApp Pro Gate & PhonePe Idempotency Suite', () => {
  const createdTenants: TenantSeed[] = [];
  const capPlanName = `qa_cap_${randomUUID().slice(0, 6)}`;
  const proPlanName = 'pro';

  beforeAll(async () => {
    await sql`
      INSERT INTO subscription_plans (name, display_name, price_monthly, price_annual, limits, is_active)
      VALUES (
        ${capPlanName},
        'QA Bill Cap Plan',
        499,
        4990,
        ${JSON.stringify({ max_users: 5, max_daily_bills: 2 })}::jsonb,
        true
      )
      ON CONFLICT (name) DO NOTHING
    `;

    await sql`
      INSERT INTO subscription_plans (name, display_name, price_monthly, price_annual, limits, is_active)
      VALUES (
        'pro',
        'Pro Plan',
        999,
        9990,
        ${JSON.stringify({ max_users: 10, max_daily_bills: 500 })}::jsonb,
        true
      )
      ON CONFLICT (name) DO UPDATE SET price_monthly = EXCLUDED.price_monthly, price_annual = EXCLUDED.price_annual
    `;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      for (const t of createdTenants) {
        await cleanupPgTenant(sql, t);
      }
      await sql`DELETE FROM subscription_plans WHERE name = ${capPlanName}`.catch(() => {});
    } finally {
      await sql.end();
    }
  });

  async function seedStockForSale(t: TenantSeed, qty = 50) {
    const medId = randomUUID();
    const batchId = randomUUID();
    await sql`
      INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, gst_rate, is_active)
      VALUES (${medId}, ${medId}, ${t.orgId}, ${t.clinicId}, 'Plan Test Med', 12, true)
    `;
    await sql`
      INSERT INTO medicine_batches (id, _local_id, organization_id, store_id, clinic_id, medicine_id, batch_number, expiry_date, quantity_in, quantity_remaining, purchase_price, mrp)
      VALUES (${batchId}, ${batchId}, ${t.orgId}, ${t.storeId}, ${t.clinicId}, ${medId}, 'B-PLAN-1', '2028-12-31', ${qty}, ${qty}, 50, 100)
    `;
    await sql`
      INSERT INTO inventory_positions (id, _local_id, organization_id, medicine_id, batch_id, location_type, store_id, quantity_on_hand, quantity_reserved, quantity_available)
      VALUES (${randomUUID()}, ${randomUUID()}, ${t.orgId}, ${medId}, ${batchId}, 'STORE', ${t.storeId}, ${qty}, 0, ${qty})
    `;
    return { medId, batchId };
  }

  it('blocks expired trial subscriptions with 402 TRIAL_EXPIRED and treats pending subscriptions as unpaid/locked', async () => {
    const expiredTenant = await seedPgTenant(sql, { role: 'OWNER', name: 'Expired Trial QA' });
    createdTenants.push(expiredTenant);
    const { medId, batchId } = await seedStockForSale(expiredTenant);

    await sql`
      INSERT INTO clinic_subscriptions (clinic_id, plan_name, status, billing_cycle, trial_end)
      VALUES (${expiredTenant.clinicId}, 'trial', 'trial', 'monthly', now() - interval '2 days')
    `;

    const resExpired = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${signOwnerToken(expiredTenant)}`)
      .send({
        payment_mode: 'cash',
        items: [{ medicine_id: medId, batch_id: batchId, quantity: 1, unit_price: 100, gst_rate: 12 }],
      });
    expect(resExpired.status).toBe(402);
    expect(resExpired.body.error.code).toBe('TRIAL_EXPIRED');

    // Pending pro checkout must NOT grant paid quota or WhatsApp broadcast access
    const pendingTenant = await seedPgTenant(sql, { role: 'OWNER', name: 'Pending Sub QA' });
    createdTenants.push(pendingTenant);
    await sql`
      INSERT INTO clinic_subscriptions (clinic_id, plan_name, status, billing_cycle, trial_end)
      VALUES (${pendingTenant.clinicId}, 'pro', 'pending', 'monthly', now() - interval '1 day')
    `;

    const resWaPending = await request(app)
      .post('/api/whatsapp/broadcast')
      .set('Authorization', `Bearer ${signOwnerToken(pendingTenant)}`)
      .send({ template_name: 'promo_msg', customer_filter: { segment: 'all' }, template_params: ['10%'] });
    expect(resWaPending.status).toBe(402);
    expect(resWaPending.body.error.code).toBe('PRO_PLAN_REQUIRED');
  });

  it('enforces max_daily_bills on BOTH /api/sales and /api/pos/checkout', async () => {
    const capTenant = await seedPgTenant(sql, { role: 'OWNER', name: 'Bill Cap QA' });
    createdTenants.push(capTenant);
    const token = signOwnerToken(capTenant);
    const { medId, batchId } = await seedStockForSale(capTenant, 100);

    await sql`
      INSERT INTO clinic_subscriptions (clinic_id, plan_name, status, billing_cycle, current_period_start, current_period_end)
      VALUES (${capTenant.clinicId}, ${capPlanName}, 'active', 'monthly', now() - interval '1 day', now() + interval '29 days')
    `;

    const bill1 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${token}`)
      .send({
        payment_mode: 'cash',
        paid_amount: 112,
        items: [{ medicine_id: medId, batch_id: batchId, quantity: 1, unit_price: 100, mrp: 100, gst_rate: 12 }],
      });
    expect(bill1.status).toBe(201);

    const bill2 = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({
        payment_mode: 'CASH',
        items: [{ medicine_id: medId, quantity: 1 }],
      });
    expect([200, 201]).toContain(bill2.status);

    // 3rd bill on /api/sales is rejected with 402
    const bill3Sales = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${token}`)
      .send({
        payment_mode: 'cash',
        paid_amount: 112,
        items: [{ medicine_id: medId, batch_id: batchId, quantity: 1, unit_price: 100, mrp: 100, gst_rate: 12 }],
      });
    expect(bill3Sales.status).toBe(402);

    // 3rd bill attempted via /api/pos/checkout is ALSO rejected with 402
    const bill3Pos = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${token}`)
      .send({
        payment_mode: 'CASH',
        items: [{ medicine_id: medId, quantity: 1 }],
      });
    expect(bill3Pos.status).toBe(402);
  });

  it('requires active unexpired Pro plan for /api/whatsapp/broadcast', async () => {
    const expiredProTenant = await seedPgTenant(sql, { role: 'OWNER', name: 'Expired Pro WA' });
    createdTenants.push(expiredProTenant);
    await sql`
      INSERT INTO clinic_subscriptions (clinic_id, plan_name, status, billing_cycle, current_period_start, current_period_end)
      VALUES (${expiredProTenant.clinicId}, ${proPlanName}, 'active', 'monthly', now() - interval '35 days', now() - interval '2 days')
    `;

    const resExpiredPeriod = await request(app)
      .post('/api/whatsapp/broadcast')
      .set('Authorization', `Bearer ${signOwnerToken(expiredProTenant)}`)
      .send({ template_name: 'refill', customer_filter: { segment: 'all' } });
    expect(resExpiredPeriod.status).toBe(402);
    expect(resExpiredPeriod.body.error.code).toBe('PRO_PLAN_REQUIRED');

    const activeProTenant = await seedPgTenant(sql, { role: 'OWNER', name: 'Active Pro WA' });
    createdTenants.push(activeProTenant);
    await sql`
      INSERT INTO customers (id, _local_id, organization_id, store_id, clinic_id, name, phone)
      VALUES (${randomUUID()}, ${randomUUID()}, ${activeProTenant.orgId}, ${activeProTenant.storeId}, ${activeProTenant.clinicId}, 'WA Cust', '9876543210')
    `;
    await sql`
      INSERT INTO clinic_subscriptions (clinic_id, plan_name, status, billing_cycle, current_period_start, current_period_end)
      VALUES (${activeProTenant.clinicId}, ${proPlanName}, 'active', 'monthly', now() - interval '1 day', now() + interval '29 days')
    `;

    const resOk = await request(app)
      .post('/api/whatsapp/broadcast')
      .set('Authorization', `Bearer ${signOwnerToken(activeProTenant)}`)
      .send({ template_name: 'refill', customer_filter: { segment: 'all' }, template_params: ['John'] });
    expect([200, 201, 202]).toContain(resOk.status);

    const jobs = await sql`
      SELECT job_type, status FROM background_jobs WHERE clinic_id = ${activeProTenant.clinicId}
    `;
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs[0].job_type).toBe('WHATSAPP_BROADCAST');
  });

  it('rejects forged PhonePe webhook auth, blocks underpayment, and finalizes concurrent payment replays once in PostgreSQL', async () => {
    const payTenant = await seedPgTenant(sql, { role: 'OWNER', name: 'PhonePe QA' });
    createdTenants.push(payTenant);

    const subId = randomUUID();
    const merchantOrderId = `CL_${subId.replace(/-/g, '').slice(0, 20)}`;
    const txId = `PP-TX-${randomUUID().slice(0, 8)}`;

    await sql`
      INSERT INTO clinic_subscriptions (id, clinic_id, plan_name, status, billing_cycle, payment_merchant_order_id)
      VALUES (${subId}, ${payTenant.clinicId}, 'pro', 'pending', 'monthly', ${merchantOrderId})
    `;

    const origUser = env.PHONEPE_WEBHOOK_USERNAME;
    const origPass = env.PHONEPE_WEBHOOK_PASSWORD;
    (env as any).PHONEPE_WEBHOOK_USERNAME = 'qa_webhook_user';
    (env as any).PHONEPE_WEBHOOK_PASSWORD = 'qa_webhook_password';

    try {
      const invalidAuthRes = await request(app)
        .post('/api/subscriptions/webhook')
        .set('Authorization', 'invalid-digest')
        .send({ event: 'checkout.order.completed' });
      expect(invalidAuthRes.status).toBe(401);

      // Route lookup reads via supabaseAdmin; back those SELECT calls with our QA PG row cleanly
      jest.spyOn(supabaseAdmin, 'from').mockImplementation(((table: string) => {
        const filters: Record<string, any> = {};
        const chain: any = {
          select: () => chain,
          eq: (k: string, v: any) => {
            filters[k] = v;
            return chain;
          },
          maybeSingle: async () => {
            if (table === 'clinic_subscriptions') {
              const [r] = await sql`
                SELECT id, clinic_id, plan_name, billing_cycle, status, payment_merchant_order_id
                FROM clinic_subscriptions
                WHERE payment_merchant_order_id = ${filters.payment_merchant_order_id}
                LIMIT 1
              `;
              return { data: r || null, error: null };
            }
            return { data: null, error: null };
          },
          single: async () => {
            if (table === 'subscription_plans') {
              const [p] = await sql`
                SELECT price_monthly, price_annual FROM subscription_plans WHERE name = ${filters.name} LIMIT 1
              `;
              return { data: p || null, error: p ? null : { message: 'not found' } };
            }
            return { data: null, error: null };
          },
        };
        return chain;
      }) as any);

      const validDigest = sha256HexUtf8('qa_webhook_user:qa_webhook_password');
      const underpaidRes = await request(app)
        .post('/api/subscriptions/webhook')
        .set('Authorization', validDigest)
        .send({
          event: 'checkout.order.completed',
          payload: {
            state: 'COMPLETED',
            merchantOrderId,
            orderId: 'PP-ORD-1',
            amount: 100, // INR 1 vs INR 999 plan (99900 paise)
          },
        });
      expect(underpaidRes.status).toBe(400);

      const [stillPending] = await sql`SELECT status FROM clinic_subscriptions WHERE id = ${subId}`;
      expect(stillPending.status).toBe('pending');

      // Concurrent + replay finalization executes inside native PostgreSQL FOR UPDATE transaction
      const [r1, r2, r3] = await Promise.all([
        finalizeClinicPhonePePayment(
          supabaseAdmin,
          { id: subId, clinic_id: payTenant.clinicId, plan_name: 'pro', billing_cycle: 'monthly' },
          merchantOrderId,
          txId,
          'PP-ORD-1',
          999,
        ),
        finalizeClinicPhonePePayment(
          supabaseAdmin,
          { id: subId, clinic_id: payTenant.clinicId, plan_name: 'pro', billing_cycle: 'monthly' },
          merchantOrderId,
          txId,
          'PP-ORD-1',
          999,
        ),
        finalizeClinicPhonePePayment(
          supabaseAdmin,
          { id: subId, clinic_id: payTenant.clinicId, plan_name: 'pro', billing_cycle: 'monthly' },
          merchantOrderId,
          txId,
          'PP-ORD-1',
          999,
        ),
      ]);

      const freshlyActivated = [r1, r2, r3].filter((r) => !r.alreadyDone);
      expect(freshlyActivated).toHaveLength(1);

      const [subAfter] = await sql`SELECT status, current_period_end FROM clinic_subscriptions WHERE id = ${subId}`;
      expect(subAfter.status).toBe('active');
      expect(subAfter.current_period_end).not.toBeNull();

      const invoices = await sql`
        SELECT id, amount, razorpay_payment_id FROM subscription_invoices WHERE clinic_id = ${payTenant.clinicId}
      `;
      expect(invoices).toHaveLength(1);
      expect(Number(invoices[0].amount)).toBe(999);
      expect(invoices[0].razorpay_payment_id).toBe(txId);
    } finally {
      (env as any).PHONEPE_WEBHOOK_USERNAME = origUser;
      (env as any).PHONEPE_WEBHOOK_PASSWORD = origPass;
    }
  });
});
