jest.mock('../src/config/supabase', () => ({ supabaseAdmin: { from: () => ({ select: () => ({ limit: async () => ({ error: null }) }) }) } }));
import request from 'supertest';
import { createApp } from '../src/app';

describe('/api/health', () => {
  const app = createApp();

  it('returns JSON with status and serverTime', async () => {
    const res = await request(app).get('/api/health');
    expect([200, 503]).toContain(res.status);
    expect(res.body).toHaveProperty('status');
    expect(res.body).toHaveProperty('timestamp');
  });
});
