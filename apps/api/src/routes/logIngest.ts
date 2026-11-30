/**
 * POST /internal/logs/ingest
 *
 * Receives log lines from Fly Log Shipper (Vector, HTTP sink).
 * NOT under /v1 — internal endpoint, not in public API docs.
 *
 * Authentication: static bearer token from LOG_INGEST_TOKEN env var.
 * Body: JSON array of Fly Log Shipper events, or NDJSON (one JSON object per line).
 * Size limit: 5 MB (returns 413 if exceeded).
 * Per-app rate limit: 6 000 lines / minute.
 *
 * Response: { accepted: number, dropped: number, malformed: number }
 */

import { Router, Request, Response } from "express";
import { timingSafeEqual } from "crypto";
import { pool } from "../db";
import { scrubSecrets } from "../lib/safeErr";
import { testOverride } from "../lib/testOverride";

export const logIngestRouter = Router();

/** Lines starting with this prefix come from our own proxy — drop silently. */
export const PROXY_LOG_PREFIX = "[ssc-proxy] ";

const MAX_LINE_BYTES = 8 * 1024; // 8 KiB
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_LINES = 6_000;

// fly_app_name → { appId, fetchedAt } cache (~60 s TTL)
interface AppCacheEntry { appId: string; fetchedAt: number }
const _appCache = new Map<string, AppCacheEntry>();
const APP_CACHE_TTL_MS = 60_000;

// Per-app rate limit: app_id → { count, windowStart }
interface RateEntry { count: number; windowStart: number }
const _rateMap = new Map<string, RateEntry>();

/** Exported for test reset between test cases. */
export function _resetIngestStateForTest(): void {
  _appCache.clear();
  _rateMap.clear();
}

/** Resolve internal app_id from fly_app_name, with a ~60 s in-memory cache. */
async function resolveAppId(flyAppName: string): Promise<string | null> {
  const now = Date.now();
  const cached = _appCache.get(flyAppName);
  if (cached && now - cached.fetchedAt < APP_CACHE_TTL_MS) {
    return cached.appId;
  }
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM apps WHERE fly_app_id = $1 AND deleted_at IS NULL LIMIT 1",
    [flyAppName],
  );
  if (!rows[0]) return null;
  _appCache.set(flyAppName, { appId: rows[0].id, fetchedAt: now });
  return rows[0].id;
}

/** Returns true if this line is within the per-app rate limit window. */
function checkRateLimit(appId: string): boolean {
  const now = Date.now();
  // Test-harness override only — SSC_TEST=1 required; falls back to prod default
  const maxLines = testOverride("RATE_LIMIT_MAX_LINES_OVERRIDE") ?? RATE_LIMIT_MAX_LINES;
  const entry = _rateMap.get(appId);
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    _rateMap.set(appId, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= maxLines) return false;
  entry.count++;
  return true;
}

interface ParsedLine {
  flyAppName: string;
  ts: Date;
  instance: string | null;
  region: string | null;
  level: string | null;
  line: string;
  bytes: number;
}

type ParseResult =
  | { kind: "ok"; data: ParsedLine }
  | { kind: "proxy" }     // proxy line — count as dropped
  | { kind: "malformed" }; // could not parse — count as malformed

/**
 * Reads a nested string field by path segments.
 * Returns null if any segment is absent, not an object, or the final value is not a string.
 * Used to handle real Vector output which sends nested JSON (e.g. ev.fly.app.name).
 */
function getNestedStr(obj: Record<string, unknown>, ...path: string[]): string | null {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "string" ? cur : null;
}

function parseEvent(raw: unknown): ParseResult {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "malformed" };
  }
  const ev = raw as Record<string, unknown>;

  // Try nested path first (real Vector output), fall back to dotted flat key.
  // Vector sends {"fly":{"app":{"name":…}}} not {"fly.app.name":…}.
  const flyAppName =
    getNestedStr(ev, "fly", "app", "name") ??
    (typeof ev["fly.app.name"] === "string" ? ev["fly.app.name"] as string : null);
  if (!flyAppName) return { kind: "malformed" };

  const rawMsg = ev["message"];
  let message: string;
  if (typeof rawMsg === "string") {
    message = rawMsg;
  } else if (rawMsg !== null && rawMsg !== undefined && typeof rawMsg === "object") {
    message = JSON.stringify(rawMsg);
  } else {
    return { kind: "malformed" };
  }

  // Drop proxy lines silently (counted as dropped, not malformed)
  if (message.startsWith(PROXY_LOG_PREFIX)) return { kind: "proxy" };

  const rawTs = ev["timestamp"];
  let ts: Date;
  if (typeof rawTs === "string") {
    const d = new Date(rawTs);
    ts = isNaN(d.getTime()) ? new Date() : d;
  } else {
    ts = new Date();
  }

  const instance =
    getNestedStr(ev, "fly", "app", "instance") ??
    (typeof ev["fly.app.instance"] === "string" ? ev["fly.app.instance"] as string : null);
  // fly.region is at ev.fly.region (not ev.fly.app.region) in real Vector output
  const region =
    getNestedStr(ev, "fly", "region") ??
    (typeof ev["fly.region"] === "string" ? ev["fly.region"] as string : null);
  const level =
    getNestedStr(ev, "log", "level") ??
    (typeof ev["log.level"] === "string" ? ev["log.level"] as string : null);

  // Scrub secrets, then truncate to MAX_LINE_BYTES
  let line = scrubSecrets(message);
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
    // Slice to MAX_LINE_BYTES, dropping the incomplete trailing character (replace it)
    line = Buffer.from(line, "utf8").subarray(0, MAX_LINE_BYTES).toString("utf8").replace(/\uFFFD+$/, "") + " [truncated]";
  }

  return {
    kind: "ok",
    data: {
      flyAppName,
      ts,
      instance,
      region,
      level,
      line,
      bytes: Buffer.byteLength(line, "utf8"),
    },
  };
}

