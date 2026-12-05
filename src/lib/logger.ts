import { env } from '../config/env';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const SENSITIVE_KEY_RE =
  /^(?:.*(?:password|passcode|pin_hash|supervisor_pin|pin|token|secret|authorization|api_?key|private_?key|jwt|cookie).*)$/i;

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (value == null || depth > 5) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(env.NODE_ENV !== 'production' ? { stack: value.stack } : {}),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function log(level: LogLevel, message: string, meta?: Record<string, unknown>) {
  if (shouldLog(level)) {
    const safeMeta = meta ? (sanitizeLogValue(meta) as Record<string, unknown>) : undefined;
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...safeMeta,
    };
    if (env.NODE_ENV === 'production') {
      console.log(JSON.stringify(entry));
    } else {
      console.log(`[${entry.timestamp}] ${level.toUpperCase()}: ${message}`, safeMeta ? safeMeta : '');
    }
  }
}

function shouldLog(level: LogLevel): boolean {
  const levels = ['debug', 'info', 'warn', 'error'];
  // Default to info if something weird happens with config
  const configuredLevel = env?.LOG_LEVEL || 'info'; 
  return levels.indexOf(level) >= levels.indexOf(configuredLevel);
}

export const logger = {
  debug: (msg: string, meta?: Record<string, unknown>) => log('debug', msg, meta),
  info:  (msg: string, meta?: Record<string, unknown>) => log('info', msg, meta),
  warn:  (msg: string, meta?: Record<string, unknown>) => log('warn', msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => log('error', msg, meta),
};
