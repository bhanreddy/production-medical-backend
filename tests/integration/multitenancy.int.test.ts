import './initQaEnv';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import sql from '../../src/db';
import { createApp } from '../../src/app';
import { seedPgTenant, cleanupPgTenant, type TenantSeed } from './integrationEnv';
import { signPublicInvoiceToken } from '../../src/routes/public';
import { signOrderTrackingToken } from '../../src/routes/orders';
import { invalidateUserProfile } from '../../src/lib/supabaseIdentity';

const app = createApp();
const JWT_SECRET = process.env.JWT_SECRET || 'test_secret_for_jwt_testing_1234567890';
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || JWT_SECRET;

function signAccessToken(userId: string, clinicId: string, role: string): string {
  return jwt.sign(
    { sub: userId, clinic_id: clinicId, role, plan: 'pro', token_use: 'access' },
    JWT_SECRET,
    { expiresIn: '1h' },
  );
}

describe('PostgreSQL Multi-Tenancy, Auth Lifecycle, RLS & Public Share Integration Suite', () => {
  let tenantA: TenantSeed;
  let tenantB: TenantSeed;
  let tokenA: string;
  let tokenB: string;
  let medAId: string;
  let customerAId: string;
  let saleAId: string;
  let orderAId: string;

  beforeAll(async () => {
    tenantA = await seedPgTenant(sql, { role: 'OWNER', name: '<script>alert(1)</script> Alpha Clinic' });
    tenantB = await seedPgTenant(sql, { role: 'OWNER', name: 'Beta Clinic QA' });
    tokenA = signAccessToken(tenantA.userId, tenantA.clinicId, 'OWNER');
    tokenB = signAccessToken(tenantB.userId, tenantB.clinicId, 'OWNER');

    medAId = randomUUID();
    customerAId = randomUUID();
    saleAId = randomUUID();
    orderAId = randomUUID();

    await sql`
      INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, generic_name, gst_rate, is_active)
      VALUES (${medAId}, ${medAId}, ${tenantA.orgId}, ${tenantA.clinicId}, 'TenantA-Amoxicillin', 'Amoxicillin', 12, true)
    `;

    await sql`
      INSERT INTO customers (id, _local_id, organization_id, store_id, clinic_id, name, phone)
      VALUES (${customerAId}, ${customerAId}, ${tenantA.orgId}, ${tenantA.storeId}, ${tenantA.clinicId}, '<script>alert("xss")</script> John', '9999000011')
    `;

    await sql`
      INSERT INTO sales (id, _local_id, organization_id, store_id, clinic_id, customer_id, invoice_number, subtotal, gst_amount, net_amount, grand_total, paid_amount, balance_due, payment_mode, payment_status)
      VALUES (${saleAId}, ${saleAId}, ${tenantA.orgId}, ${tenantA.storeId}, ${tenantA.clinicId}, ${customerAId}, 'INV-PUB-001', 100, 12, 112, 112, 112, 0, 'cash', 'paid')
    `;

    await sql`
      INSERT INTO orders (id, _local_id, organization_id, order_number, customer_id, source, channel, fulfilment_type, requested_store_id, fulfilment_store_id, status, prescription_status, payment_status, fulfilment_status, grand_total_paise, grand_total)
      VALUES (${orderAId}, ${orderAId}, ${tenantA.orgId}, 'ORD-TRK-001', ${customerAId}, 'MANUAL', 'RETAIL', 'STORE_PICKUP', ${tenantA.storeId}, ${tenantA.storeId}, 'CONFIRMED', 'NOT_REQUIRED', 'UNPAID', 'ASSIGNED', 11200, 112)
    `;
  });

  afterAll(async () => {
    try {
      await cleanupPgTenant(sql, tenantA);
      await cleanupPgTenant(sql, tenantB);
    } finally {
      await sql.end();
    }
  });

  it('blocks inactive and soft-deleted accounts even with valid JWTs', async () => {
    const disabled = await seedPgTenant(sql, { role: 'CASHIER', name: 'Disabled Tenant QA' });
    const disabledToken = signAccessToken(disabled.userId, disabled.clinicId, 'CASHIER');
    try {
      await sql`UPDATE users SET is_active = false WHERE id = ${disabled.userId}`;
      invalidateUserProfile(disabled.userId);
      const resInactive = await request(app)
        .get('/api/inventory/medicines')
        .set('Authorization', `Bearer ${disabledToken}`);
      expect(resInactive.status).toBe(403);

      await sql`UPDATE users SET is_active = true, deleted_at = now() WHERE id = ${disabled.userId}`;
      invalidateUserProfile(disabled.userId);
      const resDeleted = await request(app)
        .get('/api/inventory/medicines')
        .set('Authorization', `Bearer ${disabledToken}`);
      expect(resDeleted.status).toBe(403);
    } finally {
      await cleanupPgTenant(sql, disabled);
    }
  });

  it('prevents non-SUPER_ADMIN privilege escalation when inviting SUPER_ADMIN', async () => {
    const res = await request(app)
      .post('/api/auth/invite')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: 'escalate@example.invalid', role: 'SUPER_ADMIN', clinic_id: tenantA.clinicId });

    expect(res.status).toBe(403);
  });

  it('enforces logout authentication and revokes refresh token families in PostgreSQL', async () => {
    const unauth = await request(app).post('/api/auth/logout').send({});
    expect(unauth.status).toBe(401);

    const familyId = randomUUID();
    const jti = randomUUID();
    const refreshJwt = jwt.sign(
      { sub: tenantB.userId, jti, family_id: familyId, token_use: 'refresh' },
      JWT_REFRESH_SECRET,
      { expiresIn: '7d' },
    );

    await sql`
      INSERT INTO user_refresh_tokens (jti, user_id, family_id, token_hash, expires_at)
      VALUES (${jti}, ${tenantB.userId}, ${familyId}, 'hash-qa-placeholder', now() + interval '7 days')
    `;

    const res = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', [`refreshToken=${refreshJwt}`])
      .send({ revokeAll: true });

    expect(res.status).toBe(200);
    const [row] = await sql`SELECT revoked_at FROM user_refresh_tokens WHERE jti = ${jti}`;
    expect(row.revoked_at).not.toBeNull();
  });

  it('enforces strict cross-clinic, cross-org, and x-store-id isolation across REST endpoints', async () => {
    // Tenant B cannot view or mutate Tenant A's medicine or customer
    const getMedB = await request(app)
      .get(`/api/inventory/medicines/${medAId}`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(getMedB.status).toBe(404);

    const putMedB = await request(app)
      .put(`/api/inventory/medicines/${medAId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Hijacked Name' });
    expect(putMedB.status).toBe(404);

    const delMedB = await request(app)
      .delete(`/api/inventory/medicines/${medAId}`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(delMedB.status).toBe(404);

    const [medStillIntact] = await sql`SELECT name FROM medicines WHERE id = ${medAId}`;
    expect(medStillIntact.name).toBe('TenantA-Amoxicillin');

    const getCustB = await request(app)
      .get(`/api/customers/${customerAId}`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(getCustB.status).toBe(404);

    // Cross-organization x-store-id access attempt rejected
    const storeHijack = await request(app)
      .get('/api/pos/session')
      .set('Authorization', `Bearer ${tokenB}`)
      .set('x-store-id', tenantA.storeId);
    expect([403, 404]).toContain(storeHijack.status);
  });

  it('verifies PostgreSQL Row-Level Security is enabled and blocks unauthenticated authenticated-role reads', async () => {
    const rlsRows = await sql`
      SELECT c.relname, c.relrowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname IN ('medicines', 'sales', 'customers', 'stock_ledger', 'clinic_subscriptions', 'audit_logs', 'medicine_master')
    `;
    expect(rlsRows).toHaveLength(7);
    for (const row of rlsRows) {
      expect(row.relrowsecurity).toBe(true);
    }

    await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL ROLE authenticated`);
      await tx.unsafe(`SELECT set_config('request.jwt.claim.sub', '', true)`);
      try {
        await tx.savepoint(async (sp) => {
          const rows = await sp.unsafe(`SELECT id FROM public.medicines WHERE id = $1`, [medAId]);
          expect(rows).toHaveLength(0);
        });
      } catch (err: any) {
        // Explicit PostgreSQL permission denied (42501) also guarantees fail-closed non-leakage
        expect(err.code).toBe('42501');
      }
    });
  });

  it('requires valid HMAC share tokens and escapes HTML XSS on public invoice and order tracking routes', async () => {
    const invNoToken = await request(app).get(`/public/invoice/${saleAId}`);
    expect(invNoToken.status).toBe(403);

    const invBadToken = await request(app).get(`/public/invoice/${saleAId}?t=invalid-forged-token`);
    expect(invBadToken.status).toBe(403);

    const validInvToken = signPublicInvoiceToken(saleAId);
    const invValid = await request(app).get(`/public/invoice/${saleAId}?t=${encodeURIComponent(validInvToken)}`);
    expect(invValid.status).toBe(200);
    expect(invValid.text).toContain('&lt;script&gt;');
    expect(invValid.text).not.toContain('<script>alert(1)</script>');
    expect(invValid.text).not.toContain('<script>alert("xss")</script>');

    const trkNoAuth = await request(app).get(`/api/orders/${orderAId}/tracking`);
    expect(trkNoAuth.status).toBe(401);

    const trkCrossTenant = await request(app)
      .get(`/api/orders/${orderAId}/tracking`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(trkCrossTenant.status).toBe(404);

    const validTrkToken = signOrderTrackingToken(orderAId);
    const trkValid = await request(app).get(`/api/orders/${orderAId}/tracking?t=${encodeURIComponent(validTrkToken)}`);
    expect(trkValid.status).toBe(200);
    expect(trkValid.body.data.orderNumber).toBe('ORD-TRK-001');
  });
});
