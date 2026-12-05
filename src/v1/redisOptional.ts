/**
 * Optional Redis pub/sub for sync wakeups. No-op when REDIS_URL is unset or ioredis unavailable.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let client: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let connectingPromise: Promise<any> | null = null;

async function getClient(): Promise<any> {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  if (client) return client;
  if (connectingPromise) return connectingPromise;

  connectingPromise = (async () => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const Redis = require('ioredis');
      const instance = new Redis(url, {
        maxRetriesPerRequest: 1,
        lazyConnect: true,
        connectTimeout: 5000,
      });
      instance.on?.('error', () => {
        /* Swallow transient Redis socket errors so optional pub/sub never crashes the server */
      });
      await instance.connect?.();
      client = instance;
      return client;
    } catch {
      return null;
    } finally {
      connectingPromise = null;
    }
  })();

  return connectingPromise;
}

export async function publishSyncEvent(clinicId: string, event: string, payload: Record<string, unknown>) {
  const c = await getClient();
  if (!c) return;
  try {
    await c.publish(`sync:clinic:${clinicId}`, JSON.stringify({ event, payload, at: new Date().toISOString() }));
  } catch {
    /* ignore transient pub/sub failure */
  }
}
