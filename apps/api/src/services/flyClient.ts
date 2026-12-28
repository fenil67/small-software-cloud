import axios from "axios";

/**
 * Thrown by every flyClient function on any HTTP error.
 * Carries only the HTTP status and a safe message — no request config,
 * no headers, no Authorization values.
 */
export class FlyApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "FlyApiError";
  }
}

const FLY_API_DEFAULT = "https://api.machines.dev/v1";

/**
 * Returns the Authorization header value for a Fly API token.
 * Tokens that start with "FlyV1 " are sent as-is (org tokens issued by Fly).
 * All other tokens are prefixed with "Bearer ".
 */
export function flyAuthHeader(token: string): string {
  return token.startsWith("FlyV1 ") ? token : `Bearer ${token}`;
}

/**
 * Resolves the base URL for Fly API calls.
 *
 * FLY_API_BASE is only honoured when the parsed hostname is exactly
 * localhost, 127.0.0.1, or ::1.  Any other value is dropped and the
 * production URL is used — in every environment — so a misconfigured or
 * injected env var cannot redirect FLY_API_TOKEN to an arbitrary host.
 *
 * Exported so tests can assert on the resolution logic without making real
 * network calls.
 */
export function resolveBaseUrl(): string {
  const override = process.env.FLY_API_BASE;
  if (!override) return FLY_API_DEFAULT;

  let hostname: string;
  try {
    hostname = new URL(override).hostname;
  } catch {
    console.error("[fly] ignoring FLY_API_BASE override");
    return FLY_API_DEFAULT;
  }

  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
    return override;
  }

  console.error("[fly] ignoring FLY_API_BASE override");
  return FLY_API_DEFAULT;
}

function makeClient() {
  const client = axios.create({
    baseURL: resolveBaseUrl(),
    headers: { Authorization: flyAuthHeader(process.env.FLY_API_TOKEN ?? "") },
    timeout: 30_000,
  });

  // ── Response interceptor: strip credentials before errors propagate ──────────
  // Without this, a logged Axios error contains the full request config including
  // "Authorization: Bearer <FLY_API_TOKEN>", which would appear in Railway logs,
  // Sentry, etc.  The interceptor replaces every Axios error with a FlyApiError
  // that carries only status + response body message.
  client.interceptors.response.use(
    (resp) => resp,
    (err: unknown) => {
      if (axios.isAxiosError(err)) {
        const status = err.response?.status ?? 0;
        const data = err.response?.data as Record<string, unknown> | undefined;
        const msg =
          typeof data?.error === "string" ? data.error :
          typeof data?.message === "string" ? data.message :
          `Fly API error (HTTP ${status})`;
        return Promise.reject(new FlyApiError(status, msg));
      }
      return Promise.reject(err);
    },
  );

  return client;
}

export async function createFlyApp(appName: string, orgSlug: string, network: string): Promise<void> {
  const client = makeClient();
  await client.post("/apps", { app_name: appName, org_slug: orgSlug, network });
}

export async function destroyFlyApp(appName: string): Promise<void> {
  const client = makeClient();
  try {
    await client.delete(`/apps/${appName}`);
  } catch (err: unknown) {
    // After the interceptor, errors are FlyApiError instances.
    // A 404 means the app was already deleted — treat as success.
    if (err instanceof FlyApiError && err.status === 404) return;
    throw err;
  }
}

export async function allocateFlyIp(appName: string): Promise<string> {
  const client = makeClient();
  const { data } = await client.post(`/apps/${appName}/allocate-shared-ipv4`);
  return data.address as string;
}

/**
 * Returns true if the named Fly app exists, false on 404.
 * Used by deployRunner to detect apps that were destroyed externally so it can
 * recreate them rather than failing with an unhelpful "app not found" error.
 */
export async function checkFlyAppExists(appName: string): Promise<boolean> {
  const client = makeClient();
  try {
    await client.get(`/apps/${appName}`);
    return true;
  } catch (err) {
    if (err instanceof FlyApiError && err.status === 404) return false;
    throw err;
  }
}

/** Shape shared by EGRESS_POLICY_BODY and LEGACY_EGRESS_POLICY_BODY. */
export interface EgressPolicyBody {
  name: string;
  selector: { all: boolean };
  rules: Array<{
    action: string;
    direction: string;
    ports: Array<{ protocol: string; port: number }>;
  }>;
}

