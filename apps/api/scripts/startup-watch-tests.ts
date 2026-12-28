/**
 * SW: a deploy is judged by its own version, not by the one it replaces.
 * Runs the real watcher (not the mock) with real log ingest; Fly's API is stubbed.
 * All times are relative to the moment the deploy is requested.
 */
import FormData from "form-data";
import type { Pool } from "pg";
import { generateApiKey } from "../src/lib/apiKeys";
import { machineStartingId, newVersionStart } from "../src/services/deployRunner";

interface Ctx {
  pool: Pool;
  ok: (label: string) => void;
  fail: (label: string, detail?: string) => void;
  request: (method: string, path: string, opts?: any) => Promise<{ status: number; body: unknown }>;
  buildZip: (files: Record<string, string>) => Promise<Buffer>;
  pollDeployment: (id: string, key: string, timeoutMs?: number) => Promise<{ status: string; failure_message: string | null }>;
}
type Line = [ms: number, text: string];

const MACHINE = "0123456789abcd";
const TOKEN = "sw-ingest-token";
const EXIT = "app container exited with code 1";
const BOOT = "\u001b[32m INFO\u001b[0m Starting pilot (commit: 34806565)...";
const SHUTDOWN = [
  "Sending SIGKILL to remaining guest processes", "All remaining guest processes reaped",
  "Starting filesystem shutdown", "Guest filesystem shutdown complete",
].map((t) => `\u001b[32m INFO\u001b[0m ${t}`);
const OLD = "DATABASE_URL is missing";
const oldCrashes = (...at: number[]): Line[] => at.flatMap((ms): Line[] => [[ms, OLD], [ms + 1, EXIT]]);
/** What Fly records for a new version: our request, the host's own update, the start. */
const versionEvents = (launch: number, start: number) => [
  { type: "launch", status: "created", source: "user", at: launch },
  { type: "update", status: "stopped", source: "flyd", at: launch + 20 },
  { type: "start", status: "started", source: "flyd", at: start },
];

