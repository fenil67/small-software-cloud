/**
 * EP: environment changes that are staged but not live (app_env_pending).
 * Called from run-tests.ts. Fly is mocked by test-server.ts; the CLI runs for real.
 * MCP is covered in mcp-tools-tests.ts (MT-2).
 */
import path from "path";
import { spawnSync } from "child_process";
import FormData from "form-data";
import type { Pool } from "pg";
import { generateApiKey } from "../src/lib/apiKeys";
import { clearEnvPending, takeEnvSnapshot } from "../src/lib/envPending";

interface Ctx {
  pool: Pool;
  ok: (label: string) => void;
  fail: (label: string, detail?: string) => void;
  request: (method: string, path: string, opts?: any) => Promise<{ status: number; body: unknown }>;
  buildZip: (files: Record<string, string>) => Promise<Buffer>;
  pollDeployment: (id: string, key: string) => Promise<{ status: string }>;
  withCliNodePath: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

const SENTINEL = "SENTINEL_VALUE_EP_9f3";

export async function runEnvPendingTests({ pool, ok, fail, request, buildZip, pollDeployment, withCliNodePath }: Ctx): Promise<void> {
  const check = (cond: boolean, label: string, detail: unknown = "") =>
    cond ? ok(`EP: ${label}`) : fail(`EP: ${label}`, (JSON.stringify(detail) ?? "").slice(0, 400));
  const post = (p: string, body: unknown = {}) => request("POST", p, { body });

  const newOrg = async (n: string) =>
    (await pool.query("INSERT INTO orgs (clerk_org_id, name, slug) VALUES ($1,$1,$1) RETURNING id", [n])).rows[0].id as string;
  const orgId = await newOrg("ep-org");
  const otherOrgId = await newOrg("ep-other");
  await pool.query("INSERT INTO users (clerk_user_id, email) VALUES ('ep-admin','ep-admin@test.local'), ('ep-member','ep-member@test.local')");
  const newKey = async (org: string, scopes: string) => {
    const k = generateApiKey();
    await pool.query("INSERT INTO api_keys (key_prefix, key_hash, org_id, name, scopes) VALUES ($1,$2,$3,'ep-key',$4)", [k.keyPrefix, k.keyHash, org, scopes]);
    return k.fullKey;
  };
  const manageKey = await newKey(orgId, "{read,deploy,manage}");
  const bearer = (k: string) => ({ Authorization: `Bearer ${k}` });
  const readKey = bearer(await newKey(orgId, "{read}"));
  const otherKey = bearer(await newKey(otherOrgId, "{read,deploy,manage}"));
  const clerk = (user: string, role: string) => ({ "x-test-clerk-user-id": user, "x-test-clerk-org-id": "ep-org", "x-test-clerk-org-role": role });
  const admin = clerk("ep-admin", "org:admin");
  const member = clerk("ep-member", "org:member");
  const appId = (await pool.query("INSERT INTO apps (org_id, name, slug, source_type, fly_app_id) VALUES ($1,'ep-app','ep-app','zip','ssc-ep-app') RETURNING id", [orgId])).rows[0].id as string;
  const env = `/v1/apps/${appId}/env`;

  const bodies: string[] = []; // every pending/apply response, checked for values at the end
  const pendingAs = async (headers: Record<string, string>) => {
    const r = await request("GET", `${env}/pending`, { headers });
    bodies.push(JSON.stringify(r.body));
    return r;
  };
  const pending = async () =>
    ((await pendingAs(admin)).body as { pending: Array<{ name: string; removed: boolean }> }).pending.map((p) => p.name + (p.removed ? "-" : "")).join();
  const set = (name: string, headers: Record<string, string> = admin) => request("PUT", env, { headers, body: { name, value: SENTINEL } });
  const apply = async (headers: Record<string, string> = admin) => {
    await post("/test/reset-fly-call-log");
    const r = await request("POST", `${env}/apply`, { headers });
    bodies.push(JSON.stringify(r.body));
    const calls = ((await request("GET", "/test/fly-call-log")).body as { calls: Array<{ fn: string }> }).calls;
    return { status: r.status, body: r.body as { updated?: number; error?: string }, restarts: calls.filter((c) => c.fn === "updateFlyMachine").length };
  };
  const applied = async () =>
    (await pool.query("SELECT e.actor_type, u.clerk_user_id, e.metadata FROM activity_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.app_id=$1 AND e.event_type='env.applied'", [appId])).rows;
  const waitApplied = async (n: number) => {
    for (let i = 0; i < 40 && (await applied()).length < n; i++) await new Promise((r) => setTimeout(r, 25));
    return applied();
  };

  try {
    await post("/test/set-machines", { machines: [{ id: "m1", state: "started" }] });
    check((await pending()) === "", "nothing pending at first");
    await set("API_HOST"); await set("DB_URL"); await set("API_HOST");
    check((await pending()) === "API_HOST,DB_URL", "set in the dashboard → pending, once per name", await pending());

    // Who may look and who may apply
    check((await pendingAs(member)).status === 200 && (await pendingAs(readKey)).status === 200, "members and read keys can see pending names");
    check((await pendingAs(otherKey)).status === 404, "another workspace gets 404");
    for (const [who, h, want] of [["member", member, 403], ["read-only key", readKey, 403], ["another workspace", otherKey, 404]] as const) {
      const r = await apply(h);
      check(r.status === want && r.restarts === 0, `${who} cannot apply (${want}, no restart)`, r);
    }
    check((await pending()) === "API_HOST,DB_URL", "refused applies leave the changes pending");

    // Failure, then success
    await post("/test/set-update-fly-machine-fail", { fail: true });
    const failed = await apply();
    await post("/test/set-update-fly-machine-fail", { fail: false });
    check(failed.status === 502 && (await pending()) === "API_HOST,DB_URL", "Fly fails → changes stay pending", failed);
    await post("/test/set-machines", { machines: [] });
    const nothing = await apply();
    check(nothing.body.updated === 0 && (await pending()) === "API_HOST,DB_URL", "no machine to restart → changes stay pending", nothing);
    await post("/test/set-machines", { machines: [{ id: "m1", state: "started" }] });
    check((await applied()).length === 0, "nothing in the activity log until an apply worked");
    const done = await apply();
    check(done.status === 200 && done.restarts === 1 && (await pending()) === "", "apply → one restart for both changes, pending cleared", done);
    const log = await waitApplied(1);
    check(log.length === 1 && log[0].actor_type === "user" && log[0].clerk_user_id === "ep-admin", "apply is in the activity log with its actor", log);
    check(!JSON.stringify(log).includes(SENTINEL), "activity log has no values", log);

    await request("DELETE", `${env}/DB_URL`, { headers: admin });
    check((await pending()) === "DB_URL-", "removing a variable is pending too", await pending());

    // CLI
    const cli = (args: string[], input = "") => {
      const r = spawnSync(path.join(__dirname, "../node_modules/.bin/tsx"), [path.join(__dirname, "../../../packages/cli/src/index.ts"), "env", ...args], {
        env: withCliNodePath({ ...process.env, SSC_API_URL: `http://localhost:${process.env.TEST_PORT ?? "4099"}`, SSC_API_KEY: manageKey }),
        input, encoding: "utf8", timeout: 30_000,
      });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const cliSet = cli(["set", appId, "FROM_CLI"], SENTINEL);
    check(cliSet.code === 0 && (await pending()) === "DB_URL-,FROM_CLI", "set with the CLI → the dashboard sees it pending", cliSet);
    const cliApply = cli(["apply", appId]);
    check(cliApply.code === 0 && (await pending()) === "", "apply with the CLI clears pending", cliApply);
    const cliLog = await waitApplied(2);
    check(cliLog.length === 2 && cliLog.filter((e) => e.actor_type === "api_key").length === 1, "CLI apply is logged as an API key", cliLog);

    // A change made while an apply or deploy is running
    await set("API_HOST"); await set("OTHER");
    const snapshot = await takeEnvSnapshot(appId);
    await set("API_HOST"); await set("LATE");
    await clearEnvPending(appId, snapshot);
    check((await pending()) === "API_HOST,LATE", "a change made during an apply stays pending", await pending());

    // Deploy
    const zip = await buildZip({ "package.json": '{"name":"ep","scripts":{"start":"node index.js"}}', "index.js": "1" });
    const deploy = async (app = appId) => {
      const formData = new FormData();
      formData.append("code", zip, { filename: "app.zip", contentType: "application/zip" });
      formData.append("app_id", app);
      const r = await request("POST", "/v1/deployments/intake/zip", { headers: bearer(manageKey), formData });
      return pollDeployment((r.body as { deployment_id: string }).deployment_id, manageKey);
    };
    await post("/test/set-real-deploy", { enabled: true });
    await post("/test/set-flyctl-mode", { mode: "failure" });
    const bad = await deploy();
    check(bad.status === "failed" && (await pending()) === "API_HOST,LATE", "a failed deploy leaves changes pending", bad);
    await post("/test/set-flyctl-mode", { mode: "success" });
    const good = await deploy();
    check(good.status === "success" && (await pending()) === "", "a deploy clears pending", good);

    // An app without a Fly app: nothing can be saved
    const NOT_DEPLOYED = "This app isn't running on Utir yet. Deploy it once, then set its variables.";
    const newId = (await pool.query("INSERT INTO apps (org_id, name, slug, source_type) VALUES ($1,'ep-new','ep-new','zip') RETURNING id", [orgId])).rows[0].id as string;
    const newEnv = `/v1/apps/${newId}/env`;
    const saved = async () => (await pool.query("SELECT (SELECT string_agg(name, ',' ORDER BY name) FROM app_env_vars WHERE app_id=$1) AS vars, (SELECT string_agg(name, ',' ORDER BY name) FROM app_env_pending WHERE app_id=$1) AS pending", [newId])).rows[0];
    const isNone = (s: { vars: string | null; pending: string | null }) => s.vars === null && s.pending === null;
    const flyCalls = async () => ((await request("GET", "/test/fly-call-log")).body as { calls: Array<{ fn: string; arg: string; body?: { name?: string } }> }).calls;
    await post("/test/reset-fly-call-log");
    for (const [what, r] of [
      ["set", await request("PUT", newEnv, { headers: admin, body: { name: "FIRST", value: SENTINEL } })],
      ["set of a public variable", await request("PUT", newEnv, { headers: admin, body: { name: "VITE_FIRST", value: "public" } })],
      ["remove", await request("DELETE", `${newEnv}/FIRST`, { headers: admin })],
      ["apply", await request("POST", `${newEnv}/apply`, { headers: admin })],
    ] as const) {
      const b = r.body as { error?: string; message?: string };
      check(r.status === 409 && b.error === "app_not_deployed" && b.message === NOT_DEPLOYED, `${what} without a Fly app → 409 with the message`, r);
    }
    check(isNone(await saved()) && (await flyCalls()).length === 0, "nothing stored, nothing pending, Fly not called", await saved());
    check((await pool.query("SELECT 1 FROM activity_events WHERE app_id=$1 AND event_type LIKE 'env.%'", [newId])).rowCount === 0, "the refused set is not in the activity log");
    const refused = await request("PUT", newEnv, { headers: member, body: { name: "FIRST", value: "x" } });
    check(refused.status === 403, "a member still gets 403, not 409", refused);
    const cliNew = cli(["set", newId, "FIRST"], SENTINEL);
    check(cliNew.code === 1 && cliNew.out.includes(NOT_DEPLOYED) && !cliNew.out.includes(SENTINEL), "the CLI shows the message", cliNew);

    // Names left from before: a first deploy that failed took the values with it
    await pool.query("INSERT INTO app_env_vars (app_id, name, public_value) VALUES ($1,'GHOST',NULL), ($1,'VITE_KEPT','public')", [newId]);
    await pool.query("INSERT INTO app_env_pending (app_id, name) VALUES ($1,'GHOST'), ($1,'VITE_KEPT'), ($1,'GONE')", [newId]);
    await post("/test/reset-fly-call-log");
    const firstDeploy = await deploy(newId);
    const after = await saved();
    check(firstDeploy.status === "success" && after.vars === "VITE_KEPT" && after.pending === null, "a later deploy does not show a variable without a value as live", { firstDeploy, after });
    check((await flyCalls()).filter((c) => c.fn === "setFlySecret").map((c) => c.body?.name).join() === "VITE_KEPT", "a public value we still have is set on the new Fly app", await flyCalls());
    let buildLog = ""; // saved just after the deploy is marked as done
    for (let i = 0; i < 40 && !buildLog; i++) {
      buildLog = (await pool.query("SELECT l.content FROM deployment_build_logs l JOIN deployments d ON d.id = l.deployment_id WHERE d.app_id=$1", [newId])).rows[0]?.content ?? "";
      if (!buildLog) await new Promise((r) => setTimeout(r, 50));
    }
    check(buildLog.includes("Set them again after this deploy: GHOST"), "the deploy log names the variables to set again", buildLog.slice(0, 300));
    const nowSet = await request("PUT", newEnv, { headers: admin, body: { name: "FIRST", value: SENTINEL } });
    check(nowSet.status === 200 && (await saved()).pending === "FIRST", "after the first deploy, setting works", nowSet);
    await deploy(newId);
    check((await saved()).vars === "FIRST,VITE_KEPT" && (await saved()).pending === null, "a normal redeploy keeps every variable", await saved());

    await set("API_HOST");
    await pendingAs(admin);
    const row = (await pool.query("SELECT * FROM app_env_pending WHERE app_id=$1", [appId])).rows;
    check(row.length === 1 && !JSON.stringify(row).includes(SENTINEL) && !bodies.join().includes(SENTINEL), "values never appear in pending/apply responses or the table", row);
  } finally {
    await post("/test/set-flyctl-mode", { mode: "success" });
    await post("/test/set-real-deploy", { enabled: false });
    await post("/test/set-update-fly-machine-fail", { fail: false });
    await post("/test/set-machines", { machines: [{ id: "test-machine-1", config: { image: "registry.fly.io/test-app:deployment-test-deploy-ref" } }] });
    await pool.query("DELETE FROM orgs WHERE id = ANY($1::uuid[])", [[orgId, otherOrgId]]).catch(() => {});
    await pool.query("DELETE FROM users WHERE clerk_user_id IN ('ep-admin','ep-member')").catch(() => {});
  }
}
