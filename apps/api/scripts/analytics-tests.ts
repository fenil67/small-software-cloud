/**
 * AN: product analytics (src/lib/analytics.ts). Called from run-tests.ts.
 * PostHog is faked by test-server.ts. The last part runs the module in this
 * process, for cases no route can produce.
 */
import crypto from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import FormData from "form-data";
import type { Pool } from "pg";
import { generateApiKey } from "../src/lib/apiKeys";

interface Ctx {
  pool: Pool;
  ok: (label: string) => void;
  fail: (label: string, detail?: string) => void;
  request: (method: string, path: string, opts?: any) => Promise<{ status: number; body: unknown }>;
  buildZip: (files: Record<string, string>) => Promise<Buffer>;
  pollDeployment: (id: string, key: string) => Promise<{ status: string }>;
}
interface Event { event: string; uuid: string; distinct_id: string; timestamp: string; properties: Record<string, unknown> }

const KEY = "phc_fake_for_tests";
const COMMON = { environment: "staging", $geoip_disable: true };

export async function runAnalyticsTests({ pool, ok, fail, request, buildZip, pollDeployment }: Ctx): Promise<void> {
  const check = (cond: boolean, label: string, detail: unknown = "") =>
    cond ? ok(`AN: ${label}`) : fail(`AN: ${label}`, (JSON.stringify(detail) ?? "").slice(0, 600));
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const post = (p: string, body: unknown = {}, headers: Record<string, string> = {}) => request("POST", p, { body, headers });

  const everything: string[] = []; // all payloads, searched for private data at the end
  const calls = async () => ((await request("GET", "/test/posthog-calls")).body as { calls: Array<{ headers: Record<string, string>; body: { batch: Event[] } }> }).calls;
  /** What was sent since the last call of set-posthog. */
  const sent = async (flush = true) => {
    if (flush) {
      await sleep(150); // activity rows are written after the response
      await post("/test/flush-analytics");
    }
    const all = await calls();
    everything.push(JSON.stringify(all));
    return all.flatMap((c) => c.body.batch);
  };
  const reset = (mode = "ok") => post("/test/set-posthog", { key: KEY, mode });
  const short = (events: Event[]) => events.map((e) => [e.event, e.distinct_id, e.properties]);

  const newUser = async (n: string) =>
    (await pool.query("INSERT INTO users (clerk_user_id, email) VALUES ($1, $1 || '@private.test') RETURNING id", [n])).rows[0].id as string;
  const [owner, creator, visitor] = [await newUser("an-owner"), await newUser("an-creator"), await newUser("an-visitor")];
  const orgId = (await pool.query("INSERT INTO orgs (clerk_org_id, name, slug) VALUES ('an-org','Secret Workspace','an-org') RETURNING id")).rows[0].id as string;
  const keyOf = async (user: string) => {
    const k = generateApiKey();
    await pool.query("INSERT INTO api_keys (key_prefix, key_hash, org_id, created_by, name, scopes) VALUES ($1,$2,$3,$4,'an-key','{read,deploy,manage}')", [k.keyPrefix, k.keyHash, orgId, user]);
    return k.fullKey;
  };
  const ownerKey = await keyOf(owner);
  const creatorKey = await keyOf(creator);
  const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
  const clerk = (user: string) => ({ "x-test-clerk-user-id": user, "x-test-clerk-org-id": "an-org", "x-test-clerk-org-role": "org:admin" });
  for (const n of ["an-owner", "an-creator", "an-visitor"]) await post("/test/set-clerk-user", { userId: n, email: `${n}@private.test` });

  const zip = await buildZip({ "package.json": '{"name":"an","scripts":{"start":"node index.js"}}', "index.js": "1" });
  const deploy = async (key: string, appId?: string) => {
    const formData = new FormData();
    formData.append("code", zip, { filename: "app.zip", contentType: "application/zip" });
    if (appId) formData.append("app_id", appId);
    else formData.append("app_name", "an-secret-app");
    const started = Date.now();
    const r = await request("POST", "/v1/deployments/intake/zip", { headers: bearer(key), formData });
    const { deployment_id, app_id } = r.body as { deployment_id: string; app_id: string };
    const { status } = r.status === 202 ? await pollDeployment(deployment_id, key) : { status: JSON.stringify(r) };
    return { status, appId: app_id, ms: Date.now() - started };
  };
  const share = (appId: string, email: string, headers: Record<string, string>) => request("POST", `/v1/apps/${appId}/access`, { headers, body: { email } });
  const webhook = async (type: string, data: unknown) => {
    const body = { type, data };
    const s = (await post("/test/sign-webhook-event", { body })).body as Record<string, string>;
    const send = () => post("/v1/webhooks/clerk", body, { "content-type": "application/json", "svix-id": s.svixId, "svix-timestamp": s.svixTimestamp, "svix-signature": s.svixSignature });
    return send;
  };

  let local: http.Server | undefined;
  const envBefore = { ...process.env };
  try {
    await post("/test/set-real-deploy", { enabled: true });
    await post("/test/set-flyctl-mode", { mode: "success" });
    await post("/test/set-machines", { machines: [{ id: "an-m1", state: "started", config: { image: "registry.fly.io/test-app:deployment-test-deploy-ref" } }] });

    // ── No key ──
    await post("/test/set-posthog", {});
    const quiet = await webhook("organization.created", { id: "org_an_quiet", name: "x", created_by: "an-owner" });
    check((await quiet()).status === 200 && (await sent()).length === 0, "without POSTHOG_KEY nothing is sent");
    await reset();
    check((await sent()).length === 0, "a key set later does not send older rows");

    // ── The same id as the dashboard ──
    const me = (await request("GET", "/v1/me", { headers: clerk("an-owner") })).body as { user_id?: string };
    check(me.user_id === owner, "GET /v1/me returns our users.id", me);

    // ── Sign-up and workspace ──
    const signUp = await webhook("user.created", { id: "an-new", email_addresses: [], first_name: "Ann" });
    await signUp();
    check((await sent()).length === 0, "a sign-up waits until the user has an internal id");
    const newId = await newUser("an-new");
    await signUp(); // Clerk repeats webhooks
    check(same(short(await sent()), [["user_signed_up", newId, COMMON]]), "user_signed_up once, with users.id, also when Clerk repeats the webhook", await calls());
    await reset();
    await (await webhook("organization.created", { id: "org_an_new", name: "Secret Workspace", created_by: "an-owner" }))();
    check(same(short(await sent()), [["workspace_created", owner, COMMON]]), "workspace_created once, for the person who created it", await calls());

    // ── Deploys ──
    await reset();
    const first = await deploy(ownerKey);
    let events = await sent();
    check(first.status === "success" && same(short(events), [
      ["deploy_started", owner, { first_deploy: true, ...COMMON }],
      ["deploy_succeeded", owner, { app_type: "node", first_deploy: true, ...COMMON }],
    ]), "first deploy: started and succeeded, once each", { first, events });
    const row = (await pool.query("SELECT event_type FROM activity_events WHERE id=$1 AND app_id=$2", [events[0]?.uuid, first.appId])).rows[0];
    check(row?.event_type === "deploy.started", "the event uuid is the id of the activity row, so PostHog can drop repeats", row);
    const headers = (await calls())[0].headers;
    check(headers.authorization === `Bearer ${KEY}` && headers["posthog-sdk-info"] === "utir-api/1.0.0" && !!headers["posthog-request-id"] && headers["posthog-attempt"] === "1" && !!headers["posthog-request-timestamp"], "sends the headers of the capture API", Object.keys(headers));
    check((await sent()).length === 2, "a second flush does not send them again");

    await reset();
    await post("/test/set-flyctl-mode", { mode: "failure" });
    const broken = await deploy(creatorKey, first.appId);
    await post("/test/set-flyctl-mode", { mode: "success" });
    events = await sent();
    const code = events[1]?.properties.error_code;
    check(broken.status === "failed" && typeof code === "string" && same(short(events), [
      ["deploy_started", creator, { first_deploy: false, ...COMMON }],
      ["deploy_failed", creator, { app_type: "node", error_code: code, first_deploy: false, ...COMMON }],
    ]), "failed deploy: counts for the person who created the API key, with an error code", { broken, events });

    // ── Sharing ──
    await reset();
    const shared = [await share(first.appId, "an-visitor@private.test", clerk("an-owner")), await share(first.appId, "someone@private.test", bearer(creatorKey))];
    check(shared.every((r) => r.status < 300) && same(short(await sent()), [
      ["app_shared", owner, { source: "dashboard", ...COMMON }],
      ["app_shared", creator, COMMON],
    ]), "app_shared for the person who shared, also with an API key", { shared, calls: await calls() });

    // ── PostHog slow or down ──
    for (const mode of ["hang", "error"]) {
      await reset(mode);
      const flushing = post("/test/flush-analytics");
      const d = await deploy(ownerKey, first.appId);
      await sleep(150);
      const started = Date.now();
      const running = post("/test/flush-analytics"); // PostHog is being called now
      await sleep(100);
      const health = await request("GET", "/v1/me", { headers: clerk("an-owner") });
      const waited = Date.now() - started;
      await Promise.all([flushing, running]);
      check(d.status === "success" && d.ms < 10_000 && health.status === 200 && waited < 1_500, `PostHog ${mode}: the deploy succeeds and requests do not wait`, { d, waited });
      check(Date.now() - started < 5_000 && (await calls()).length >= 1, `PostHog ${mode}: one attempt, given up after the timeout`, Date.now() - started);
      const count = (await calls()).length;
      await post("/test/flush-analytics");
      check((await calls()).length === count, `PostHog ${mode}: no retry`, count);
    }

    // ── Shutdown ──
    await reset();
    await share(first.appId, "late@private.test", clerk("an-owner"));
    await post("/test/trigger-shutdown", { gracePeriodMs: 0 });
    check((await sent(false)).filter((e) => e.event === "app_shared").length === 1, "waiting events are sent on shutdown", await calls());
    await post("/test/set-posthog", {});

    // ── In this process: visits, rollback, bounded queue ──
    let received: Event[] = [];
    local = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => { everything.push(body); received.push(...(JSON.parse(body) as { batch: Event[] }).batch); res.end("{}"); });
    });
    await new Promise<void>((r) => local!.listen(0, "127.0.0.1", r));
    process.env.SSC_TEST = "1";
    process.env.POSTHOG_KEY = KEY;
    process.env.POSTHOG_TEST_HOST = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
    const { trackActivity, flushAnalytics, allowedProperties } = await import("../src/lib/analytics");
    const { recordActivityInTx } = await import("../src/lib/activityLog");
    type Input = Parameters<typeof recordActivityInTx>[1];
    const record = async (input: Partial<Input>, end = "COMMIT") => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await recordActivityInTx(c, { actorType: "user", appId: first.appId, ip: "203.0.113.9", metadata: {}, ...input } as Input);
        await c.query(end);
      } finally { c.release(); }
    };
    const flushed = async () => { received = []; await flushAnalytics(); return received.map((e) => [e.event, e.distinct_id, e.properties]); };
    const visit = (user: string, appId = first.appId) => record({ eventType: "app.visit" as Input["eventType"], actorUserId: user, appId, metadata: { path: "/secret-path" } });
    const opened = (user: string) => ["shared_app_opened", user, COMMON];

    await visit(owner);
    check(same(await flushed(), []), "the app owner opening the app is not counted");
    await pool.query("INSERT INTO activity_events (event_type, actor_type, actor_user_id, app_id, occurred_at) VALUES ('app.visit','user',$1,$2, now() - interval '25 hours')", [visitor, first.appId]);
    await visit(visitor);
    await visit(visitor);
    check(same(await flushed(), [opened(visitor)]), "shared_app_opened once for two visits on one day; yesterday's visit does not matter", received);
    await visit(visitor);
    await record({ eventType: "email.otp_signed_in" as Input["eventType"], actorType: "system", metadata: { email: "AN-visitor@private.test" } });
    check(same(await flushed(), []), "not again later that day, also not with an email code", received);
    const app2 = (await pool.query("INSERT INTO apps (org_id, owner_id, name, slug, source_type) VALUES ($1,$2,'an-2','an-2','zip') RETURNING id", [orgId, owner])).rows[0].id as string;
    await record({ eventType: "email.otp_signed_in" as Input["eventType"], actorType: "system", appId: app2, metadata: { email: "AN-visitor@private.test" } });
    await record({ eventType: "email.otp_signed_in" as Input["eventType"], actorType: "system", appId: app2, metadata: { email: "no-account@private.test" } });
    await visit(creator, app2);
    check(same(await flushed(), [opened(visitor), opened(creator)]), "counted per app and per user; an email without a Utir account is not sent", received);

    await record({ eventType: "access.granted" as Input["eventType"], actorUserId: owner, targetId: "x@private.test" }, "ROLLBACK");
    const rolledBack = [await flushed(), await flushed(), await flushed(), await flushed()];
    check(same(rolledBack, [[], [], [], []]), "a rolled-back action is never sent", rolledBack);
    await record({ eventType: "deploy.succeeded" as Input["eventType"], actorUserId: owner, targetId: crypto.randomUUID(), metadata: { app_type: "static" } });
    check(same(await flushed(), [["deploy_succeeded", owner, { source: "dashboard", app_type: "static", first_deploy: false, ...COMMON }]]), "a deploy without an API key has the source dashboard", received);
    await record({ eventType: "app.deleted" as Input["eventType"], actorUserId: owner });
    check(same(await flushed(), []), "other activity types are not sent");

    await record({ eventType: "access.granted" as Input["eventType"], actorUserId: owner });
    for (let i = 0; i < 1000; i++) trackActivity(crypto.randomUUID(), "access.granted");
    const seen: unknown[] = [];
    for (let i = 0; i < 35; i++) seen.push(...(await flushed()));
    check(seen.length === 0, "the queue holds at most 1000; the oldest event is dropped", seen);

    // ── Allowlist ──
    check(same(allowedProperties({ source: "cli", app_type: "static", error_code: "app_crashed", first_deploy: true, app_name: "x", constructor: "x" }), { source: "cli", app_type: "static", error_code: "app_crashed", first_deploy: true }), "the allowlist drops an unknown property");
    check(same(allowedProperties({ source: "https://x", app_type: "my-app", error_code: "Error: DB_URL=postgres", first_deploy: "yes" }), {}), "the allowlist drops unexpected values");
    const leaked = ["private.test", "an-secret-app", "Secret Workspace", "secret-path", "203.0.113.9", "Ann", "fly.dev", first.appId, orgId].filter((s) => everything.join().includes(s));
    check(leaked.length === 0, "no email, name, app, workspace, path, URL or IP in any payload", leaked);
  } finally {
    process.env = envBefore;
    local?.closeAllConnections();
    local?.close();
    await post("/test/set-posthog", {});
    await post("/test/set-flyctl-mode", { mode: "success" });
    await post("/test/set-real-deploy", { enabled: false });
    await pool.query("DELETE FROM orgs WHERE id=$1", [orgId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE clerk_user_id LIKE 'an-%'").catch(() => {});
  }
}
