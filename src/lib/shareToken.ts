import { createHmac, timingSafeEqual } from 'node:crypto';

function getDerivedShareKey(): string {
  const dedicated = (process.env.PUBLIC_SHARE_SECRET || '').trim();
  if (dedicated) return dedicated;

  const fallback = (process.env.JWT_SECRET || process.env.SUPABASE_JWT_SECRET || '').trim();
  if (!fallback) {
    throw new Error('PUBLIC_SHARE_SECRET or JWT_SECRET must be configured');
  }
  // Derive a domain-separated key so raw JWT signing material is never reused directly for HMAC links.
  return createHmac('sha256', fallback).update('nexsyrus:public-share-key:v1').digest('hex');
}

const DEFAULT_SHARE_TTL_SECONDS = 30 * 24 * 60 * 60;

export function signShareToken(
  scope: string,
  resourceId: string,
  ttlSeconds: number = DEFAULT_SHARE_TTL_SECONDS,
): string {
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
  const sig = createHmac('sha256', getDerivedShareKey())
    .update(`${scope}:${resourceId}:${exp}`)
    .digest('hex');
  return `${exp}.${sig}`;
}

export function verifyShareToken(scope: string, resourceId: string, token: unknown): boolean {
  if (typeof token !== 'string' || !token) return false;
  const trimmed = token.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0) return false;

  const exp = Number(trimmed.slice(0, dotIdx));
  const sigHex = trimmed.slice(dotIdx + 1);
  if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000) || !sigHex) {
    return false;
  }

  try {
    const expected = createHmac('sha256', getDerivedShareKey())
      .update(`${scope}:${resourceId}:${exp}`)
      .digest('hex');
    const a = Buffer.from(sigHex, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}
