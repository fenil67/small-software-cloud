export type DeployStatus =
  | "queued"
  | "building"
  | "deploying"
  | "success"
  | "failed"
  | "cancelled";

export type AppStatus =
  | "pending"
  | "building"
  | "running"
  | "stopped"
  | "failed"
  | "sleeping";

export interface App {
  id: string;
  name: string;
  slug: string;
  source_type: string | null;
  source_ref: string | null;
  fly_app_id: string | null;
  subdomain: string | null;
  created_at: string;
  suspended: boolean;
  status: AppStatus;
  latest_deployment_status: DeployStatus | null;
  last_deployed_at: string | null;
  /** True when the app has its 1 GB of storage at /data. */
  has_storage?: boolean;
}

export interface Deployment {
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

export interface ApiKey {
  id: string;
  name: string;
  key_prefix: string;
  scopes?: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  /** Admin-only: email of the user who created the key */
  created_by_email?: string | null;
}

export interface ApiKeyCreated extends ApiKey {
  key: string;
}

// Raw shapes returned by GET /v1/apps/:id/access
export interface AppAccessUser {
  user_id: string;
  email: string;
  granted_at: string;
}

export interface AppPending {
  email: string;
  granted_at: string;
}

export interface AppAccessResponse {
  users: AppAccessUser[];
  pending: AppPending[];
}

// Normalized client shape used by AppDetailClient
export interface AppAccess {
  email: string;
  display_name: string | null;
  granted_at: string;
  status: "active" | "pending";
}

export interface MeResponse {
  is_admin: boolean;
  open_alert_count: number | null;
  pending_invitations_count?: number;
  /** Our internal users.id; null if it could not be read. */
  user_id?: string | null;
  /** Private beta: false until this person's request is approved. */
  can_create_workspace?: boolean;
  /** True until this person confirms being 18+ and accepts the current Terms and Privacy Policy. */
  terms_required?: boolean;
}

export interface BetaRequest {
  id: string;
  first_name: string;
  last_name: string;
  email: string;
  phone_e164: string;
  phone_country: string;
  phone_verified: boolean;
  building: string;
  ai_tool: string;
  company: string | null;
  age_confirmed_at: string | null;
  terms_accepted_at: string | null;
  policy_version: string;
  contact_consent_at: string | null;
  status: "pending" | "approved" | "declined";
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SharedApp {
  app_id: string;
  app_name: string;
  url: string | null;
  org_name: string;
  granted_at: string | null;
  status: 'active' | 'pending';
}

export type EmailInviteStatus =
  | "queued"
  | "disabled"
  | "rate_limited_recipient"
  | "rate_limited_sender"
  | "already_has_access"
  | "no_valid_app_url";

export interface AdminStats {
  people: number;
  people_joined_this_week: number;
  workspaces: number;
  workspaces_with_teammates: number;
  apps: { total: number; live: number; suspended: number };
  deploys_today: { total: number; failed: number };
  visits_today: number;
  refused_today: number;
  watchdog: { apps_checked: number; last_checked_at: string } | null;
  discord_configured: boolean;
  email_sending_configured: boolean;
  deploy_series: Array<{ date: string; succeeded: number; failed: number }>;
  open_alerts: Array<{
    id: string;
    kind: string;
    app_id: string | null;
    app_name: string | null;
    owner_email: string | null;
    created_at: string;
    detail: Record<string, unknown>;
  }>;
}

export interface AdminApp {
  id: string;
  name: string;
  org_id: string;
  fly_app_id: string | null;
  suspended: boolean;
  suspended_at: string | null;
  suspend_reason: string | null;
  owner_email: string | null;
  org_name: string | null;
  last_visit_at: string | null;
  latest_deployment_status: string | null;
  cpu_pct: number | null;
  traffic_bytes_24h: number | null;
}

export interface AdminUser {
  id: string;
  email: string;
  created_at: string;
  workspace_count: number;
  app_count: number;
}

export interface AdminWorkspace {
  id: string;
  name: string;
  clerk_org_id: string;
  created_at: string;
  deleted_at: string | null;
  deleted: boolean;
  member_count: number;
  app_count: number;
}

export interface AdminListResponse<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  pages: number;
}

export interface AdminAppsPagedResponse {
  apps: AdminApp[];
  total: number;
  page: number;
  limit: number;
  pages: number;
}

export interface ActivityEvent {
  id: string;
  event_type: string;
  actor_type: string;
  actor_user_id: string | null;
  actor_email: string | null;
  actor_key_id: string | null;
  org_id: string | null;
  app_id: string | null;
  app_name: string | null;
  target_id: string | null;
  ip: string | null;
  user_agent: string | null;
  metadata: Record<string, unknown>;
  occurred_at: string;
  request_id: string | null;
}

export interface ActivityListResponse {
  events: ActivityEvent[];
  next_cursor: string | null;
}

export interface WorkspaceDeletePreview {
  apps: number;
  keys: number;
  pending_invites: number;
}

export interface DeleteMeResponse {
  deleted: boolean;
  clerk_deleted: boolean;
}

export interface DeleteMeBlockedResponse {
  error: "sole_admin_blocked";
  message: string;
  workspaces: Array<{ id: string; name: string }>;
}

export interface ActivitySummaryItem {
  event_type: string;
  count_24h: number;
  count_7d: number;
}

export interface WorkspaceMember {
  userId: string;
  role: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  joinedAt: string;
}

export interface WorkspaceInvitation {
  id: string;
  emailAddress: string;
  role: string;
  createdAt: string;
}

export interface WorkspaceMembersResponse {
  members: WorkspaceMember[];
  invitations: WorkspaceInvitation[];
}

export interface WorkspaceOwnInvitation {
  id: string;
  orgId: string;
  workspaceName: string;
  email: string;
  role: string;
  inviterName: string;
  inviterEmail: string;
  createdAt: string;
  expiresAt: string;
}

export interface MyInvitationsResponse {
  invitations: WorkspaceOwnInvitation[];
}

export interface BuildLog {
  content: string;
  truncated: boolean;
  created_at: string;
}

/** An env var change that is saved but not live yet. Never carries a value. */
export interface PendingEnvChange {
  name: string;
  removed: boolean;
}

export interface AppEnvVar {
  name: string;
  updated_at: string;
  updated_by_email: string | null;
}

export interface RuntimeLogEntry {
  id: string;
  ts: string;
  instance: string | null;
  region: string | null;
  level: string | null;
  line: string;
  source: "app" | "platform";
}

export interface RuntimeLogsResponse {
  logs: RuntimeLogEntry[];
  next_before: string | null;
}
