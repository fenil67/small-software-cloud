import { pool } from "../db";
import type { PoolClient } from "pg";
import { testOverride } from "./testOverride";

export interface LimitViolation {
  limit: string;
  message: string;
  current: number;
  max: number;
  httpStatus: number;
}

/** Parses an env var as a positive integer; returns defaultVal if missing, empty, non-numeric, or < 1. */
function parseEnvInt(envVar: string, defaultVal: number): number {
  const raw = process.env[envVar];
  if (!raw) return defaultVal;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : defaultVal;
}

function getMaxAppsPerWorkspace(): number {
  return testOverride("MAX_APPS_PER_WORKSPACE") ?? parseEnvInt("MAX_APPS_PER_WORKSPACE", 3);
}

function getMaxDeploysPerDay(): number {
  return testOverride("MAX_DEPLOYS_PER_WORKSPACE_PER_DAY") ?? parseEnvInt("MAX_DEPLOYS_PER_WORKSPACE_PER_DAY", 30);
}

function isUnlimited(orgId: string): boolean {
  const ids = (process.env.UNLIMITED_WORKSPACE_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.includes(orgId);
}

/**
 * Checks concurrent and time-based deploy limits (no lock required).
 * Does NOT check app count — use checkAppCount inside withOrgAppLock for that.
 */
export async function checkDeployLimits(
  orgId: string,
): Promise<LimitViolation | null> {
  if (isUnlimited(orgId)) return null;

  // 1. Concurrent deployments
  const { rows: concurrent } = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM deployments d
     JOIN apps a ON a.id = d.app_id
     WHERE a.org_id = $1
       AND d.status IN ('queued', 'building', 'deploying')`,
    [orgId],
  );
  const concurrentCount = parseInt(concurrent[0].count);
  if (concurrentCount >= 3) {
    return { limit: "concurrent_deploys", message: "Maximum 3 concurrent deployments allowed.", current: concurrentCount, max: 3, httpStatus: 429 };
  }

  // 2. Hourly deploys (created_at is never NULL; started_at is NULL for queued rows)
  const { rows: hourly } = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM deployments d
     JOIN apps a ON a.id = d.app_id
     WHERE a.org_id = $1
       AND d.created_at > now() - INTERVAL '1 hour'`,
    [orgId],
  );
  const hourlyCount = parseInt(hourly[0].count);
  if (hourlyCount >= 10) {
    return { limit: "hourly_deploys", message: "Maximum 10 deployments per hour allowed.", current: hourlyCount, max: 10, httpStatus: 429 };
  }

  // 3. Daily deploys (rolling 24 h)
  const maxPerDay = getMaxDeploysPerDay();
  const { rows: daily } = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM deployments d
     JOIN apps a ON a.id = d.app_id
     WHERE a.org_id = $1
       AND d.created_at > now() - INTERVAL '24 hours'`,
    [orgId],
  );
  const dailyCount = parseInt(daily[0].count);
  if (dailyCount >= maxPerDay) {
    return {
      limit: "daily_deploys",
      message: `Deploy limit reached (${maxPerDay} per day). Try again later or email support@utir.dev.`,
      current: dailyCount,
      max: maxPerDay,
      httpStatus: 429,
    };
  }

  return null;
}

/**
 * Checks app count within an already-locked transaction client.
 * Returns a LimitViolation if the workspace is at or over its app limit.
 */
export async function checkAppCount(
  orgId: string,
  client: PoolClient,
): Promise<LimitViolation | null> {
  if (isUnlimited(orgId)) return null;
  const maxApps = getMaxAppsPerWorkspace();
  // Count apps that are active (deleted_at IS NULL) AND either have no deployments
  // OR have at least one deployment that is not 'failed'. Apps whose every deployment
  // has failed do not occupy a slot — the user should be able to retry freely.
  // Unless we kept its Fly app (it was built but did not start).
  const { rows } = await client.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM apps
     WHERE org_id = $1
       AND deleted_at IS NULL
       AND (
         NOT EXISTS (SELECT 1 FROM deployments WHERE app_id = apps.id)
         OR EXISTS  (SELECT 1 FROM deployments WHERE app_id = apps.id AND status != 'failed')
         OR (fly_app_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM deployments WHERE app_id = apps.id AND failure_stage = 'app_startup'))
       )`,
    [orgId],
  );
  const count = parseInt(rows[0].count);
  // Test-only delay: lets a concurrent request arrive and block on the lock,
  // so the race condition can be observed in tests.
  const raceDelayMs = testOverride("APP_COUNT_RACE_DELAY_MS");
  if (raceDelayMs) await new Promise<void>((r) => setTimeout(r, raceDelayMs));
  if (count >= maxApps) {
    return {
      limit: "app_count",
      message: `This workspace has reached its limit of ${maxApps} apps. Delete an app or email support@utir.dev to raise it.`,
      current: count,
      max: maxApps,
      httpStatus: 403,
    };
  }
  return null;
}

/**
 * Acquires a per-org row lock within a transaction and runs fn(client).
 * Guarantees that only one new-app creation per org can pass the app count
 * check at a time, preventing races where two parallel deploys both pass a
 * "2 of 3 apps used" check and both create new apps.
 *
 * Uses SELECT ... FOR UPDATE on the org row so Postgres serialises concurrent
 * new-app requests for the same org. The lock is released on COMMIT/ROLLBACK.
 */
export async function withOrgAppLock<T>(
  orgId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM orgs WHERE id = $1 FOR UPDATE", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
