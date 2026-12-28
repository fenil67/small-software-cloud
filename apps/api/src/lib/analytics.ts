/**
 * Product analytics (PostHog), fed by the activity log. Off without POSTHOG_KEY.
 *
 * activityLog.ts hands over the id of a row it wrote. A timer later reads those
 * rows and sends them, so no request or deploy waits for this, and a row that was
 * rolled back or deduplicated never becomes an event.
 *
 * Uses the capture API directly: posthog-node needs Node 22.22, we run Node 20.
 * https://posthog.com/docs/api/capture-v1
 */

import { randomUUID } from "crypto";
import { pool } from "../db";
import { safeErr } from "./safeErr";

const EVENT_NAMES: Record<string, string> = {
  "clerk.user_created": "user_signed_up",
  "clerk.org_created": "workspace_created",
  "deploy.started": "deploy_started",
  "deploy.succeeded": "deploy_succeeded",
  "deploy.failed": "deploy_failed",
  "access.granted": "app_shared",
  "app.visit": "shared_app_opened",
  "email.otp_signed_in": "shared_app_opened",
};

const FLUSH_MS = 5_000;
const TIMEOUT_MS = 3_000;
const MAX_QUEUE = 1_000;
const MAX_BATCH = 100;
const MAX_TRIES = 3; // the row may belong to a transaction that is still open
const MAX_TRIES_NEW_USER = 120; // about 10 min: users.id exists after the first dashboard visit

interface Pending { id: string; tries: number }
let queue: Pending[] = [];
let timer: NodeJS.Timeout | null = null;
let flushing: Promise<void> | null = null;
let failing = false;

/** Called for every activity row that was written. Never throws, never waits. */
export function trackActivity(activityId: string | undefined, eventType: string): void {
  if (!process.env.POSTHOG_KEY || !activityId || !Object.hasOwn(EVENT_NAMES, eventType)) return;
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push({ id: activityId, tries: 0 });
  schedule();
}

function schedule(): void {
  if (timer || queue.length === 0) return;
  timer = setTimeout(() => {
    timer = null;
    void flushAnalytics();
  }, FLUSH_MS);
  timer.unref();
}

/** Sends what is waiting. Never throws. Also called once on shutdown. */
export function flushAnalytics(): Promise<void> {
  flushing ??= flush()
    .catch((err) => logOnce(safeErr(err)))
    .finally(() => {
      flushing = null;
      schedule();
    });
  return flushing;
}

function logOnce(reason: string): void {
  if (!failing) console.error("[analytics] events dropped:", reason);
  failing = true;
}

// ── Allowlist ─────────────────────────────────────────────────────────────────

const oneOf = (...values: string[]) => (v: unknown) => values.includes(v as string);
const ALLOWED: Record<string, (v: unknown) => boolean> = {
  source: oneOf("cli", "mcp", "dashboard"),
  app_type: oneOf("dockerfile", "node", "python", "static", "static-build"),
  error_code: (v) => typeof v === "string" && /^[a-z][a-z_]{0,39}$/.test(v),
  first_deploy: (v) => typeof v === "boolean",
};

/** Everything not listed above, or with an unexpected value, is dropped. */
export function allowedProperties(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([k, v]) => Object.hasOwn(ALLOWED, k) && ALLOWED[k](v)));
}

// ── Reading the rows ──────────────────────────────────────────────────────────

interface Row {
  id: string;
  event_type: string;
  occurred_at: Date;
  source: string | null;
  app_type: string | null;
  error_code: string | null;
  user_id: string | null;
  first_deploy: boolean;
  counts_as_open: boolean;
}

