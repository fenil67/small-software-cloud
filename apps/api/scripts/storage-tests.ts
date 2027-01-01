/**
 * ST: persistent storage (one volume per app) and 7-day soft delete.
 * Called from run-tests.ts. Fly is mocked by test-server.ts; the container
 * entrypoint runs for real, in a throwaway container without network.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import FormData from "form-data";
import type { Pool } from "pg";
import { generateApiKey } from "../src/lib/apiKeys";
import { generateDeployFiles } from "../src/services/dockerfileGen";
import { ENTRYPOINT_SCRIPT, resolveDockerfileStart } from "../src/services/appStorage";
import type { AppType } from "../src/services/appDetector";

interface Ctx {
  pool: Pool;
  ok: (label: string) => void;
  fail: (label: string, detail?: string) => void;
  request: (method: string, path: string, opts?: any) => Promise<{ status: number; body: unknown }>;
  buildZip: (files: Record<string, string>) => Promise<Buffer>;
  pollDeployment: (id: string, key: string) => Promise<{ status: string; failure_stage: string | null; failure_message: string | null }>;
}
interface FlyCall { fn: string; arg: string; body?: Record<string, any> }

const NODE: AppType = { kind: "node", packageManager: "npm", startCommand: "node index.js", hasBuildScript: false, skipPrune: false };

export async function runStorageTests({ pool, ok, fail, request, buildZip, pollDeployment }: Ctx): Promise<void> {
  const check = (cond: boolean, label: string, detail: unknown = "") =>
    cond ? ok(`ST: ${label}`) : fail(`ST: ${label}`, (typeof detail === "string" ? detail : JSON.stringify(detail) ?? "").slice(0, 500));

  // ── Generated files ─────────────────────────────────────────────────────────
  async function generate(type: AppType, files: Record<string, string> = {}, secrets: string[] = []) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssc-storage-"));
    try {
      for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), content);
      }
      const r = await generateDeployFiles(dir, "ssc-st", type, "app-id", undefined, secrets, [], "st", undefined, "ord");
      const toml = fs.readFileSync(path.join(dir, "fly.toml"), "utf8");
      const containers = JSON.parse(toml.match(/machine_config = '''(.*)'''/)![1]).containers as Array<Record<string, any>>;
      return {
        toml, log: r.storageLog ?? "",
        dockerfile: fs.readFileSync(path.join(dir, "Dockerfile"), "utf8"),
        hasScript: fs.existsSync(path.join(dir, "ssc-entrypoint.sh")),
        proxy: containers.find((c) => c.name === "proxy")!, app: containers.find((c) => c.name === "app")!,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const MOUNTS = '[mounts]\n  source = "utir_data"\n  destination = "/data"\n  initial_size = "1gb"\n';
  const python: AppType = { kind: "python", server: "gunicorn", entrypoint: "app:app" };
  for (const [name, type] of [["node", NODE], ["python", python]] as const) {
    const g = await generate(type, { "requirements.txt": "flask\n" });
    check(g.toml.includes(MOUNTS) && g.app.env.DATA_DIR === "/data", `${name} app gets [mounts] and DATA_DIR=/data`, g.toml);
    check(!g.toml.includes("auto_extend") && !g.toml.includes("snapshot"), `${name}: no volume auto-extension, Fly's snapshot defaults kept`, g.toml);
    check(g.toml.includes('primary_region = "ord"'), `${name}: primary_region is the volume's region`, g.toml);
    check(!("mounts" in g.proxy) && !JSON.stringify(g.proxy).includes("/data") && !("DATA_DIR" in g.proxy.env), `${name}: proxy container has no mount and no DATA_DIR`, g.proxy);
    check(g.hasScript && g.dockerfile.includes('ENTRYPOINT ["/bin/sh","/ssc-entrypoint.sh","root"]'), `${name}: starts through the storage entrypoint`, g.dockerfile);
  }
  for (const type of [{ kind: "static" }, { kind: "static-build", packageManager: "npm", outputDir: "dist" }] as AppType[]) {
    const g = await generate(type, { "index.html": "x", "data/a.json": "{}" });
    check(!g.toml.includes("[mounts]") && !g.toml.includes("DATA_DIR") && !g.hasScript && !g.dockerfile.includes("/data"), `${type.kind} site gets no volume, DATA_DIR or entrypoint`, g.toml + g.dockerfile);
  }
  {
    const link = "ln -s /data/app-data data";
    const KEPT = "Your app's data/ folder and /data are kept between deploys.";
    const withData = await generate(NODE, { "data/board.json": "{}" });
    check(withData.dockerfile.includes(link) && withData.log === KEPT, "a data/ folder is linked to the volume", withData);
    for (const [name, type] of [["node", NODE], ["node with build", { ...NODE, hasBuildScript: true }], ["python", python]] as const) {
      const g = await generate(type as AppType, { "requirements.txt": "flask\n" });
      check(g.dockerfile.includes(link) && g.log === KEPT, `${name}: no data/ folder in the project → linked anyway, and the log says so`, g);
    }
    const dataFile = await generate(NODE, { data: "just a file" });
    check(!dataFile.dockerfile.includes(link) && dataFile.log.includes("a file named data"), "a file named data → no link, and the log says so", dataFile);
    const customNone = await generate({ kind: "dockerfile" }, { Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCMD ["node","s.js"]\n' });
    check(!customNone.dockerfile.includes(link) && customNone.log === "", "custom Dockerfile without data/ is not linked (unchanged)", customNone);
    const code = await generate(NODE, { "data/db.js": "module.exports = 1" });
    check(!code.dockerfile.includes(link) && code.log.includes("data/db.js"), "a data/ folder with code is left alone, and the deploy log says so", code.log);
    const own = await generate(NODE, {}, ["DATA_DIR"]);
    check(!("DATA_DIR" in own.app.env), "a DATA_DIR the user set themselves wins", own.app);

    const custom = await generate({ kind: "dockerfile" }, { "data/a.json": "{}", Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nCMD ["node","s.js"]\n' });
    check(custom.dockerfile.includes('ENTRYPOINT ["/bin/sh","/ssc-entrypoint.sh","node","docker-entrypoint.sh"]\nCMD ["node","s.js"]') && custom.dockerfile.includes(link), "custom Dockerfile keeps its user and command behind the entrypoint", custom.dockerfile);
    const unknown = "FROM ghcr.io/acme/base\nCMD [\"run\"]\n";
    const left = await generate({ kind: "dockerfile" }, { Dockerfile: unknown });
    check(left.dockerfile === unknown && left.toml.includes(MOUNTS) && left.log.includes("could not prepare"), "unknown base image: Dockerfile untouched, still mounted, log explains", left.log);
    check(resolveDockerfileStart("FROM node:20\nUSER $APP_USER\nCMD x") === null && resolveDockerfileStart("FROM node:20\nRUN x") === null, "a start that is not certain is not rewritten");
  }

  // ── The entrypoint itself ───────────────────────────────────────────────────
  {
    const run = (script: string, args: string[]) =>
      spawnSync("docker", ["run", "--rm", "-i", "--network", "none", ...args, "--entrypoint", "sh", "postgres:18.6", "-c", script],
        { input: ENTRYPOINT_SCRIPT, encoding: "utf8", timeout: 60_000 });
    const r = run(`
      cat > /e.sh; mkdir -p "/opt/utir/seed-data/sub dir" /data/app-data
      echo image > /opt/utir/seed-data/board.json; echo keep > "/opt/utir/seed-data/sub dir/a b.txt"; echo image > /opt/utir/seed-data/mine.json
      echo volume > /data/app-data/mine.json
      sh /e.sh postgres sh -c 'echo "uid=$(id -u) board=$(cat /data/app-data/board.json) mine=$(cat /data/app-data/mine.json) sub=$(cat "/data/app-data/sub dir/a b.txt")"; echo changed > /data/app-data/board.json; rm "/data/app-data/sub dir/a b.txt"'
      echo new > /opt/utir/seed-data/later.json
      sh /e.sh postgres sh -c 'echo "board=$(cat /data/app-data/board.json) later=$(cat /data/app-data/later.json) gone=$(ls "/data/app-data/sub dir" | wc -l)"; exit 7'
      echo "exit=$?"; echo "mode=$(stat -c %a:%U /data)"; head -c1 /data/.utir-seeded; echo
      setpriv --reuid=10001 --regid=10001 --clear-groups sh -c 'ls /data || echo proxy-denied'`, ["--tmpfs", "/data"]);
    const out = r.stdout ?? "";
    const all = `${out}${r.stderr ?? ""}${r.error ?? ""}`;
    check(/uid=[1-9]\d* board=image mine=volume sub=keep/.test(out), "first boot: seeds missing files, never overwrites, app user can write", all);
    check(out.includes("board=changed later=new gone=0"), "next boot: app's changes stay, new files are added, deleted files stay deleted", all);
    check(out.includes("exit=7"), "the app's exit code is passed on", all);
    check(out.includes("mode=700:postgres") && out.includes("proxy-denied"), "another user (the proxy) cannot open /data", all);
    check(out.includes("\n#\n"), "seed list is never empty (BusyBox grep -f)", all);
    // The generated RUN lines and the entrypoint together. Each boot starts from a
    // fresh /app and /opt/utir (a new image); only /data stays, as on a redeploy.
    const image = (dockerfile: string, files: string) => `
      rm -rf /app /opt/utir; mkdir /app; cd /app; ${files}
      ${dockerfile.split("\n").filter((l) => l.startsWith("RUN ") && (l.includes("/opt/utir"))).map((l) => `( ${l.slice(4)} ) || echo BUILD-FAILED`).join("\n      ")}`;
    const plain = (await generate(NODE)).dockerfile;
    const lk = run(`
      cat > /e.sh
      ${image(plain, "")}
      sh /e.sh postgres sh -c 'mkdir -p data && echo task1 > data/board.json; echo "link=$(readlink data)"'
      ${image(plain, "")}
      sh /e.sh postgres sh -c 'echo "after=$(cat data/board.json)"; echo task2 > data/board.json'
      ${image(plain, "mkdir data; echo project > data/board.json; echo seed > data/new.json")}
      sh /e.sh postgres sh -c 'echo "kept=$(cat data/board.json) seeded=$(cat data/new.json)"'
      ${image(plain, "mkdir data; echo code > data/gen.js")}
      sh /e.sh postgres sh -c 'echo "gen=$(cat data/gen.js) islink=$([ -L data ] && echo yes || echo no)"'`, ["--tmpfs", "/data"]);
    const lkAll = `${lk.stdout}${lk.stderr}`;
    check(lkAll.includes("link=/data/app-data") && lkAll.includes("after=task1"), "no data/ in the project: a file the app writes to ./data survives a redeploy", lkAll);
    check(lkAll.includes("kept=task2 seeded=seed"), "data/ added to the project later: seeded, app's file not overwritten", lkAll);
    check(lkAll.includes("gen=code islink=no") && !lkAll.includes("BUILD-FAILED"), "a data/ folder with code made by the build stays in the image", lkAll);
    // Custom Dockerfile that does not copy the project's data/ into the image.
    const notCopied = (await generate({ kind: "dockerfile" }, { "data/a.json": "{}", Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCOPY server.js ./\nCMD ["node","server.js"]\n' })).dockerfile;
    const cu = run(`
      cat > /e.sh
      ${image(notCopied, "")}
      sh /e.sh postgres sh -c 'mkdir -p /app/data && echo task1 > data/board.json; echo "link=$(readlink data)"'
      ${image(notCopied, "")}
      sh /e.sh postgres sh -c 'mkdir -p /app/data && echo "after=$(cat data/board.json)"'`, ["--tmpfs", "/data"]);
    const cuAll = `${cu.stdout}${cu.stderr}`;
    check(cuAll.includes("link=/data/app-data") && cuAll.includes("after=task1") && !cuAll.includes("cannot create") && !cuAll.includes("BUILD-FAILED"), "custom Dockerfile that does not copy data/: the app can create it, and it survives a redeploy", cuAll);
    const none = run("cat > /e.sh; sh /e.sh root echo started", []);
    check(none.status === 1 && !none.stdout.includes("started") && none.stderr.includes("not attached"), "without the volume the app does not start", none.stdout + none.stderr);
    const proxyDocker = fs.readFileSync(path.join(__dirname, "../../proxy/Dockerfile"), "utf8");
    check(/adduser[^\n]*-u 10001 utirproxy/.test(proxyDocker) && /^USER utirproxy$/m.test(proxyDocker), "proxy image runs as its own uid, not node's 1000");
  }

  // ── Deploys and soft delete ─────────────────────────────────────────────────
  const post = (p: string, body: unknown = {}) => request("POST", p, { body });
  const calls = async (fn?: string) =>
    ((await request("GET", "/test/fly-call-log")).body as { calls: FlyCall[] }).calls.filter((c) => !fn || c.fn === fn);
  const orgId = (await pool.query("INSERT INTO orgs (clerk_org_id, name, slug) VALUES ('st-org','st-org','st-org') RETURNING id")).rows[0].id as string;
  const ownerId = (await pool.query("INSERT INTO users (clerk_user_id, email) VALUES ('st-owner','st-owner@test.local') RETURNING id")).rows[0].id as string;
  const { fullKey, keyPrefix, keyHash } = generateApiKey();
  await pool.query("INSERT INTO api_keys (key_prefix, key_hash, org_id, created_by, name, scopes) VALUES ($1,$2,$3,$4,'st','{read,deploy,manage}')", [keyPrefix, keyHash, orgId, ownerId]);
  const headers = { Authorization: `Bearer ${fullKey}` };
  const server = await buildZip({ "package.json": '{"name":"st","scripts":{"start":"node index.js"}}', "index.js": "1", "data/board.json": "{}" });
  const site = await buildZip({ "index.html": "<h1>x</h1>" });
  const deploy = async (zip: Buffer, target: { app_name?: string; app_id?: string }) => {
    await post("/test/reset-fly-call-log");
    await post("/test/clear-flyctl-capture");
    const formData = new FormData();
    formData.append("code", zip, { filename: "app.zip", contentType: "application/zip" });
    for (const [k, v] of Object.entries(target)) formData.append(k, v);
    const r = await request("POST", "/v1/deployments/intake/zip", { headers, formData });
    const b = r.body as { app_id: string; deployment_id: string };
    if (r.status !== 202) throw new Error(`intake ${r.status} ${JSON.stringify(r.body)}`);
    return { appId: b.app_id, ...(await pollDeployment(b.deployment_id, fullKey)) };
  };
  const appRow = async (id: string) => (await pool.query("SELECT * FROM apps WHERE id=$1", [id])).rows[0];
  const hasStorage = async (id: string) => ((await request("GET", `/v1/apps/${id}`, { headers })).body as { has_storage: boolean }).has_storage;
  const flyctlConfig = async () => ((await request("GET", "/test/get-flyctl-capture")).body as { config: string }).config;
  const ONE = { id: "m1", state: "started", region: "ord", config: { image: "registry.fly.io/test-app:deployment-test-deploy-ref" } };
  const restore = (...args: string[]) => {
    const r = spawnSync("npx", ["ts-node", "--project", "tsconfig.json", "src/scripts/restore-deleted-app.ts", ...args], {
      cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, FLY_API_TOKEN: "test-token", FLY_API_BASE: `http://localhost:${process.env.TEST_PORT ?? "4099"}`, SSC_TEST: "1" },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };

  try {
    await post("/test/set-real-deploy", { enabled: true });
    await post("/test/set-flyctl-mode", { mode: "success" });
    await post("/test/set-machines", { machines: [] });

    const first = await deploy(server, { app_name: "st-app" });
    const id = first.appId;
    let vols = await calls("createVolume");
    check(first.status === "success" && vols.length === 1 && vols[0].body!.size_gb === 1 && vols[0].body!.name === "utir_data", "first deploy creates one 1 GB volume", { first, vols });
    check(vols[0]?.body!.region === "iad" && (await flyctlConfig()).includes('primary_region = "iad"'), "a new server app starts in iad: its volume and flyctl's primary_region", { vols, config: await flyctlConfig() });
    check((await hasStorage(id)) === true, "API reports has_storage for a server app");
    const fly = (await appRow(id)).fly_app_id as string;

    await post("/test/set-machines", { machines: [{ ...ONE, region: "iad", config: { ...ONE.config, mounts: [{ volume: "v" }] } }] });
    const second = await deploy(server, { app_id: id });
    const again = await calls();
    check(second.status === "success" && !again.some((c) => ["createVolume", "createFlyApp", "destroyMachine"].includes(c.fn)), "redeploy reuses the volume: no second create", again);

    await post("/test/set-fly-check-exists", { result: true, error: true });
    const flyDown = await deploy(server, { app_id: id });
    await post("/test/set-fly-check-exists", { result: true });
    check(flyDown.status === "failed" && flyDown.failure_stage === "provision" && (await appRow(id)).fly_app_id === fly && (await calls("createFlyApp")).length === 0, "Fly unreachable on redeploy: deploy fails, app and volume are not abandoned", flyDown);

    // An app from before this change: Fly app and machine exist, no volume.
    const oldId = (await pool.query("INSERT INTO apps (org_id, owner_id, name, slug, source_type, fly_app_id, subdomain, status) VALUES ($1,$2,'st-old','st-old','zip','ssc-st-old','https://ssc-st-old.fly.dev','running') RETURNING id", [orgId, ownerId])).rows[0].id as string;
    await pool.query("INSERT INTO deployments (app_id, version, status, finished_at) VALUES ($1,1,'success',now())", [oldId]);
    check((await hasStorage(oldId)) === false, "existing app has no storage before its redeploy");
    await post("/test/set-machines", { machines: [ONE] });
    const old = await deploy(server, { app_id: oldId });
    vols = await calls("createVolume");
    const oldCalls = await calls();
    check(old.status === "success" && vols.length === 1 && vols[0].arg === "ssc-st-old" && vols[0].body!.region === "ord", "existing app's first redeploy creates the volume in its machine's region", { old, vols });
    check(!oldCalls.some((c) => ["createFlyApp", "destroyFlyApp", "destroyMachine"].includes(c.fn)) && (await appRow(oldId)).fly_app_id === "ssc-st-old", "existing app keeps its Fly app; its machine is left for flyctl to replace", oldCalls);
    check((await flyctlConfig()).includes('primary_region = "ord"') && (await flyctlConfig()).includes(MOUNTS), "flyctl gets the mount and the volume's region", await flyctlConfig());
    check((await hasStorage(oldId)) === true, "existing app has storage after its redeploy");
    await post("/test/set-machines", { machines: [ONE, { ...ONE, id: "m2" }] });
    await deploy(server, { app_id: oldId });
    check((await calls("destroyMachine")).map((c) => c.body!.machineId).join() === "m2" && (await calls("createVolume")).length === 0, "a second machine is removed, not given a second volume", await calls());
    check((await flyctlConfig()).includes('primary_region = "ord"') && (await calls("createVolume")).length === 0, "an app with its volume in ord stays in ord on its next deploy, without a second volume", { calls: await calls("createVolume"), config: await flyctlConfig() });

    await post("/test/set-machines", { machines: [] });
    const web = await deploy(site, { app_name: "st-site" });
    check(web.status === "success" && (await calls("createVolume")).length === 0 && (await hasStorage(web.appId)) === false, "static site deploys without a volume", web);
    check((await flyctlConfig()).includes('primary_region = "iad"') && !(await flyctlConfig()).includes("[mounts]"), "a new static site starts in iad", await flyctlConfig());

    // Delete
    await post("/test/set-machines", { machines: [ONE] });
    await pool.query("INSERT INTO app_access (app_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [id, ownerId]);
    await pool.query("INSERT INTO pending_access (app_id, email) VALUES ($1,'st-guest@test.local')", [id]);
    const slots = async () => Number((await pool.query("SELECT count(*) FROM apps WHERE org_id=$1 AND deleted_at IS NULL", [orgId])).rows[0].count);
    const before = await slots();
    await post("/test/reset-fly-call-log");
    const del = await request("DELETE", `/v1/apps/${id}`, { headers });
    const delCalls = (await calls()).map((c) => c.fn).filter((f) => f !== "listMachines");
    check(del.status === 200 && (del.body as { data_kept_days: number }).data_kept_days === 7, "delete reports 7 days", del);
    check(delCalls.join() === "cordonMachine,stopMachine", "delete cordons and stops the machine, and destroys nothing", delCalls);
    const access = (await pool.query("SELECT (SELECT count(*) FROM app_access WHERE app_id=$1) + (SELECT count(*) FROM pending_access WHERE app_id=$1) AS n", [id])).rows[0].n;
    check(Number(access) === 0, "delete revokes all access, pending invites included", String(access));
    check((await request("GET", `/v1/apps/${id}`, { headers })).status === 404 && (await slots()) === before - 1, "deleted app is gone from the API and its slot is free");

    const reuse = await deploy(server, { app_name: "st-app" });
    const reused = await appRow(reuse.appId);
    check(reuse.status === "success" && reuse.appId !== id && reused.slug === "st-app" && reused.fly_app_id !== fly, "the name can be reused, with a new Fly app", reused);

    // Restore
    const goneId = (await pool.query("INSERT INTO apps (org_id, name, slug, source_type, fly_app_id, deleted_at) VALUES ($1,'st-gone','st-gone','zip','ssc-st-gone',now()) RETURNING id", [orgId])).rows[0].id as string;
    await post("/test/set-fly-app-missing", { flyAppId: "ssc-st-gone", missing: true });
    const list = restore();
    check(list.code === 0 && list.out.includes(id), "restore script without arguments lists the app", list.out);
    check(!list.out.includes(goneId) && /\d+ more not restorable: their Fly app no longer exists/.test(list.out), "restore list hides an app whose Fly app is gone", list.out);
    await post("/test/set-fly-app-missing", { flyAppId: "ssc-st-gone", missing: false });
    await pool.query("DELETE FROM apps WHERE id=$1", [goneId]);
    const taken = restore("--app", id, "--apply");
    check(taken.code === 1 && taken.out.includes("is used by live app") && (await appRow(id)).deleted_at !== null, "restore refuses while a live app has the name", taken.out);
    await request("DELETE", `/v1/apps/${reuse.appId}`, { headers });
    await post("/test/reset-fly-call-log");
    const dry = restore("--app", id);
    check(dry.code === 0 && dry.out.includes("DRY RUN") && (await appRow(id)).deleted_at !== null && (await calls()).length === 0, "restore dry run changes nothing", dry.out);
    const applied = restore("--app", id, "--apply");
    const onCalls = (await calls()).map((c) => c.fn).join();
    const back = await appRow(id);
    check(applied.code === 0 && back.deleted_at === null && back.fly_app_id === fly && back.volume_id !== null, "restore --apply brings the app back with its volume", applied.out);
    check(onCalls === "uncordonMachine,startMachine", "restore uncordons and starts the machine", onCalls);
    check((await pool.query("SELECT 1 FROM app_access WHERE app_id=$1 AND user_id=$2", [id, ownerId])).rowCount === 1, "restore gives the creator access again");
    check((await pool.query("SELECT 1 FROM activity_events WHERE app_id=$1 AND event_type='app.restored'", [id])).rowCount === 1, "restore is in the activity log");

    // Reaper
    await post("/test/set-stop-machine-fail", { fail: true });
    const delFail = await request("DELETE", `/v1/apps/${id}`, { headers });
    await post("/test/set-stop-machine-fail", { fail: false });
    check(delFail.status === 200 && (await appRow(id)).machines_stopped_at === null, "Fly failing to stop does not undo the delete");
    const purge = async (age: string) => {
      await pool.query("UPDATE apps SET deleted_at = now() - $2::interval WHERE id=$1", [id, age]);
      await post("/test/reset-fly-call-log");
      await post("/test/run-deleted-app-reaper");
      return (await calls("destroyFlyApp")).filter((c) => c.arg === fly).length;
    };
    check((await purge("6 days 23 hours")) === 0 && (await appRow(id)).fly_purged_at === null, "reaper keeps the Fly app before 7 days");
    check((await appRow(id)).machines_stopped_at !== null, "reaper retries stopping the machines");
    await pool.query("UPDATE apps SET fly_app_id=$1 WHERE id=$2", [fly, oldId]);
    check((await purge("8 days")) === 0, "reaper never destroys a Fly app a live app uses");
    await pool.query("UPDATE apps SET fly_app_id='ssc-st-old' WHERE id=$1", [oldId]);
    await post("/test/set-fly-destroy-failures", { times: 1 });
    check((await purge("7 days 1 hour")) === 1 && (await appRow(id)).fly_purged_at === null, "a failed destroy is kept for the next run");
    check((await purge("7 days 1 hour")) === 1 && (await appRow(id)).fly_purged_at !== null, "reaper destroys the Fly app and volume after 7 days");
    check((await purge("9 days")) === 0, "a purged app is not destroyed twice");
    const late = restore("--app", id, "--apply");
    check(late.code === 1 && late.out.includes("cannot be restored"), "restore refuses after 7 days", late.out);

    // Deleted while deploying. "after flyctl": the delete lands but flyctl still finishes.
    const deleteDuring = async (mode: string, del: () => Promise<unknown>) => {
      await post("/test/set-flyctl-mode", { mode });
      const formData = new FormData();
      formData.append("code", server, { filename: "app.zip", contentType: "application/zip" });
      formData.append("app_id", oldId);
      const { deployment_id } = (await request("POST", "/v1/deployments/intake/zip", { headers, formData })).body as { deployment_id: string };
      const read = async () => (await pool.query("SELECT status, failure_stage FROM deployments WHERE id=$1", [deployment_id])).rows[0];
      for (let i = 0; i < 100 && (await read()).status !== "deploying"; i++) await new Promise((r) => setTimeout(r, 50));
      await post("/test/reset-fly-call-log");
      await del();
      for (let i = 0; i < 200 && (await read()).status === "deploying"; i++) await new Promise((r) => setTimeout(r, 50));
      return { ...(await read()), fns: (await calls()).map((c) => c.fn) };
    };
    const late2 = await deleteDuring("silent_then_success", () => pool.query("UPDATE apps SET deleted_at=now() WHERE id=$1", [oldId]));
    check(late2.status === "failed" && late2.failure_stage === "app_deleted" && late2.fns.includes("stopMachine") && !late2.fns.includes("destroyFlyApp"), "deleted app whose deploy still finishes is stopped again", late2);
    await pool.query("UPDATE apps SET deleted_at=NULL WHERE id=$1", [oldId]);
    const raced = await deleteDuring("hang", () => request("DELETE", `/v1/apps/${oldId}`, { headers }));
    check(raced.status === "failed" && raced.fns.includes("stopMachine") && !raced.fns.includes("destroyFlyApp"), "deleting during a deploy ends the deploy and keeps the data", raced);
  } finally {
    await post("/test/set-flyctl-mode", { mode: "success" });
    await post("/test/set-real-deploy", { enabled: false });
    await post("/test/set-stop-machine-fail", { fail: false });
    await post("/test/set-fly-destroy-failures", { times: 0 });
    await post("/test/set-fly-check-exists", { result: true });
    await post("/test/set-machines", { machines: [{ id: "test-machine-1", config: ONE.config }] });
    await pool.query("DELETE FROM orgs WHERE id=$1", [orgId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id=$1", [ownerId]).catch(() => {});
  }
}
