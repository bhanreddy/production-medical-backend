import type { RequestHandler } from 'express';
import { withDurableRuntime } from '../lib/durableRuntime';

class HttpRejectedRollback extends Error {
  constructor() {
    super('HTTP handler returned an error status');
  }
}

/**
 * Compatibility middleware: no-op under native PostgreSQL hosting (AUD-007).
 * When DURABLE_RUNTIME=postgres is explicitly enabled (durability verification),
 * wraps requests in withDurableRuntime and defers HTTP response flushing until
 * commit completes cleanly, returning 503 DURABLE_STORAGE_UNAVAILABLE on commit failure.
 */
export const durableRuntime: RequestHandler = (req, res, next) => {
  if (process.env.DURABLE_RUNTIME !== 'postgres') {
    return next();
  }

  const origWriteHead = res.writeHead.bind(res);
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  let ended = false;
  let capturedWriteHeadArgs: any[] | null = null;
  const bufferedChunks: Array<{ chunk: any; encoding?: BufferEncoding }> = [];
  let resolveFinished!: () => void;
  const finishedPromise = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  (res as any).writeHead = (...args: any[]) => {
    capturedWriteHeadArgs = args;
    return res;
  };
  (res as any).write = (chunk: any, encoding?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    const actualEncoding = typeof encoding === 'string' ? encoding : undefined;
    const actualCb = typeof encoding === 'function' ? encoding : cb;
    if (chunk !== undefined && chunk !== null) {
      bufferedChunks.push({ chunk, encoding: actualEncoding });
    }
    if (actualCb) actualCb();
    return true;
  };
  (res as any).end = (chunk?: any, encoding?: BufferEncoding | (() => void), cb?: () => void) => {
    const actualEncoding = typeof encoding === 'string' ? encoding : undefined;
    const actualCb = typeof encoding === 'function' ? encoding : cb;
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      bufferedChunks.push({ chunk, encoding: actualEncoding });
    }
    ended = true;
    resolveFinished();
    if (actualCb) actualCb();
    return res;
  };

  const flushBuffered = () => {
    res.writeHead = origWriteHead;
    res.write = origWrite;
    res.end = origEnd;
    if (capturedWriteHeadArgs) {
      origWriteHead(...(capturedWriteHeadArgs as [number, any]));
    }
    for (const item of bufferedChunks) {
      if (item.encoding) origWrite(item.chunk, item.encoding);
      else origWrite(item.chunk);
    }
    origEnd();
  };

  withDurableRuntime(async () => {
    next();
    await finishedPromise;
    if (res.statusCode >= 400) {
      throw new HttpRejectedRollback();
    }
  })
    .then(() => {
      if (ended) flushBuffered();
    })
    .catch((err) => {
      if (err instanceof HttpRejectedRollback) {
        flushBuffered();
        return;
      }
      res.writeHead = origWriteHead;
      res.write = origWrite;
      res.end = origEnd;
      if (!res.headersSent) {
        res.status(503).json({
          error: {
            code: 'DURABLE_STORAGE_UNAVAILABLE',
            message: 'Durable storage commit failed',
          },
        });
      }
    });
};
