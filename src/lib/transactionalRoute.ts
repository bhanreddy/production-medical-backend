import type { RequestHandler } from "express";
import { withPostgresTransaction } from "./postgresDb";

class HttpErrorResponseRollback extends Error {
  constructor(
    readonly statusCode: number,
    readonly hasBody: boolean,
    readonly body: unknown,
  ) {
    super(`Rollback transaction for HTTP status ${statusCode}`);
  }
}

/** Commit all business writes before acknowledging a successful request; roll back on errors or 4xx/5xx responses. */
export function transactionalRoute(handler: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);
    let responseBody: unknown;
    let hasJsonResponse = false;
    let sendBody: unknown;
    let hasSendResponse = false;
    let failure: unknown;

    res.json = ((body: unknown) => {
      responseBody = body;
      hasJsonResponse = true;
      return res;
    }) as any;

    res.send = ((body: unknown) => {
      sendBody = body;
      hasSendResponse = true;
      return res;
    }) as any;

    try {
      await withPostgresTransaction(async () => {
        await Promise.resolve(
          handler(req, res, (error) => {
            failure = error || new Error("Transaction handler did not complete");
          }),
        );
        if (failure) throw failure;
        if (res.statusCode >= 400) {
          throw new HttpErrorResponseRollback(
            res.statusCode,
            hasJsonResponse || hasSendResponse,
            hasJsonResponse ? responseBody : sendBody,
          );
        }
      });

      res.json = originalJson;
      res.send = originalSend;
      if (hasJsonResponse) originalJson(responseBody);
      else if (hasSendResponse) originalSend(sendBody);
      else next();
    } catch (error) {
      res.json = originalJson;
      res.send = originalSend;
      if (error instanceof HttpErrorResponseRollback) {
        if (hasJsonResponse) {
          originalJson(error.body);
        } else if (hasSendResponse) {
          originalSend(error.body);
        } else {
          res.status(error.statusCode).end();
        }
        return;
      }
      if (res.statusCode < 400) {
        res.status(500);
      }
      next(error);
    }
  };
}
