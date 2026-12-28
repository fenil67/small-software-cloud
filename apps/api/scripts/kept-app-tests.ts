/**
 * KA: a first deploy that was built but did not start keeps its Fly app, so the
 * user can set variables and deploy again. Called from run-tests.ts; Fly is mocked.
 */
import path from "path";
import { spawnSync } from "child_process";
import FormData from "form-data";
import type { Pool } from "pg";
import { generateApiKey } from "../src/lib/apiKeys";

interface Ctx {
  pool: Pool;
  ok: (label: string) => void;
  fail: (label: string, detail?: string) => void;
  request: (method: string, path: string, opts?: any) => Promise<{ status: number; body: unknown }>;
  buildZip: (files: Record<string, string>) => Promise<Buffer>;
  pollDeployment: (id: string, key: string) => Promise<{ status: string; failure_stage?: string | null; failure_message?: string | null }>;
  withCliNodePath: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

const IMAGE = "registry.fly.io/test-app:deployment-test-deploy-ref";

export async function runKeptAppTests({ pool, ok, fail, request, buildZip, pollDeployment, withCliNodePath }: Ctx): Promise<void> {
  const check = (cond: boolean, label: string, detail: unknown = "") =>
    cond ? ok(`KA: ${label}`) : fail(`KA: ${label}`, (JSON.stringify(detail) ?? "").slice(0, 500));
  const post = (p: string, body: unknown = {}) => request("POST", p, { body });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const orgs: string[] = [];
  const newOrg = async (slug: string) => {
    const id = (await pool.query("INSERT INTO orgs (clerk_org_id, name, slug) VALUES ($1,$1,$1) RETURNING id", [slug])).rows[0].id as string;
    orgs.push(id);
    const k = generateApiKey();
    await pool.query("INSERT INTO api_keys (key_prefix, key_hash, org_id, name, scopes) VALUES ($1,$2,$3,'ka-key','{read,deploy,manage}')", [k.keyPrefix, k.keyHash, id]);
    return k.fullKey;
  };
  const key = await newOrg("ka-org");
  const key2 = await newOrg("ka-org-2"); // 10 deploys per hour per workspace
  const auth = (k: string) => ({ Authorization: `Bearer ${k}` });

  const zip = await buildZip({ "package.json": '{"name":"ka","scripts":{"start":"node index.js"}}', "index.js": "1" });
  const intake = (k: string, fields: Record<string, string>) => {
    const formData = new FormData();
    formData.append("code", zip, { filename: "app.zip", contentType: "application/zip" });
    for (const [n, v] of Object.entries(fields)) formData.append(n, v);
    return request("POST", "/v1/deployments/intake/zip", { headers: auth(k), formData });
  };
  type Result = "ok" | "app_crashed" | "app_not_responding" | "build_fails";
  const deploy = async (k: string, fields: Record<string, string>, result: Result) => {
    await post("/test/set-flyctl-mode", { mode: result === "build_fails" ? "failure" : "success" });
    if (result === "app_crashed" || result === "app_not_responding") {
      await post("/test/set-next-startup-result", { outcome: result, firstCrashLine: "Error: DATABASE_URL is not set" });
    }
    await post("/test/reset-fly-call-log");
    const r = await intake(k, fields);
    const { deployment_id, app_id } = r.body as { deployment_id: string; app_id: string };
    if (r.status !== 202) return { http: r.status, id: "", status: "", stage: "", message: JSON.stringify(r.body), fns: [] as string[] };
    const d = await pollDeployment(deployment_id, k);
    await sleep(400); // cleanup runs after the deployment is marked failed
    return { http: 202, id: app_id, status: d.status, stage: d.failure_stage, message: d.failure_message ?? "", fns: await fns() };
  };
  const fns = async () => ((await request("GET", "/test/fly-call-log")).body as { calls: Array<{ fn: string }> }).calls.map((c) => c.fn);
  const row = async (id: string) =>
    (await pool.query("SELECT a.fly_app_id, a.volume_id, a.suspended_at, c.token_hash, c.pending_token_hash FROM apps a LEFT JOIN proxy_credentials c ON c.app_id = a.id WHERE a.id=$1", [id])).rows[0];
  const hint = (id: string) =>
    `\nIf your app needs environment variables (like DATABASE_URL), set them now with \`npx @utir/ssc env set ${id} NAME\`, then deploy again.`;

  try {
    await post("/test/set-real-deploy", { enabled: true });
    await post("/test/set-workspace-limits", { maxApps: 50, maxDeploysPerDay: 500 });
    await post("/test/set-machines", { machines: [{ id: "ka-m1", state: "started", config: { image: IMAGE } }] });

    // First deploy crashes
    const first = await deploy(key, { app_name: "ka-crash" }, "app_crashed");
    const kept = await row(first.id);
    check(first.status === "failed" && first.stage === "app_startup", "first deploy crashes → failed at app_startup", first);
    check(!!kept.fly_app_id && !!kept.volume_id && !!kept.token_hash, "Fly app, volume and proxy credentials are kept", kept);
    check(!first.fns.includes("destroyFlyApp") && !first.fns.includes("destroyMachine"), "nothing is destroyed", first.fns);
    check(first.message.startsWith("Your app crashed on startup: Error: DATABASE_URL is not set") && first.message.endsWith(hint(first.id)), "the message adds the env line with the real app id", first.message);
    check(first.message.length <= 500, "the message fits the dashboard's 500 characters");
    const list = (await request("GET", "/v1/apps", { headers: auth(key) })).body as Array<{ id: string; latest_deployment_status: string }>;
    check(list.find((a) => a.id === first.id)?.latest_deployment_status === "failed", "the dashboard list has it as failed", list);

    // Set a variable
    const env = `/v1/apps/${first.id}/env`;
    const set = await request("PUT", env, { headers: auth(key), body: { name: "DATABASE_URL", value: "x" } });
    const pending = async () => ((await request("GET", `${env}/pending`, { headers: auth(key) })).body as { pending: Array<{ name: string }> }).pending.map((p) => p.name).join();
    check(set.status === 200 && (await pending()) === "DATABASE_URL", "env set on the kept app → 200 and pending", set);

    // Same command again, by name: a crash, then a build failure, then success
    const crashAgain = await deploy(key, { app_name: "ka-crash" }, "app_not_responding");
    check(crashAgain.id === first.id && crashAgain.message.endsWith(hint(first.id)) && (await row(first.id)).fly_app_id === kept.fly_app_id, "deploying the same name again uses the kept app; still has the env line", crashAgain);
    const buildFail = await deploy(key, { app_id: first.id }, "build_fails");
    check(buildFail.status === "failed" && !buildFail.fns.includes("destroyFlyApp") && (await row(first.id)).fly_app_id === kept.fly_app_id, "a later build failure does not remove the kept Fly app", buildFail);
    check(!buildFail.message.includes("env set"), "a build failure has no env line", buildFail.message);
    const good = await deploy(key, { app_name: "ka-crash" }, "ok");
    const live = await row(first.id);
    check(good.status === "success" && good.id === first.id && live.fly_app_id === kept.fly_app_id && !good.fns.includes("createFlyApp"), "redeploy uses the same Fly app", { good, live });
    check(live.volume_id === kept.volume_id && !good.fns.includes("createVolume"), "redeploy uses the same volume, no second one", { good, live });
    check(live.token_hash !== kept.token_hash && live.pending_token_hash === null, "the new proxy token takes over");
    const names = (await pool.query("SELECT name FROM app_env_vars WHERE app_id=$1", [first.id])).rows.map((r) => r.name).join();
    check((await pending()) === "" && names === "DATABASE_URL", "the variable is live after the redeploy", names);
    const later = await deploy(key, { app_id: first.id }, "app_crashed");
    check(later.stage === "app_startup" && !later.message.includes("env set"), "an app that was live before gets no env line", later.message);

    // CLI output
    await post("/test/set-next-startup-result", { outcome: "app_not_responding" });
    const dir = path.join(__dirname, "fixtures", "ka-app");
    const cli = spawnSync(path.join(__dirname, "../node_modules/.bin/tsx"), [path.join(__dirname, "../../../packages/cli/src/index.ts"), "deploy", dir, "--name", "ka-cli"], {
      env: withCliNodePath({ ...process.env, SSC_API_URL: `http://localhost:${process.env.TEST_PORT ?? "4099"}`, SSC_API_KEY: key }),
      encoding: "utf8", timeout: 30_000,
    });
    const cliId = (await pool.query("SELECT id FROM apps WHERE org_id=$1 AND slug='ka-cli'", [orgs[0]])).rows[0]?.id;
    check(cli.status === 1 && !!cliId && cli.stderr.includes(hint(cliId).trim()), "the CLI prints the env line", cli.stderr);

    // Build failure on the first deploy: cleanup as before
    const broken = await deploy(key2, { app_name: "ka-build" }, "build_fails");
    check(broken.status === "failed" && broken.fns.includes("destroyFlyApp") && (await row(broken.id)).fly_app_id === null, "first deploy fails to build → Fly app removed as before", broken);
    check(!broken.message.includes("env set"), "…and no env line, since set would be refused", broken.message);

    // Limit: the kept app takes a slot, the one without a Fly app does not
    await post("/test/set-workspace-limits", { maxApps: 1, maxDeploysPerDay: 500 });
    const second = await deploy(key2, { app_name: "ka-limit" }, "app_crashed");
    check(second.stage === "app_startup", "an app that failed to build takes no slot", second);
    const over = await intake(key2, { app_name: "ka-over" });
    check(over.status === 403 && (over.body as { error: string }).error === "app_count", "a kept app counts toward the app limit", over);
    const retry = await deploy(key2, { app_name: "ka-limit" }, "app_crashed");
    check(retry.http === 202 && retry.id === second.id, "at the limit, the kept app can still be deployed again", retry);
    await post("/test/set-workspace-limits", { maxApps: 50, maxDeploysPerDay: 500 });

    // Stalled deploys
    const stall = async (id: string) => {
      await pool.query("INSERT INTO deployments (app_id, version, status, started_at) VALUES ($1, 99, 'building', now() - INTERVAL '1 hour')", [id]);
      await post("/test/reset-fly-call-log");
      await post("/test/run-reap-stalled");
      return { destroyed: (await fns()).includes("destroyFlyApp"), fly: (await row(id)).fly_app_id };
    };
    const stalledKept = await stall(second.id);
    check(!stalledKept.destroyed && !!stalledKept.fly, "a stalled redeploy does not destroy the kept Fly app", stalledKept);
    const plainId = (await pool.query("INSERT INTO apps (org_id, name, slug, source_type, fly_app_id) VALUES ($1,'ka-stall','ka-stall','zip','ssc-ka-stall') RETURNING id", [orgs[1]])).rows[0].id as string;
    const stalledFirst = await stall(plainId);
    check(stalledFirst.destroyed && stalledFirst.fly === null, "a stalled first deploy is cleaned up, and takes no slot after", stalledFirst);

    // Watchdog
    const fly = (await row(second.id)).fly_app_id as string;
    const alerts = async () => (await pool.query("SELECT kind FROM watchdog_alerts WHERE app_id=$1", [second.id])).rows.map((r) => r.kind).join();
    const probe = async (mode: string, state: string, rounds = 1) => {
      await post("/test/set-machines", { machines: [{ id: "ka-m1", state, config: { image: IMAGE } }] });
      await post("/test/set-app-probe-mode", { flyAppId: fly, mode, appId: second.id });
      for (let i = 0; i < rounds; i++) await post("/test/run-probe-round");
    };
    await pool.query("DELETE FROM watchdog_alerts WHERE app_id=$1", [second.id]); // the alert of the deploy itself
    await pool.query("INSERT INTO app_runtime_logs (app_id, ts, line, bytes, source) SELECT $1, now() - i * INTERVAL '1 minute', 'app container exited with code 1', 32, 'platform' FROM generate_series(1,4) i", [second.id]);
    await post("/test/run-crash-loop-round");
    await probe("unreachable", "started", 4);
    await probe("unreachable", "stopped", 4);
    check((await alerts()) === "", "watchdog: no crash-loop or unreachable alerts for a kept app", await alerts());
    await probe("exposed-no-sig", "stopped");
    check((await row(second.id)).suspended_at === null, "watchdog: a stopped machine is not probed, so not woken");
    await probe("exposed-no-sig", "started");
    check((await row(second.id)).suspended_at !== null && (await alerts()) === "app_exposed_suspended", "watchdog: a kept app that answers without the proxy is still suspended", await alerts());
  } finally {
    await post("/test/clear-probe-state");
    await post("/test/set-flyctl-mode", { mode: "success" });
    await post("/test/set-real-deploy", { enabled: false });
    await post("/test/set-workspace-limits", { maxApps: 50, maxDeploysPerDay: 500 });
    await post("/test/set-machines", { machines: [{ id: "test-machine-1", config: { image: IMAGE } }] });
    await pool.query("DELETE FROM watchdog_alerts WHERE app_id IN (SELECT id FROM apps WHERE org_id = ANY($1::uuid[]))", [orgs]).catch(() => {});
    await pool.query("DELETE FROM orgs WHERE id = ANY($1::uuid[])", [orgs]).catch(() => {});
  }
}
