import { env } from '../../config/env';
import type { PhonePeOrderStatus, PhonePePayResponse } from './types';
import { phonePeEndpoints } from './endpoints';

const PHONEPE_TIMEOUT_MS = 10_000;

type TokenCache = { token: string; expiresAtSec: number };
let tokenCache: TokenCache | null = null;
let pendingTokenRequest: Promise<string> | null = null;

async function parseJsonSafe<T>(res: Response, label: string): Promise<T> {
  const raw = await res.text();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`PhonePe ${label} returned non-JSON response (HTTP ${res.status})`);
  }
}

export async function getPhonePeAuthorizationHeader(): Promise<string> {
  const clientId = env.PHONEPE_CLIENT_ID;
  const clientSecret = env.PHONEPE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('PHONEPE_CLIENT_ID / PHONEPE_CLIENT_SECRET are not configured');
  }

  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.expiresAtSec > now + 120) {
    return `O-Bearer ${tokenCache.token}`;
  }

  if (pendingTokenRequest) {
    return pendingTokenRequest;
  }

  pendingTokenRequest = (async () => {
    try {
      const clientVersion = env.PHONEPE_CLIENT_VERSION || '1';
      const { oauthUrl } = phonePeEndpoints();
      const body = new URLSearchParams({
        client_id: clientId,
        client_version: clientVersion,
        client_secret: clientSecret,
        grant_type: 'client_credentials',
      });

      const res = await fetch(oauthUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(PHONEPE_TIMEOUT_MS),
      });

      const json = await parseJsonSafe<{
        access_token?: string;
        expires_at?: number;
        message?: string;
      }>(res, 'OAuth');

      if (!res.ok || !json.access_token) {
        throw new Error(json.message || `PhonePe OAuth failed (${res.status})`);
      }

      const freshNow = Math.floor(Date.now() / 1000);
      const expiresAt = typeof json.expires_at === 'number' ? json.expires_at : freshNow + 25 * 3600;
      tokenCache = { token: json.access_token, expiresAtSec: expiresAt };
      return `O-Bearer ${json.access_token}`;
    } finally {
      pendingTokenRequest = null;
    }
  })();

  return pendingTokenRequest;
}

export function merchantHeaders(authz: string): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: authz,
  };
  const mid = env.PHONEPE_MERCHANT_ID;
  if (mid) h['X-MERCHANT-ID'] = mid;
  return h;
}

export async function phonePeCreateCheckoutPay(
  body: Record<string, unknown>
): Promise<{ ok: boolean; data: PhonePePayResponse }> {
  const authz = await getPhonePeAuthorizationHeader();
  const { checkoutPayUrl } = phonePeEndpoints();
  const res = await fetch(checkoutPayUrl, {
    method: 'POST',
    headers: merchantHeaders(authz),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(PHONEPE_TIMEOUT_MS),
  });
  const data = await parseJsonSafe<PhonePePayResponse>(res, 'checkout');
  return { ok: res.ok, data };
}

export async function phonePeFetchOrderStatus(
  merchantOrderId: string
): Promise<{ ok: boolean; data: PhonePeOrderStatus }> {
  const url = phonePeEndpoints().orderStatusUrl(merchantOrderId);
  let lastErr: unknown = null;

  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const authz = await getPhonePeAuthorizationHeader();
      const res = await fetch(url, {
        method: 'GET',
        headers: merchantHeaders(authz),
        signal: AbortSignal.timeout(PHONEPE_TIMEOUT_MS),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      const data = await parseJsonSafe<PhonePeOrderStatus>(res, 'order-status');
      return { ok: res.ok, data };
    } catch (err) {
      lastErr = err;
      if (attempt === 2) break;
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr;
}
