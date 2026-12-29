import crypto from "crypto";
import { Request, Response, NextFunction } from "express";
import { safeErr } from "../lib/safeErr";
import { captureException } from "../lib/sentry";
import { BetaAccessRequiredError } from "../lib/betaAccess";

export function requestIdMiddleware(req: Request, _res: Response, next: NextFunction): void {
  (req as Request & { id: string }).id = crypto.randomUUID();
  next();
}

/** Returns true for errors that carry an explicit 4xx status code. */
function is4xx(err: unknown): boolean {
  if (err && typeof err === "object") {
    const e = err as { status?: unknown; statusCode?: unknown };
    const s = typeof e.status === "number" ? e.status
      : typeof e.statusCode === "number" ? e.statusCode
      : 500;
    return s >= 400 && s < 500;
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandlerMiddleware(err: Error, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof BetaAccessRequiredError && !res.headersSent) {
    res.status(403).json({ error: err.code, message: err.message });
    return;
  }
  const reqId = (req as Request & { id?: string }).id ?? "unknown";
  // A JSON syntax error quotes the request body, which can hold personal data.
  const isBadJson = (err as { type?: unknown }).type === "entity.parse.failed";
  console.error(`[error] reqId=${reqId}`, isBadJson ? "invalid JSON body" : safeErr(err));
  // Report to Sentry — 4xx errors are not bugs, skip them
  if (!is4xx(err)) {
    captureException(err, { reqId, path: req.path, method: req.method });
  }
  if (!res.headersSent) {
    res.status(500).json({ error: "internal_error", request_id: reqId });
  }
}