/**
 * Full egress policy: DNS + HTTP/S + DB ports.
 * Applied to apps created on or after NETWORK_ISOLATION_CUTOFF (workspace 6PN
 * confirmed).  DB ports are safe because Fly blocks cross-6PN traffic, so apps
 * in different workspaces cannot reach each other over the private network.
 */
export const EGRESS_POLICY_BODY: EgressPolicyBody = {
  name: "ssc-default-egress",
  selector: { all: true },
  rules: [
    {
      action: "allow",
      direction: "egress",
      ports: [
        { protocol: "udp", port: 53 },
        { protocol: "tcp", port: 53 },
        { protocol: "tcp", port: 80 },
        { protocol: "tcp", port: 443 },
        // Database connections — public internet only; 6PN workspace isolation
        // prevents cross-tenant reach (Fly blocks cross-6PN traffic).
        { protocol: "tcp", port: 5432 },   // Postgres, Supabase, Neon
        { protocol: "tcp", port: 6543 },   // Supabase transaction pooler
        { protocol: "tcp", port: 3306 },   // MySQL, PlanetScale
        { protocol: "tcp", port: 27017 },  // MongoDB Atlas
        { protocol: "tcp", port: 6379 },   // Redis, Upstash
      ],
    },
  ],
};

/**
 * Legacy egress policy: DNS + HTTP/S only.
 * Applied to apps created before NETWORK_ISOLATION_CUTOFF that may be on the
 * default Fly org network rather than the workspace-specific 6PN.  DB ports are
 * withheld until the app is recreated with the correct network.
 */
export const LEGACY_EGRESS_POLICY_BODY: EgressPolicyBody = {
  name: "ssc-default-egress",
  selector: { all: true },
  rules: [
    {
      action: "allow",
      direction: "egress",
      ports: [
        { protocol: "udp", port: 53 },
        { protocol: "tcp", port: 53 },
        { protocol: "tcp", port: 80 },
        { protocol: "tcp", port: 443 },
      ],
    },
  ],
};

export async function createEgressPolicy(appName: string, body: EgressPolicyBody): Promise<void> {
  const client = makeClient();
  await client.post(`/apps/${appName}/network_policies`, body);
}

export interface FlyNetworkPolicy {
  id: string;
  name: string;
}

/** Lists all network policies for a Fly app. GET /apps/{name}/network_policies/ */
export async function listEgressPolicies(appName: string): Promise<FlyNetworkPolicy[]> {
  const client = makeClient();
  const { data } = await client.get<FlyNetworkPolicy[]>(`/apps/${appName}/network_policies`);
  return Array.isArray(data) ? data : [];
}

/** Deletes a network policy by id. DELETE /apps/{name}/network_policies/{id} */
export async function deleteEgressPolicy(appName: string, policyId: string): Promise<void> {
  const client = makeClient();
  try {
    await client.delete(`/apps/${appName}/network_policies/${policyId}`);
  } catch (err) {
    if (err instanceof FlyApiError && err.status === 404) return;
    throw err;
  }
}

/**
 * Creates or replaces the ssc-default-egress policy idempotently.
 * Order: list existing → create new → delete the old IDs (create-before-delete).
 *
 * Rationale: on Fly an app with no network policy has unrestricted egress, so
 * deleting before creating would open an exposure window. If create fails, nothing
 * is deleted and the existing restrictive policy stays. If a delete fails after a
 * successful create, the extra allow-only duplicate is logged and ignored — it is
 * a subset of the new policy, so no additional egress is opened.
 *
 * Returns { deleteErrors } so callers (e.g. the ops script) can surface partial failures.
 */
export async function upsertEgressPolicy(appName: string, body: EgressPolicyBody): Promise<{ deleteErrors: number }> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const self = require("./flyClient") as typeof import("./flyClient");
  // 1. Snapshot existing policies before creating the new one.
  const existing = await self.listEgressPolicies(appName);
  const toDelete = existing.filter((p) => p.name === body.name);
  // 2. Create the new policy.  If this throws, nothing is deleted.
  await self.createEgressPolicy(appName, body);
  // 3. Delete the old policies.  Failures are logged but do not throw.
  let deleteErrors = 0;
  for (const p of toDelete) {
    try {
      await self.deleteEgressPolicy(appName, p.id);
    } catch (err) {
      console.error(`[egress] delete policy ${p.id} for ${appName} failed: ${err instanceof Error ? err.message : String(err)}`);
      deleteErrors++;
    }
  }
  return { deleteErrors };
}

