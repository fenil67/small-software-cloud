// ─── App types ───────────────────────────────────────────────────────────────

export interface App {
  id: string;
  name: string;
  slug: string;
  source_type: string;
  source_ref: string | null;
  fly_app_id: string | null;
  subdomain: string | null;
  created_at: string;
  suspended: boolean;
  status: "pending" | "building" | "running" | "stopped" | "failed" | "sleeping";
  latest_deployment_status: DeployStatus | "cancelled" | null;
  /** True when the app has its 1 GB of storage at /data. */
  has_storage?: boolean;
}

export type DeployStatus =
  | "queued"
  | "building"
  | "deploying"
  | "success"
  | "failed";

export interface Deployment {
  id: string;
  app_id: string;
  app_name: string;
  status: DeployStatus;
  version: number;
  started_at: string;
  finished_at: string | null;
  fly_machine_id: string | null;
  failure_stage: string | null;
  failure_message: string | null;
  error_code: string | null;
  app_startup_logs: string[] | null;
  url: string | null;
  stream_url: string;
}

/** Summary returned by GET /v1/apps/:id/deployments (last 50, newest first). */
export interface DeploymentSummary {
  id: string;
  status: DeployStatus;
  version: number;
  started_at: string | null;
  finished_at: string | null;
  failure_stage: string | null;
  failure_message: string | null;
  error_code: string | null;
  app_startup_logs: string[] | null;
}

/** Build log returned by GET /v1/apps/:id/deployments/:deploymentId/logs. */
export interface BuildLog {
  content: string;
  truncated: boolean;
  created_at: string;
}

export interface IntakeResponse {
  deployment_id: string;
  app_id: string;
  stream_url: string;
}

export interface DeployOptions {
  /** Redeploy an existing app by its internal ID. */
  appId?: string;
  /** Human-readable name for a new app (only used when appId is not set). */
  appName?: string;
  /** Gets the files of a local folder that were left out because they usually hold secrets, if any. Called before the upload. */
  onSecretsLeftOut?: (paths: string[]) => void;
}

// ─── App access types ─────────────────────────────────────────────────────────

export interface AccessUser {
  user_id: string;
  email: string;
  granted_at: string;
  /** The person who created the app. */
  is_owner?: boolean;
  /** The caller; for an API key, the person who created the key. */
  is_you?: boolean;
}

export interface ShareResult {
  status: "granted" | "pending";
  /** "queued" | "disabled" | "already_has_access" | "rate_limited_*" | "no_valid_app_url" */
  email_status?: string;
}

export interface PendingGrant {
  email: string;
  granted_at: string;
  is_owner?: boolean;
  is_you?: boolean;
}

export interface AccessList {
  users: AccessUser[];
  pending: PendingGrant[];
}

// ─── Env var types ────────────────────────────────────────────────────────────

export interface AppEnvVar {
  name: string;
  updated_at: string;
  updated_by_email: string | null;
  is_public: boolean;
  /** Only for public-prefixed names, and only when the API lets this caller see it. */
  public_value?: string;
}

export interface EnvApplyResult {
  updated: number;
}

// ─── SSE event types ──────────────────────────────────────────────────────────

export type DeployEvent =
  | { type: "log"; message: string }
  | { type: "status"; status: DeployStatus }
  | { type: "url"; url: string }
  | { type: "error"; stage: string; message: string }
  | { type: "done" };

// ─── Runtime log types ────────────────────────────────────────────────────────

export interface RuntimeLogEntry {
  id: string;
  ts: string;
  instance: string | null;
  region: string | null;
  level: string | null;
  line: string;
  source: "app" | "platform";
}