export async function runStartupWatchTests({ pool, ok, fail, request, buildZip, pollDeployment }: Ctx): Promise<void> {
  const check = (cond: boolean, label: string, detail: unknown = "") =>
    cond ? ok(`SW: ${label}`) : fail(`SW: ${label}`, (JSON.stringify(detail) ?? "").slice(0, 700));
  const post = (p: string, body: unknown = {}) => request("POST", p, { body });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const orgId = (await pool.query("INSERT INTO orgs (clerk_org_id, name, slug) VALUES ('sw-org','sw-org','sw-org') RETURNING id")).rows[0].id as string;
  const orgId2 = (await pool.query("INSERT INTO orgs (clerk_org_id, name, slug) VALUES ('sw-org-2','sw-org-2','sw-org-2') RETURNING id")).rows[0].id as string;
  const newKey = async (org: string) => {
    const k = generateApiKey();
    await pool.query("INSERT INTO api_keys (key_prefix, key_hash, org_id, name, scopes) VALUES ($1,$2,$3,'sw-key','{read,deploy,manage}')", [k.keyPrefix, k.keyHash, org]);
    return k.fullKey;
  };
  let key = await newKey(orgId); // 10 deploys per hour per workspace
  const zip = await buildZip({ "package.json": '{"name":"sw","scripts":{"start":"node index.js"}}', "index.js": "1" });

  const ingest = async (appId: string, t0: number, lines: Line[]) => {
    if (lines.length === 0) return;
    const name = (await pool.query("SELECT fly_app_id FROM apps WHERE id=$1", [appId])).rows[0].fly_app_id as string;
    const r = await request("POST", "/internal/logs/ingest", {
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: lines.map(([ms, message]) => ({
        event: { provider: "app" }, fly: { app: { instance: MACHINE, name }, region: "ord" }, message, timestamp: new Date(t0 + ms).toISOString(),
      })),
    });
    if ((r.body as { accepted?: number }).accepted !== lines.length) throw new Error(`ingest: ${JSON.stringify(r)}`);
  };

  interface Plan { appId?: string; name?: string; events?: ReturnType<typeof versionEvents>; eventsFail?: boolean; lines?: Line[]; upAt?: number; flyctlDelay?: number }
  const deploy = async ({ appId, name, events = [], eventsFail, lines = [], upAt, flyctlDelay = 0 }: Plan) => {
    // Some lines of the deploy before are dated a few seconds ahead.
    if (appId) await pool.query("DELETE FROM app_runtime_logs WHERE app_id=$1", [appId]);
    const t0 = Date.now();
    await post("/test/set-flyctl-output", { exitCode: 0, delaySeconds: flyctlDelay, outputLines: ["Updating existing machines in 'x' with rolling strategy", `[1/1] Updating ${MACHINE} [app]`] });
    // Newest first, as Fly sends them.
    await post("/test/set-machine-events", { fail: eventsFail, events: events.map(({ at, ...e }, i) => ({ id: `e${i}`, ...e, timestamp: t0 + at })).reverse() });
    await post("/test/set-app-health-mode", { mode: upAt === 0 ? "up" : "down" });
    const formData = new FormData();
    formData.append("code", zip, { filename: "app.zip", contentType: "application/zip" });
    if (appId) formData.append("app_id", appId); else formData.append("app_name", name!);
    const r = await request("POST", "/v1/deployments/intake/zip", { headers: { Authorization: `Bearer ${key}` }, formData });
    const { deployment_id, app_id } = r.body as { deployment_id: string; app_id: string };
    if (r.status !== 202) throw new Error(`intake: ${JSON.stringify(r)}`);
    if (!appId) for (let i = 0; i < 40 && !(await pool.query("SELECT fly_app_id FROM apps WHERE id=$1", [app_id])).rows[0].fly_app_id; i++) await sleep(25);
    await ingest(app_id, t0, lines);
    const up = !upAt ? undefined : setTimeout(() => void post("/test/set-app-health-mode", { mode: "up" }), Math.max(0, t0 + upAt - Date.now()));
    await pollDeployment(deployment_id, key, 20_000);
    clearTimeout(up);
    const d = (await request("GET", `/v1/deployments/${deployment_id}`, { headers: { Authorization: `Bearer ${key}` } })).body as Record<string, unknown>;
    return { appId: app_id, status: d.status, code: d.error_code, message: String(d.failure_message ?? "").split("\n")[0], output: d.app_startup_logs as string[] | null };
  };
  const alerts = async (appId: string) => {
    await post("/test/run-crash-loop-round");
    return (await pool.query("SELECT detail FROM watchdog_alerts WHERE app_id=$1 AND kind='crash_loop'", [appId])).rows;
  };

  try {
    // ── Pure functions ──
    const ev = (type: string, timestamp: number, source = "flyd") => ({ id: "x", type, status: "", source, timestamp });
    check(newVersionStart([ev("start", 60), ev("launch", 50, "user"), ev("exit", 45), ev("start", 20)], 10) === 60, "anchor: the first start after the launch, not an older start");
    check(newVersionStart([ev("update", 70), ev("start", 60), ev("update", 50, "user")], 10) === 60, "anchor: an update event from Fly's host after the start does not hide it");
    check(newVersionStart([ev("start", 90), ev("exit", 80), ev("start", 60), ev("launch", 50, "user")], 10) === 60, "anchor: a restart of the new version does not move it");
    check(newVersionStart([ev("launch", 50, "user"), ev("start", 20)], 10) === null && newVersionStart([ev("start", 6), ev("launch", 5, "user")], 10) === null && newVersionStart([], 10) === null, "anchor: none before the new version starts, or from an earlier deploy");
    const ids = [`Updating ${MACHINE} [app]`, `[1/2] Updating ${MACHINE}`, `Updating machine config for ${MACHINE}`, `> Machine ${MACHINE} [app] was created`, `Created machine ${MACHINE} [app]`];
    check(ids.every((l) => machineStartingId(l) === MACHINE), "flyctl lines that name a starting machine", ids.map(machineStartingId));
    const other = ["Updating existing machines in 'x' with rolling strategy", `Machine ${MACHINE} [app] update finished: success`, `Waiting for ${MACHINE} [app] to have state: started`, "Updating dependencies"];
    check(other.every((l) => machineStartingId(l) === null), "other flyctl and build lines do not", other.map(machineStartingId));

    await post("/test/set-real-deploy", { enabled: true });
    await post("/test/set-workspace-limits", { maxApps: 50, maxDeploysPerDay: 500 });
    await post("/test/set-verify-mode", { mode: "success" });
    await post("/test/set-disable-startup-mock", { disable: true });
    await post("/test/set-deploy-timeouts", { startupWatchMs: 2000 });
    await post("/test/set-machines", { machines: [{ id: MACHINE, state: "started" }] });
    await post("/test/set-log-ingest-token", { token: TOKEN });
    await post("/test/reset-ingest-state");

    // ── First deploy ──
    const first = await deploy({
      name: "sw-app", events: versionEvents(500, 700),
      lines: [
        [750, BOOT], [800, "connecting"], ...oldCrashes(900, 1000), [1100, "INFO Starting filesystem shutdown of my cache"], [1200, "last words"], [1201, " "],
        ...SHUTDOWN.map((t, i): Line => [1300 + i, t]),
      ],
    });
    check(first.code === "app_crashed" && first.message === "Your app crashed on startup: last words", "first deploy crashes → app_crashed; the headline is the newest app line, not blank and not Fly's shutdown", first);
    check(JSON.stringify(first.output) === JSON.stringify(["connecting", `${OLD} (repeated 2 times)`, "INFO Starting filesystem shutdown of my cache", "last words", " "]), "output is oldest first, without Fly's shutdown lines, with the app's similar line", first.output);
    const appId = first.appId;
    await pool.query("DELETE FROM watchdog_alerts WHERE app_id=$1", [appId]);

    // ── The reported bug ──
    // The build takes 6 s. No boot line, so that the anchor alone has to get it right.
    const fixed = await deploy({
      appId, flyctlDelay: 6, events: versionEvents(6200, 6300), upAt: 7200,
      lines: [...oldCrashes(1000, 3000, 5300, 5500, 5700), ...SHUTDOWN.map((t, i): Line => [6250 + i, t]), [6400, "listening"]],
    });
    check(fixed.status === "success", "old version crash-looped during the build, new version is healthy → success", fixed);
    const quiet = await alerts(appId);
    check(quiet.length === 0, "no crash_loop alert after the fixed redeploy", quiet);
    await sleep(1100);
    await ingest(appId, Date.now(), [[0, "new trouble"], [1, EXIT], [2, EXIT]]);
    const loud = await alerts(appId);
    check(loud.length === 1 && JSON.stringify(loud).includes("crashed 2 times") && JSON.stringify(loud).includes("new trouble"), "crashes after that deploy still raise one, counting only the new ones", loud);

    const both = await deploy({ appId, events: versionEvents(950, 1000), lines: [...oldCrashes(500, 600, 700), [1010, BOOT], [1100, "PORT is wrong"], [1101, EXIT], [1200, "PORT is wrong"], [1201, EXIT]] });
    check(both.code === "app_crashed" && both.message === "Your app crashed on startup: PORT is wrong" && JSON.stringify(both.output) === '["PORT is wrong (repeated 2 times)"]', "old and new version crash → app_crashed with only the new version's output", both);

    // ── Late old lines ──
    const late = await deploy({ appId, events: versionEvents(500, 700), lines: [...oldCrashes(750, 850), [1000, BOOT]], upAt: 1600 });
    check(late.status === "success", "old lines written just after the start, before the new machine's boot line → success", late);
    const lateNoBoot = await deploy({ appId, events: versionEvents(500, 700), lines: oldCrashes(750, 850, 2500), upAt: 1600 });
    check(lateNoBoot.status === "success", "the same without a boot line → success", lateNoBoot);
    const silent = await deploy({ appId, events: versionEvents(500, 700), lines: [...oldCrashes(750), [1000, BOOT], [1100, EXIT], [1200, EXIT]] });
    check(silent.code === "app_crashed" && !silent.message.includes(OLD) && !silent.output, "a new version that crashes without output does not get the old version's lines", silent);
    const bootFirst = await deploy({ appId, events: versionEvents(500, 900), lines: [[800, BOOT], [850, "too early"], [851, EXIT], [950, "too early"], [951, EXIT]] });
    check(bootFirst.code === "app_crashed" && bootFirst.message.endsWith("too early"), "a boot line just before the start event: the crash is found", bootFirst);

    key = await newKey(orgId2);
    const second = await deploy({ name: "sw-app-2", events: versionEvents(300, 400), upAt: 0 });
    const upWins = await deploy({ appId: second.appId, events: versionEvents(300, 400), lines: oldCrashes(6000, 6100, 6200), upAt: 0 });
    check(upWins.status === "success", "an app that answers is a success even with crash lines in the window", upWins);

    // ── No start yet, or no events ──
    const notStarted = await deploy({ appId: second.appId, events: versionEvents(300, 400).slice(0, 2), lines: oldCrashes(500, 7000, 7100) });
    check(notStarted.code === "app_not_responding" && !notStarted.output, "no start event yet → nothing is counted or shown", notStarted);
    const fallbackUp = await deploy({ appId: second.appId, eventsFail: true, flyctlDelay: 6, lines: oldCrashes(5500, 5600, 5700), upAt: 7200 });
    check(fallbackUp.status === "success", "events cannot be read → counts from flyctl's \"Updating\" line, not from the start of the build", fallbackUp);
    const fallbackCrash = await deploy({ appId: second.appId, eventsFail: true, lines: [...oldCrashes(600, 700), [1500, BOOT], [1600, "still broken"], [1601, EXIT], [1700, EXIT]] });
    check(fallbackCrash.code === "app_crashed" && fallbackCrash.message.endsWith("still broken"), "events cannot be read, new version crashes → app_crashed with its line", fallbackCrash);
  } finally {
    await post("/test/set-deploy-timeouts", { startupWatchMs: 60000 });
    await post("/test/set-disable-startup-mock", { disable: false });
    await post("/test/set-app-health-mode", { mode: "up" });
    await post("/test/set-machine-events", { events: [] });
    await post("/test/set-machines", { machines: [{ id: "test-machine-1" }] });
    await post("/test/set-flyctl-mode", { mode: "success" });
    await post("/test/set-real-deploy", { enabled: false });
    await post("/test/set-log-ingest-token", { token: null });
    await pool.query("DELETE FROM watchdog_alerts WHERE app_id IN (SELECT id FROM apps WHERE org_id = ANY($1::uuid[]))", [[orgId, orgId2]]).catch(() => {});
    await pool.query("DELETE FROM orgs WHERE id = ANY($1::uuid[])", [[orgId, orgId2]]).catch(() => {});
  }
}