export interface FlyMachine {
  id: string;
  state?: string;
  region?: string;
  config?: {
    mounts?: Array<{ volume?: string; name?: string; path?: string }>;
    /** Docker image reference for this machine. Source: https://fly.io/docs/machines/api/machines-resource/#list-machines */
    image?: string;
  };
}

/**
 * A single event from a Fly machine's event history.
 * Source: MachineEvent in https://docs.machines.dev/openapi.json
 * Fields: type (launch, start, stop, exit, restart, update, …), status (the state the
 * machine moved to), source ("user" = API request, "flyd" = Fly's host, "proxy"),
 * timestamp in Unix milliseconds.
 */
export interface FlyMachineEvent {
  id: string;
  type: string;
  status: string;
  source?: string;
  timestamp: number; // Unix ms
}

/**
 * Returns the event history for a single Fly machine.
 * GET /v1/apps/{app_name}/machines/{machine_id}/events (limit: default 20, max 50)
 * Source: https://docs.machines.dev/openapi.json
 */
export async function getMachineEvents(
  appName: string,
  machineId: string,
): Promise<FlyMachineEvent[]> {
  const client = makeClient();
  const { data } = await client.get<FlyMachineEvent[]>(
    `/apps/${appName}/machines/${machineId}/events?limit=50`,
  );
  return Array.isArray(data) ? data : [];
}

/** Returns the list of machines for a Fly app. */
export async function listMachines(appName: string): Promise<FlyMachine[]> {
  const client = makeClient();
  const { data } = await client.get<FlyMachine[]>(`/apps/${appName}/machines`);
  return Array.isArray(data) ? data : [];
}

/** Force-destroys a specific machine so auto_start_machines cannot restart it. */
export async function destroyMachine(appName: string, machineId: string): Promise<void> {
  const client = makeClient();
  await client.delete(`/apps/${appName}/machines/${machineId}?force=true`);
}

/**
 * Cordon: the Fly Proxy stops sending requests to the machine, so
 * auto_start_machines cannot wake it. Uncordon reverses it.
 * POST /v1/apps/{app}/machines/{id}/cordon | /uncordon
 * Source: https://docs.fly.io/machines/api/machines-resource
 */
export async function cordonMachine(appName: string, machineId: string): Promise<void> {
  await makeClient().post(`/apps/${appName}/machines/${machineId}/cordon`);
}

export async function uncordonMachine(appName: string, machineId: string): Promise<void> {
  await makeClient().post(`/apps/${appName}/machines/${machineId}/uncordon`);
}

/** POST /v1/apps/{app}/machines/{id}/stop */
export async function stopMachine(appName: string, machineId: string): Promise<void> {
  await makeClient().post(`/apps/${appName}/machines/${machineId}/stop`, {});
}

/** POST /v1/apps/{app}/machines/{id}/start */
export async function startMachine(appName: string, machineId: string): Promise<void> {
  await makeClient().post(`/apps/${appName}/machines/${machineId}/start`);
}

// ── Volumes ───────────────────────────────────────────────────────────────────
// Source: https://docs.fly.io/machines/api/volumes-resource

export interface FlyVolume {
  id: string;
  name: string;
  state: string;
  region: string;
  size_gb?: number;
  attached_machine_id?: string | null;
}

/** GET /v1/apps/{app}/volumes */
export async function listVolumes(appName: string): Promise<FlyVolume[]> {
  const { data } = await makeClient().get<FlyVolume[]>(`/apps/${appName}/volumes`);
  return Array.isArray(data) ? data : [];
}

/**
 * POST /v1/apps/{app}/volumes. Snapshot fields are left out on purpose: Fly's
 * defaults (daily, kept 5 days) apply. `compute` makes Fly pick a host that has
 * room for the machine that will use the volume.
 */
export async function createVolume(
  appName: string,
  body: { name: string; region: string; size_gb: number; compute: { cpu_kind: string; cpus: number; memory_mb: number } },
): Promise<FlyVolume> {
  const { data } = await makeClient().post<FlyVolume>(`/apps/${appName}/volumes`, body);
  return data;
}

/**
 * Stages a Fly secret (no machine restart).
 * POST /v1/apps/{app_name}/secrets body: {"values": {"NAME": "value"}}
 * Returns {version: N, secrets: [{name, digest}]}.
 */
export async function setFlySecret(appName: string, name: string, value: string): Promise<void> {
  const client = makeClient();
  await client.post(`/apps/${appName}/secrets`, { values: { [name]: value } });
}