// Raw body accumulation (bypass express.json — we need size enforcement and NDJSON support)
logIngestRouter.post("/", (req: Request, res: Response): void => {
  // ── Auth ──────────────────────────────────────────────────────────────────
  const ingestToken = process.env.LOG_INGEST_TOKEN;
  if (!ingestToken) {
    res.status(503).json({ error: "log_ingest_not_configured" });
    return;
  }

  const authHeader = req.headers["authorization"] ?? "";
  const prefix = "Bearer ";
  const provided = authHeader.startsWith(prefix) ? authHeader.slice(prefix.length) : "";

  // Constant-time compare to prevent timing oracle
  let tokenMatch = false;
  try {
    const a = Buffer.from(provided);
    const b = Buffer.from(ingestToken);
    tokenMatch = a.length === b.length && timingSafeEqual(a, b);
  } catch {
    tokenMatch = false;
  }
  if (!tokenMatch) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  // ── Size limit (early check via Content-Length header) ────────────────────
  const contentLength = parseInt(req.headers["content-length"] ?? "0", 10);
  if (contentLength > MAX_BODY_BYTES) {
    res.status(413).json({ error: "payload_too_large" });
    return;
  }

  // Accumulate raw body — express.json() is NOT applied to this router
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let oversize = false;

  req.on("data", (chunk: Buffer) => {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      oversize = true;
      return; // stop accumulating; still drain
    }
    chunks.push(chunk);
  });

  req.on("error", () => {
    res.status(400).json({ error: "read_error" });
  });

  req.on("end", () => {
    if (oversize) {
      res.status(413).json({ error: "payload_too_large" });
      return;
    }
    void processBody(Buffer.concat(chunks), res);
  });
});

async function processBody(raw: Buffer, res: Response): Promise<void> {
  const body = raw.toString("utf8").trim();

  // ── Parse body (JSON array or NDJSON) ─────────────────────────────────────
  let events: unknown[] = [];
  let malformed = 0;

  if (body.startsWith("[")) {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (Array.isArray(parsed)) {
        events = parsed;
      } else {
        malformed++;
      }
    } catch {
      malformed++;
    }
  } else {
    for (const rawLine of body.split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        events.push(JSON.parse(trimmed) as unknown);
      } catch {
        malformed++;
      }
    }
  }

  // ── Parse events, group accepted rows by app ───────────────────────────────
  interface InsertRow {
    appId: string;
    ts: Date;
    instance: string | null;
    region: string | null;
    level: string | null;
    line: string;
    bytes: number;
  }

  const byApp = new Map<string, InsertRow[]>();
  let dropped = 0;

  for (const ev of events) {
    const result = parseEvent(ev);

    if (result.kind === "malformed") { malformed++; continue; }
    if (result.kind === "proxy")     { dropped++;   continue; }

    const { data } = result;
    const appId = await resolveAppId(data.flyAppName);
    if (!appId) { dropped++; continue; }

    if (!checkRateLimit(appId)) { dropped++; continue; }

    const rows = byApp.get(appId);
    const row: InsertRow = {
      appId,
      ts: data.ts,
      instance: data.instance,
      region: data.region,
      level: data.level,
      line: data.line,
      bytes: data.bytes,
    };
    if (rows) {
      rows.push(row);
    } else {
      byApp.set(appId, [row]);
    }
  }

  // ── Batch INSERT per app ───────────────────────────────────────────────────
  let accepted = 0;

  for (const rows of byApp.values()) {
    if (rows.length === 0) continue;

    const valueClauses: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    for (const r of rows) {
      valueClauses.push(`($${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++})`);
      params.push(r.appId, r.ts, r.instance, r.region, r.level, r.line, r.bytes);
    }

    try {
      await pool.query(
        `INSERT INTO app_runtime_logs (app_id, ts, instance, region, level, line, bytes)
         VALUES ${valueClauses.join(", ")}`,
        params,
      );
      accepted += rows.length;
    } catch {
      dropped += rows.length;
    }
  }

  res.json({ accepted, dropped, malformed });
}