// user_id: the person who acted; for an API key, the person who created it.
// first_deploy: the app had no successful deploy before this one.
// counts_as_open: the visitor is not the owner, first visit of this app that UTC day.
const ROWS_SQL = `
  SELECT e.id, e.event_type, e.occurred_at, u.id AS user_id,
    CASE WHEN e.actor_type = 'user' AND e.actor_key_id IS NULL THEN 'dashboard' END AS source,
    e.metadata->>'app_type' AS app_type,
    e.metadata->>'error_code' AS error_code,
    NOT EXISTS (
      SELECT 1 FROM deployments d WHERE d.app_id = e.app_id AND d.status = 'success' AND d.id::text <> e.target_id
        AND d.created_at < e.occurred_at
    ) AS first_deploy,
    a.owner_id IS DISTINCT FROM u.id AND NOT EXISTS (
      SELECT 1 FROM activity_events p
      WHERE p.app_id = e.app_id AND p.event_type IN ('app.visit', 'email.otp_signed_in')
        AND (p.actor_user_id = u.id OR lower(p.metadata->>'email') = lower(u.email))
        AND p.occurred_at >= date_trunc('day', e.occurred_at, 'UTC')
        AND (p.occurred_at, p.id) < (e.occurred_at, e.id)
    ) AS counts_as_open
  FROM activity_events e
  LEFT JOIN api_keys k ON k.id = e.actor_key_id
  LEFT JOIN apps a ON a.id = e.app_id
  LEFT JOIN users u ON CASE
    WHEN e.event_type IN ('clerk.user_created', 'clerk.org_created') THEN u.clerk_user_id = e.metadata->>'clerk_user_id'
    WHEN e.event_type = 'email.otp_signed_in' THEN lower(u.email) = lower(e.metadata->>'email')
    ELSE u.id = COALESCE(e.actor_user_id, k.created_by)
  END
  WHERE e.id = ANY($1::uuid[])`;

async function flush(): Promise<void> {
  const key = process.env.POSTHOG_KEY;
  if (!key || queue.length === 0) return;
  const taken = queue.splice(0, MAX_BATCH);
  const { rows } = await pool.query<Row>(ROWS_SQL, [taken.map((p) => p.id)]);
  const byId = new Map(rows.map((r) => [r.id, r]));

  const batch: object[] = [];
  for (const p of taken) {
    const row = byId.get(p.id);
    if (!row?.user_id) {
      // Not committed yet, or the new user has no users row yet.
      const newUser = row?.event_type.startsWith("clerk.");
      if ((!row || newUser) && ++p.tries < (newUser ? MAX_TRIES_NEW_USER : MAX_TRIES)) queue.push(p);
      continue;
    }
    const event = EVENT_NAMES[row.event_type];
    if (event === "shared_app_opened" && !row.counts_as_open) continue;
    batch.push({
      event,
      uuid: row.id,
      distinct_id: row.user_id,
      timestamp: row.occurred_at.toISOString(),
      properties: {
        ...allowedProperties({
          ...(event.startsWith("deploy_") ? row : { source: event === "app_shared" ? row.source : null }),
        }),
        environment: environment(),
        $geoip_disable: true,
      },
    });
  }
  if (batch.length > 0) await send(key, batch);
}

function environment(): "production" | "staging" {
  return process.env.WEB_URL?.replace(/\/$/, "") === "https://app.utir.dev" ? "production" : "staging";
}

function host(): string {
  const fake = process.env.SSC_TEST === "1" ? process.env.POSTHOG_TEST_HOST : undefined;
  return fake ?? "https://us.i.posthog.com";
}

/** One attempt. If PostHog is slow or down, the batch is lost, nothing else. */
async function send(key: string, batch: object[]): Promise<void> {
  const now = new Date().toISOString();
  const res = await fetch(`${host()}/i/v1/analytics/events`, {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "User-Agent": "utir-api",
      "PostHog-Sdk-Info": "utir-api/1.0.0",
      "PostHog-Request-Id": randomUUID(),
      "PostHog-Attempt": "1",
      "PostHog-Request-Timestamp": now,
    },
    body: JSON.stringify({ created_at: now, batch }),
  });
  await res.body?.cancel();
  if (!res.ok) logOnce(`HTTP ${res.status}`);
  else failing = false;
}