/**
 * Removes a Fly secret by name.
 * DELETE /v1/apps/{app_name}/secrets/{secret_name}
 */
export async function unsetFlySecret(appName: string, name: string): Promise<void> {
  const client = makeClient();
  try {
    await client.delete(`/apps/${appName}/secrets/${encodeURIComponent(name)}`);
  } catch (err) {
    // 404 means secret never existed — treat as success
    if (err instanceof FlyApiError && err.status === 404) return;
    throw err;
  }
}

// ── Multi-container machine types ─────────────────────────────────────────────

export interface FlyContainerSecret {
  env_var: string;
  name: string;
}

export interface FlyContainer {
  name: string;
  image?: string;
  env?: Record<string, string>;
  secrets?: FlyContainerSecret[];
  [key: string]: unknown;
}

export interface FlyMachineConfig {
  containers?: FlyContainer[];
  [key: string]: unknown;
}

export interface FlyMachineDetail {
  id: string;
  config: FlyMachineConfig;
  [key: string]: unknown;
}

/**
 * Returns a copy of machineConfig with the "app" container's secrets set to
 * exactly envVarNames (adds new, removes deleted).  Every other container
 * (including "proxy") is returned byte-for-byte unchanged.
 *
 * When no "app" container is present the config is returned unchanged —
 * the app was deployed before multi-container support was added.
 */
export function buildUpdatedConfig(
  machineConfig: FlyMachineConfig,
  envVarNames: string[],
): FlyMachineConfig {
  if (!machineConfig.containers || machineConfig.containers.length === 0) {
    return machineConfig;
  }
  const updatedContainers = machineConfig.containers.map((c): FlyContainer => {
    if (c.name !== "app") return c; // proxy and anything else: untouched
    // A DATA_DIR the user set themselves wins over the platform's.
    const env = { ...c.env };
    if (envVarNames.includes("DATA_DIR")) delete env.DATA_DIR;
    return {
      ...c,
      ...(c.env ? { env } : {}),
      secrets: envVarNames.map((n): FlyContainerSecret => ({ env_var: n, name: n })),
    };
  });
  return { ...machineConfig, containers: updatedContainers };
}

/**
 * Fetches the full detail for a single Fly machine.
 * GET /v1/apps/{app}/machines/{id}
 */
export async function getMachine(appName: string, machineId: string): Promise<FlyMachineDetail> {
  const client = makeClient();
  const { data } = await client.get<FlyMachineDetail>(`/apps/${appName}/machines/${machineId}`);
  return data;
}

/**
 * Issues a machine UPDATE (POST /v1/apps/{app}/machines/{id}) with body
 * { config }.  Container recreation injects the latest staged secrets at
 * startup.  POST .../restart only restarts the process inside the existing
 * container and does NOT pick up secrets staged after container creation.
 *
 * Fly's Update Machine API is POST, not PUT — PUT returns 404.
 * Docs: https://docs.machines.dev/machines/Machines_update.md
 *
 * body must be { config: FlyMachineConfig } — never the full machine response.
 */
export async function updateFlyMachine(
  appName: string,
  machineId: string,
  body: { config: FlyMachineConfig },
): Promise<void> {
  const client = makeClient();
  await client.post(`/apps/${appName}/machines/${machineId}`, body);
}

/**
 * Applies env-var secret mapping to every running machine:
 * 1. GET each machine to obtain its current config.
 * 2. Rebuild the "app" container's secrets to exactly envVarNames
 *    (add new, remove deleted).  Proxy container is left untouched.
 * 3. POST { config } — only the config sub-object, never the full machine
 *    response (which contains id, state, events, … that the update API
 *    does not accept and would cause a 422).
 *
 * Uses require() to call getMachine / updateFlyMachine through the exports
 * object so test stubs can intercept the calls.
 */
export async function updateFlyMachines(
  appName: string,
  envVarNames: string[],
): Promise<{ updated: number }> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const self = require("./flyClient") as typeof import("./flyClient");
  const machines = await self.listMachines(appName);
  if (machines.length === 0) return { updated: 0 };
  await Promise.all(
    machines.map(async (m) => {
      const detail = await self.getMachine(appName, m.id);
      const config = buildUpdatedConfig(detail.config, envVarNames);
      await self.updateFlyMachine(appName, m.id, { config });
    }),
  );
  return { updated: machines.length };
}
