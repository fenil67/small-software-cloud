/**
 * BA: invite-only beta. Called from run-tests.ts.
 * Request form, admin decisions, the lock in ensureOrg, deletion, privacy.
 */
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import FormData from "form-data";
import type { Pool } from "pg";
import { ALLOWED_COUNTRIES, POLICY_VERSION } from "../src/lib/betaAccess";
import { generateApiKey } from "../src/lib/apiKeys";
import { scrubBreadcrumb, scrubEvent } from "../src/lib/sentryScrubber";

interface Ctx {
  pool: Pool;
  ok: (label: string) => void;
  fail: (label: string, detail?: string) => void;
  request: (method: string, path: string, opts?: any) => Promise<{ status: number; body: any }>;
  buildZip: (files: Record<string, string>) => Promise<Buffer>;
}

const ADMIN = { "x-test-clerk-user-id": "user_admintest1" };
const FORM = {
  first_name: "Zelda", last_name: "Quux", phone: "(312) 555-0142", phone_country: "US",
  building: "A secret plan\nfor llamas", ai_tool: "Toolzilla", company: "Quux Holdings", age_confirmed: true, terms_accepted: true,
};
/** Anything here in Discord, logs or the activity log is a leak. */
const PRIVATE = /zelda|quux|312|555.?0142|llama|toolzilla|@beta\.test/i;

export async function runBetaTests({ pool, ok, fail, request, buildZip }: Ctx): Promise<void> {
  const check = (cond: boolean, label: string, detail: unknown = "") =>
    cond ? ok(`BA: ${label}`) : fail(`BA: ${label}`, (JSON.stringify(detail) ?? "").slice(0, 600));
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const post = (p: string, body: unknown = {}, headers: Record<string, string> = {}) => request("POST", p, { body, headers });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
  const emails = async () => (await request("GET", "/test/get-sent-emails")).body.emails as Array<{ to: string; subject: string; html: string; text: string }>;
  const discord = async () => { await sleep(150); return (await request("GET", "/test/drain-discord")).body.messages as Array<{ content: string }>; };
  const row = (email: string) => one("SELECT * FROM beta_requests WHERE email = $1", [email]);

  /** Asks for a code and reads it from the email. */
  const getCode = async (email: string) => {
    await post("/test/reset-beta-limits");
    await emails();
    const r = await post("/v1/beta/code", { email });
    return { r, code: (await emails())[0]?.text.match(/\b\d{6}\b/)?.[0] ?? "" };
  };
  const submit = async (email: string, extra: object = {}) => {
    const { code } = await getCode(email);
    return post("/v1/beta/requests", { ...FORM, email, code, ...extra });
  };
  const clerkUser = (id: string, email: string, extraEmails: string[] = [], verified = true) =>
    post("/test/set-clerk-user", { clerkUserId: id, email, verified, extraEmails });
  /** An organization made in the browser through Clerk: exists there, not here. */
  const clerkOrg = (org: string, creator: string) => post("/test/set-clerk-org-creator", { clerkOrgId: org, clerkUserId: creator });
  const as = (user: string, org?: string, role = "org:admin") =>
    ({ "x-test-clerk-user-id": user, ...(org ? { "x-test-clerk-org-id": org, "x-test-clerk-org-role": role } : {}) });
  const hasOrg = async (org: string) => (await pool.query("SELECT 1 FROM orgs WHERE clerk_org_id = $1", [org])).rows.length === 1;
  const refused = (r: { status: number; body: any }) =>
    r.status === 403 && r.body.error === "beta_access_required" && typeof r.body.message === "string";
  const approve = async (email: string) => post(`/v1/admin/beta/${(await row(email)).id}/approve`, {}, ADMIN);

  await pool.query("INSERT INTO users (clerk_user_id, email) VALUES ('user_admintest1', 'ba-admin@admin.test') ON CONFLICT (clerk_user_id) DO NOTHING");
  await request("GET", "/test/drain-discord");
  await post("/test/reset-beta-limits");
  const drainLogs = async () => JSON.stringify([
    (await request("GET", "/test/drain-logs")).body, (await request("GET", "/test/drain-info-logs")).body,
  ]);

  // ── Migration ──
  {
    const db = await pool.connect();
    try {
      await db.query("BEGIN; CREATE SCHEMA ba_mig; SET LOCAL search_path TO ba_mig; CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid()); INSERT INTO users DEFAULT VALUES;");
      await db.query(fs.readFileSync(path.join(__dirname, "../migrations/029_beta_access.sql"), "utf8"));
      await db.query("INSERT INTO users DEFAULT VALUES");
      const { rows } = await db.query("SELECT can_create_workspace AS c, COUNT(*)::int AS n FROM users GROUP BY 1 ORDER BY 1");
      check(same(rows, [{ c: false, n: 1 }, { c: true, n: 1 }]), "migration: existing users may create workspaces, new ones may not", rows);
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
    const cols = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name IN ('beta_requests','beta_codes')")).rows.map((r) => r.column_name as string);
    check(!cols.some((c) => /^ip$|ip_|agent|birth|dob|heard|referr/.test(c)), "no column for IP address, user agent, date of birth or referral", cols);
  }

  // ── Codes ──
  {
    await submit("known@beta.test");
    await discord();
    const a = await getCode("known@beta.test");
    const b = await getCode("unknown@beta.test");
    check(a.r.status === 200 && same(a.r, b.r) && a.code.length === 6 && b.code.length === 6, "code: same answer and an email for a known and an unknown address", [a, b]);
    const stored = await one("SELECT * FROM beta_codes WHERE email = 'unknown@beta.test'");
    const minutes = (new Date(stored.expires_at).getTime() - Date.now()) / 60_000;
    check(/^[0-9a-f]{64}$/.test(stored.code_hash) && !JSON.stringify(stored).includes(b.code) && minutes > 9 && minutes <= 10, "code: only a hash is stored, valid for 10 minutes", stored);

    for (const bad of ["", "nope", "a@b", "ü@beta.test", `${"a".repeat(250)}@beta.test`, 5, null]) {
      const r = await post("/v1/beta/code", { email: bad });
      if (r.status !== 400) check(false, `code: rejects ${JSON.stringify(bad)?.slice(0, 20)}`, r);
    }
    const none = await emails();
    check(none.length === 0, "code: invalid addresses get 400 and no email", none);

    await post("/test/reset-beta-limits");
    const perEmail: number[] = [];
    for (let i = 0; i < 6; i++) perEmail.push((await post("/v1/beta/code", { email: "limit@beta.test" })).status);
    check(same(perEmail, [200, 200, 200, 200, 200, 429]), "code: 5 per address and hour", perEmail);
    await post("/test/reset-beta-limits");
    const perIp: number[] = [];
    for (let i = 0; i < 11; i++) perIp.push((await post("/v1/beta/code", { email: `ip${i}@beta.test` })).status);
    check(perIp.slice(0, 10).every((s) => s === 200) && perIp[10] === 429, "code: 10 per IP address in 5 minutes", perIp);
    await post("/test/reset-beta-limits");
    const many: number[] = [];
    for (let i = 0; i < 21; i++) many.push((await post("/v1/beta/requests", { ...FORM, email: `r${i}@beta.test`, code: "1" })).status);
    check(many[19] === 400 && many[20] === 429, "requests: limited per IP address", many);
    await emails();
  }

  // ── Submitting ──
  {
    const email = "new@beta.test";
    const { code } = await getCode(email);
    const wrong = code === "000000" ? "000001" : "000000";
    const noCode = await post("/v1/beta/requests", { ...FORM, email });
    const badCode = await post("/v1/beta/requests", { ...FORM, email, code: wrong });
    const otherCode = await post("/v1/beta/requests", { ...FORM, email: "victim@beta.test", code });
    check(noCode.status === 400 && badCode.status === 400 && otherCode.status === 400 && !(await row(email)) && !(await row("victim@beta.test")),
      "no code, a wrong code or another address's code → 400, nothing saved", [noCode, badCode, otherCode]);

    const good = await post("/v1/beta/requests", { ...FORM, email: ` ${email.toUpperCase()} `, code });
    const saved = await row(email);
    check(good.status === 200 && same(good.body, { status: "received" }) && saved.status === "pending", "right code → saved as pending", good);
    check(same([saved.first_name, saved.last_name, saved.email, saved.phone_e164, saved.phone_country, saved.phone_verified, saved.building, saved.ai_tool, saved.company],
      ["Zelda", "Quux", email, "+13125550142", "US", false, FORM.building, "Toolzilla", "Quux Holdings"]), "fields saved, email lowercase, phone as E.164 and not verified", saved);
    check(!!saved.email_verified_at && !!saved.age_confirmed_at && !!saved.terms_accepted_at && saved.policy_version === POLICY_VERSION && saved.contact_consent_at === null,
      "confirmations have a time, optional contact consent stays empty", saved);
    const again = await post("/v1/beta/requests", { ...FORM, email, code });
    check(again.status === 400 && again.body.error === "code_expired", "a code works once", again);

    const messages = await discord();
    check(messages.length === 1 && messages[0].content === `New beta request: http://localhost:4099/admin/beta`, "one Discord message with the admin link", messages);
    check(!PRIVATE.test(JSON.stringify(messages)), "no personal data in the Discord message", messages);

    const updated = await submit(email, { building: "Something else", company: "", contact_consent: true });
    const after = await row(email);
    check(updated.body.status === "received" && after.id === saved.id && after.building === "Something else" && after.company === null && !!after.contact_consent_at,
      "a pending request is updated", after);
    const quiet = await discord();
    check(quiet.length === 0, "no second Discord message for an update", quiet);

    const first = await getCode("tries@beta.test");
    const bad = first.code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) await post("/v1/beta/requests", { ...FORM, email: "tries@beta.test", code: bad });
    const exhausted = await post("/v1/beta/requests", { ...FORM, email: "tries@beta.test", code: first.code });
    check(exhausted.status === 400 && exhausted.body.error === "code_expired" && !(await row("tries@beta.test")), "after 5 wrong tries the right code fails too", exhausted);
    const old = await getCode("old@beta.test");
    await pool.query("UPDATE beta_codes SET expires_at = now() - INTERVAL '1 second' WHERE email = 'old@beta.test'");
    const expired = await post("/v1/beta/requests", { ...FORM, email: "old@beta.test", code: old.code });
    check(expired.status === 400 && !(await row("old@beta.test")), "an expired code fails", expired);
    const replaced = await getCode("two@beta.test");
    await getCode("two@beta.test");
    const stale = await post("/v1/beta/requests", { ...FORM, email: "two@beta.test", code: replaced.code });
    check(stale.status === 400 && !(await row("two@beta.test")), "a new code replaces the old one", stale);

    await post("/test/set-discord-fail", { fail: true });
    const noDiscord = await submit("discord@beta.test");
    await sleep(150);
    await post("/test/set-discord-fail", { fail: false });
    check(noDiscord.status === 200 && !!(await row("discord@beta.test")), "a Discord failure does not fail the request", noDiscord);
  }

  // ── Validation ──
  {
    const cases: Array<[string, object]> = [
      ["age_confirmed", { age_confirmed: undefined }], ["age_confirmed", { age_confirmed: "true" }],
      ["terms_accepted", { terms_accepted: false }], ["terms_accepted", { terms_accepted: undefined }],
      ["first_name", { first_name: " " }], ["first_name", { first_name: "x".repeat(101) }], ["last_name", { last_name: undefined }],
      ["building", { building: "" }], ["building", { building: "x".repeat(2001) }], ["ai_tool", { ai_tool: ["x"] }],
      ["company", { company: "x".repeat(201) }], ["company", { company: { a: 1 } }],
      ["phone", { phone: "123" }], ["phone", { phone_country: "ZZ" }], ["phone", { phone_country: undefined }], ["phone", { phone: `+${"1".repeat(60)}` }],
    ];
    const { code } = await getCode("fields@beta.test");
    for (const [field, extra] of cases) {
      const r = await post("/v1/beta/requests", { ...FORM, email: "fields@beta.test", code, ...extra });
      await post("/test/reset-beta-limits");
      check(r.status === 400 && r.body.error === "validation_error" && same(r.body.fields, [field]) && !(await row("fields@beta.test")),
        `rejected on the server: ${field} = ${(JSON.stringify(Object.values(extra)[0]) ?? "missing").slice(0, 20)}`, r);
    }
    const intl = await post("/v1/beta/requests", { ...FORM, email: "fields@beta.test", code, phone: "098765 43210", phone_country: "IN" });
    check(intl.status === 200 && (await row("fields@beta.test")).phone_e164 === "+919876543210", "invalid fields do not use up the code; an Indian number is stored as E.164", intl);

    // ── Countries ──
    for (const [phone, phone_country, e164] of [
      ["312 555 0142", "US", "+13125550142"], ["+1 312 555 0142", "US", "+13125550142"], ["1 312 555 0142", "US", "+13125550142"],
      ["98765 43210", "IN", "+919876543210"], ["+91 98765 43210", "IN", "+919876543210"], ["91 98765 43210", "IN", "+919876543210"],
    ]) {
      await pool.query("DELETE FROM beta_requests WHERE email = 'allowed@beta.test'");
      const r = await submit("allowed@beta.test", { phone, phone_country });
      const saved = await row("allowed@beta.test");
      check(r.status === 200 && saved?.phone_e164 === e164 && saved.phone_country === phone_country, `country allowed: ${phone} under ${phone_country}`, r);
    }
    const eu = await getCode("eu@beta.test");
    const refusedCases: Array<[string, object]> = [
      ["a Canadian number under US", { phone: "+1 416 555 0123", phone_country: "US" }],
      ["a Canadian number under US, without the code", { phone: "416 555 0123", phone_country: "US" }],
      ["a UK number under US", { phone: "+44 20 7946 0018", phone_country: "US" }],
      ["a UK number under GB", { phone: "020 7946 0018", phone_country: "GB" }],
      ["a US number under GB", { phone: "+1 312 555 0142", phone_country: "GB" }],
    ];
    for (const [what, extra] of refusedCases) {
      const r = await post("/v1/beta/requests", { ...FORM, email: "eu@beta.test", code: eu.code, ...extra });
      check(r.status === 400 && r.body.error === "country_not_available" && same(r.body.fields, ["phone"])
        && r.body.message === "The beta is not available in this country yet." && !(await row("eu@beta.test")), `country refused: ${what}`, r);
    }
    const noCountry = await post("/v1/beta/requests", { ...FORM, email: "eu@beta.test", code: eu.code, phone: "+800 1234 5678" });
    check(noCountry.status === 400 && same(noCountry.body.fields, ["phone"]), "a number of no country is refused", noCountry);
    const webList = fs.readFileSync(path.join(__dirname, "../../web/lib/beta-countries.ts"), "utf8").match(/"[A-Z]{2}"/g)!.map((c) => c.slice(1, 3));
    check(same([...ALLOWED_COUNTRIES], ["US", "IN"]) && same(webList, [...ALLOWED_COUNTRIES]), "the web and the API allow the same two countries", webList);
    await post("/test/reset-beta-limits");

    await emails();
    const botCode = await post("/v1/beta/code", { email: "bot@beta.test", contact_url: "http://spam" });
    const sentToBot = await emails();
    const { code: real } = await getCode("bot@beta.test");
    const bot = await post("/v1/beta/requests", { ...FORM, email: "bot@beta.test", code: real, contact_url: "http://spam" });
    check(botCode.status === 200 && same(botCode.body, { ok: true }) && sentToBot.length === 0 && bot.status === 200 && same(bot.body, { status: "received" }) && !(await row("bot@beta.test")),
      "honeypot: normal answers, no email, nothing saved", [botCode, bot]);
  }

  // ── Admin ──
  const id = (await row("new@beta.test")).id as string;
  {
    const org = await one("INSERT INTO orgs (clerk_org_id, name, slug) VALUES ('ba-key-org','ba','ba-key-org') RETURNING id");
    const k = generateApiKey();
    await pool.query("INSERT INTO api_keys (key_prefix, key_hash, org_id, name, scopes) VALUES ($1,$2,$3,'ba','{read,deploy,manage}')", [k.keyPrefix, k.keyHash, org.id]);
    const routes: Array<[string, string]> = [["GET", ""], ["POST", `/${id}/approve`], ["POST", `/${id}/decline`], ["DELETE", `/${id}`]];
    for (const [method, p] of routes) {
      const user = await request(method, `/v1/admin/beta${p}`, { headers: as("ba_nobody", "ba-key-org") });
      const apiKey = await request(method, `/v1/admin/beta${p}`, { headers: { Authorization: `Bearer ${k.fullKey}` } });
      const anon = await request(method, `/v1/admin/beta${p}`);
      check(user.status === 404 && apiKey.status === 404 && anon.status === 401, `${method} /v1/admin/beta${p && p.replace(id, ":id")}: 404 for a non-admin and an API key, 401 without login`, [user, apiKey, anon]);
      if (method === "GET") check(![user, apiKey, anon].some((r) => /confirmed_at|accepted_at|policy_version|consent/.test(JSON.stringify(r.body))), "the agreements are for admins only", [user, apiKey, anon]);
    }
    check((await row("new@beta.test")).status === "pending", "non-admins changed nothing");

    const list = await request("GET", "/v1/admin/beta?status=pending&limit=2&page=1", { headers: ADMIN });
    const total = (await one("SELECT COUNT(*)::int AS n FROM beta_requests WHERE status = 'pending'")).n;
    check(list.status === 200 && list.body.items.length === 2 && list.body.total === total && list.body.pages === Math.ceil(total / 2), "list: filter and paging", list.body);
    const agreements = list.body.items.map((i: any) => [i.age_confirmed_at, i.terms_accepted_at, i.policy_version, i.contact_consent_at]);
    const saved = (await pool.query("SELECT age_confirmed_at, terms_accepted_at, policy_version, contact_consent_at FROM beta_requests WHERE id = ANY($1) ORDER BY created_at DESC, id", [list.body.items.map((i: any) => i.id)])).rows;
    check(same(agreements, saved.map((r) => Object.values(r))) && agreements.every((a: any[]) => a[0] && a[1] && a[2] === POLICY_VERSION) && agreements.some((a: any[]) => a[3] === null),
      "list: when each agreement was given, the policy version, and null without contact consent", agreements);
    const page2 = await request("GET", "/v1/admin/beta?status=pending&limit=2&page=2", { headers: ADMIN });
    check(page2.body.items.length > 0 && !list.body.items.some((a: any) => page2.body.items.some((b: any) => a.id === b.id)), "list: page 2 has other rows", page2.body);
    const none = await request("GET", "/v1/admin/beta?status=approved", { headers: ADMIN });
    check(none.body.total === 0, "list: no approved requests yet", none.body);
    const badId = await post("/v1/admin/beta/not-a-uuid/approve", {}, ADMIN);
    const noRow = await post("/v1/admin/beta/00000000-0000-4000-8000-000000000000/approve", {}, ADMIN);
    check(badId.status === 404 && noRow.status === 404, "unknown ids → 404", [badId, noRow]);

    await emails();
    const clicks = await Promise.all([approve("new@beta.test"), approve("new@beta.test")]);
    const queued = (await pool.query("SELECT kind, actor_user_id FROM email_outbox WHERE to_email = 'new@beta.test'")).rows;
    const decided = await row("new@beta.test");
    check(clicks.every((r) => r.status === 200 && r.body.status === "approved") && same(queued, [{ kind: "beta_approved", actor_user_id: null }]), "approve clicked twice: approved, one email queued", [clicks, queued]);
    check(decided.status === "approved" && !!decided.decided_at && !!decided.decided_by, "approve: when and by whom is kept", decided);
    // Earlier sections leave queued rows; one run sends a limited batch, oldest first.
    await pool.query("UPDATE email_outbox SET next_attempt_at = '2000-01-01' WHERE to_email = 'new@beta.test'");
    await post("/test/run-email-outbox");
    const mail = (await emails()).filter((m) => m.to === "new@beta.test");
    check(mail.length === 1 && mail[0].text.includes("http://localhost:4099/sign-up") && mail[0].text.includes("this same email address"), "approval email: sign-up link and the same-address note", mail);

    const lateDecline = await post(`/v1/admin/beta/${id}/decline`, {}, ADMIN);
    check(lateDecline.status === 409 && (await row("new@beta.test")).status === "approved", "an approved request cannot be declined by a late click", lateDecline);
    const tell = await submit("new@beta.test", { building: "changed" });
    check(tell.status === 200 && tell.body.status === "approved" && (await row("new@beta.test")).building !== "changed", "submitting again when approved says so, changes nothing", tell);

    await submit("no@beta.test");
    const no = (await row("no@beta.test")).id;
    const declines = [await post(`/v1/admin/beta/${no}/decline`, {}, ADMIN), await post(`/v1/admin/beta/${no}/decline`, {}, ADMIN)];
    const mailCount = (await one("SELECT COUNT(*)::int AS n FROM email_outbox WHERE to_email = 'no@beta.test'")).n;
    check(declines.every((r) => r.status === 200) && mailCount === 0, "decline clicked twice: declined, no email", declines);
    const retry = await submit("no@beta.test");
    check(same(retry.body, { status: "received" }) && (await row("no@beta.test")).status === "declined", "submitting again when declined: normal answer, stays declined", retry);

    await submit("gone@beta.test");
    const gone = (await row("gone@beta.test")).id;
    await approve("gone@beta.test");
    const del = await request("DELETE", `/v1/admin/beta/${gone}`, { headers: ADMIN });
    const left = await one("SELECT (SELECT COUNT(*) FROM beta_requests WHERE email = $1)::int + (SELECT COUNT(*) FROM beta_codes WHERE email = $1)::int + (SELECT COUNT(*) FROM email_outbox WHERE to_email = $1)::int AS n", ["gone@beta.test"]);
    check(del.status === 200 && left.n === 0, "delete removes the request, its codes and the waiting email", [del, left]);

    const log = (await pool.query("SELECT event_type, actor_type, actor_email, ip, user_agent, target_id, metadata FROM activity_events WHERE event_type LIKE 'beta.%'")).rows;
    const count = (t: string, target: string) => log.filter((e) => e.event_type === `beta.${t}` && e.target_id === target).length;
    check(count("submitted", id) === 1 && count("approved", id) === 1 && count("declined", no) === 1 && count("deleted", gone) === 1, "activity log: submitted, approved, declined, deleted once each", log);
    const logText = JSON.stringify(log).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "id"); // a random id can contain "312"
    check(!PRIVATE.test(logText) && !logText.includes("@") && log.every((e) => e.ip === null && e.user_agent === null), "activity log: ids only", log);
  }

  // ── The lock ──
  {
    // Not approved.
    await clerkUser("ba_out", "out@beta.test");
    await clerkOrg("ba-org-out", "ba_out");
    const out = as("ba_out", "ba-org-out");
    const zip = new FormData();
    zip.append("code", await buildZip({ "index.html": "hi" }), { filename: "a.zip", contentType: "application/zip" });
    zip.append("app_name", "x");
    const tries: Array<[string, { status: number; body: any }]> = [
      ["list apps", await request("GET", "/v1/apps", { headers: out })],
      ["create an app (zip)", await request("POST", "/v1/deployments/intake/zip", { headers: out, formData: zip })],
      ["create an app (GitHub)", await post("/v1/deployments/intake/github", { github_url: "https://github.com/a/b" }, out)],
      ["create an API key", await post("/v1/api-keys", { name: "k" }, out)],
      ["list API keys", await request("GET", "/v1/api-keys", { headers: out })],
      ["revoke an API key", await request("DELETE", "/v1/api-keys/00000000-0000-4000-8000-000000000000", { headers: out })],
    ];
    for (const [what, r] of tries) check(refused(r), `not approved, new workspace: ${what} → 403 beta_access_required`, r);
    check(!(await hasOrg("ba-org-out")), "not approved: no workspace row");
    const me = await request("GET", "/v1/me", { headers: as("ba_out") });
    check(me.body.can_create_workspace === false, "/v1/me: can_create_workspace false", me.body);

    // Pending and declined are not approved, and neither is an unverified address.
    await submit("pend@beta.test");
    for (const [u, email, verified] of [["ba_pend", "pend@beta.test", true], ["ba_decl", "no@beta.test", true], ["ba_unver", "new@beta.test", false]] as const) {
      await clerkUser(u, email, [], verified);
      await clerkOrg(`${u}-org`, u);
      const r = await request("GET", "/v1/apps", { headers: as(u, `${u}-org`) });
      check(refused(r) && !(await hasOrg(`${u}-org`)), `${u}: refused`, r);
    }

    // Approved, by a second verified address.
    await clerkUser("ba_in", "work@beta.test", ["new@beta.test"]);
    await clerkOrg("ba-org-in", "ba_in");
    const inn = await request("GET", "/v1/apps", { headers: as("ba_in", "ba-org-in") });
    const flag = (await one("SELECT can_create_workspace AS c FROM users WHERE clerk_user_id = 'ba_in'"))?.c;
    check(inn.status === 200 && (await hasOrg("ba-org-in")) && flag === true, "approved address, verified in Clerk → workspace created, right kept", [inn, flag]);
    await clerkUser("ba_in2", "discord@beta.test");
    const before = await request("GET", "/v1/me", { headers: as("ba_in2") });
    await approve("discord@beta.test");
    const after = await request("GET", "/v1/me", { headers: as("ba_in2") });
    check(before.body.can_create_workspace === false && after.body.can_create_workspace === true, "/v1/me follows the approval at once", [before.body, after.body]);

    // Existing user, no request.
    await pool.query("INSERT INTO users (clerk_user_id, email, can_create_workspace) VALUES ('ba_old', 'olduser@beta.test', true)");
    await clerkUser("ba_old", "olduser@beta.test");
    await clerkOrg("ba-org-old", "ba_old");
    const existing = await request("GET", "/v1/apps", { headers: as("ba_old", "ba-org-old") });
    check(existing.status === 200 && (await hasOrg("ba-org-old")), "a user from before the beta can still create a workspace", existing);

    // Existing workspace: as before, whoever asks and whatever Clerk says about its creator.
    await clerkUser("ba_mate", "mate@beta.test");
    const mate = as("ba_mate", "ba-org-in", "org:admin");
    const mateApps = await request("GET", "/v1/apps", { headers: mate });
    const mateKey = await post("/v1/api-keys", { name: "mate" }, mate);
    check(mateApps.status === 200 && mateKey.status === 201, "an invited teammate works in an existing workspace without approval", [mateApps, mateKey.status]);
    await clerkOrg("ba-org-mate", "ba_mate");
    const own = await request("GET", "/v1/apps", { headers: as("ba_mate", "ba-org-mate") });
    check(refused(own), "the same teammate cannot create a workspace", own);
    await clerkOrg("ba-org-mate2", "ba_out");
    const borrowed = await request("GET", "/v1/apps", { headers: as("ba_in", "ba-org-mate2") });
    check(refused(borrowed), "the creator counts, not an approved member who opens it", borrowed);
    const keyOrg = await request("GET", "/v1/api-keys", { headers: as("ba_mate", "ba-key-org") });
    check(keyOrg.status === 200, "an existing workspace without a known creator still works", keyOrg);

    // Invitation → membership, without approval.
    const orgIn = (await one("SELECT id FROM orgs WHERE clerk_org_id = 'ba-org-in'")).id;
    const inv = (await one("INSERT INTO workspace_invitations (org_id, email, workspace_name) VALUES ($1, 'mate@beta.test', 'x') RETURNING id", [orgIn])).id;
    const accepted = await post(`/v1/workspace/invitations/${inv}/accept`, {}, as("ba_mate"));
    check(accepted.status === 200, "an unapproved person can accept an invitation", accepted);

    // Fail closed, for new workspaces only.
    const missing = await request("GET", "/v1/apps", { headers: as("ba_in", "ba-org-nocreator") });
    await post("/test/set-clerk-org-error", { clerkOrgId: "ba-org-err", httpStatus: 500 });
    const orgError = await request("GET", "/v1/apps", { headers: as("ba_in", "ba-org-err") });
    await post("/test/set-clerk-user-error", { userId: "ba_err", httpStatus: 500 });
    await clerkOrg("ba-org-usererr", "ba_err");
    const userError = await request("GET", "/v1/apps", { headers: as("ba_in", "ba-org-usererr") });
    check([missing, orgError, userError].every(refused), "no creator, or a Clerk error → 403 for a new workspace", [missing, orgError, userError]);
    await post("/test/set-clerk-org-error", { clerkOrgId: "ba-org-in", httpStatus: 500 });
    const stillFine = await request("GET", "/v1/apps", { headers: as("ba_in", "ba-org-in") });
    await post("/test/set-clerk-org-error", { clerkOrgId: "ba-org-in", httpStatus: 0 });
    check(stillFine.status === 200, "a Clerk error does not touch an existing workspace", stillFine);
  }

  // ── 18+ and Terms, for every user ──
  {
    const terms = (u: string, body: unknown) => post("/v1/me/terms", body, as(u));
    const required = async (u: string) => (await request("GET", "/v1/me", { headers: as(u) })).body.terms_required;
    const user = (u: string) => one("SELECT age_confirmed_at AS age, terms_accepted_at AS terms, policy_version AS v FROM users WHERE clerk_user_id = $1", [u]);
    const YES = { age_confirmed: true, terms_accepted: true };

    await pool.query("INSERT INTO users (clerk_user_id, email) VALUES ('ba_t1', 't1@beta.test')"); // an existing user
    await clerkUser("ba_t1", "t1@beta.test");
    check((await required("ba_t1")) === true, "terms: an existing user has to accept");
    for (const body of [{}, { age_confirmed: true }, { terms_accepted: true }, { age_confirmed: "true", terms_accepted: true }, { age_confirmed: true, terms_accepted: 1 }, { ...YES, age_confirmed: false }]) {
      const r = await terms("ba_t1", body);
      check(r.status === 400 && r.body.error === "validation_error" && (await user("ba_t1")).v === null, `terms: refused ${JSON.stringify(body)}`, r);
    }
    const accepted = await terms("ba_t1", { ...YES, age_confirmed_at: "2001-01-01", policy_version: "x" });
    const saved = await user("ba_t1");
    check(accepted.status === 200 && saved.v === POLICY_VERSION && [saved.age, saved.terms].every((t) => Math.abs(Date.now() - t.getTime()) < 60_000),
      "terms: the server sets the times and the version", [accepted, saved]);
    check((await required("ba_t1")) === false, "terms: not asked again");
    await pool.query("UPDATE users SET policy_version = '2026-01-01' WHERE clerk_user_id = 'ba_t1'");
    check((await required("ba_t1")) === true, "terms: asked again for a new version");

    await clerkUser("ba_t2", "t2@beta.test");
    const fresh = await terms("ba_t2", YES);
    check(fresh.status === 200 && (await user("ba_t2")).v === POLICY_VERSION, "terms: works before the first /v1/me", fresh);

    await submit("t3@beta.test");
    await pool.query("UPDATE beta_requests SET age_confirmed_at = '2026-12-29T01:00:00Z', terms_accepted_at = '2026-12-29T02:00:00Z' WHERE email = 't3@beta.test'");
    await clerkUser("ba_t3", "other3@beta.test", ["t3@beta.test"]);
    const copied = [await required("ba_t3"), await user("ba_t3")];
    check(copied[0] === false && copied[1].v === POLICY_VERSION && copied[1].age.toISOString() === "2026-12-29T01:00:00.000Z" && copied[1].terms.toISOString() === "2026-12-29T02:00:00.000Z",
      "terms: accepted on the beta form → times copied, not asked", copied);
    await submit("t4@beta.test");
    await pool.query("UPDATE beta_requests SET policy_version = '2026-01-01' WHERE email = 't4@beta.test'");
    await clerkUser("ba_t4", "t4@beta.test");
    check((await required("ba_t4")) === true, "terms: an older version on the beta form does not count");
    await submit("t5@beta.test");
    await clerkUser("ba_t5", "t5@beta.test", [], false);
    check((await required("ba_t5")) === true, "terms: an unverified address does not count");

    await post("/test/set-clerk-user-error", { userId: "ba_t6", httpStatus: 500 });
    check((await required("ba_t6")) === false, "terms: no lock-out when Clerk is down");

    const org = await one("SELECT id FROM orgs WHERE clerk_org_id = 'ba-key-org'");
    const k = generateApiKey();
    await pool.query("INSERT INTO api_keys (key_prefix, key_hash, org_id, name, scopes, created_by) VALUES ($1,$2,$3,'ba-t','{read,deploy,manage}',(SELECT id FROM users WHERE clerk_user_id = 'ba_t1'))", [k.keyPrefix, k.keyHash, org.id]);
    const key = { Authorization: `Bearer ${k.fullKey}` };
    const apps = await request("GET", "/v1/apps", { headers: key });
    const byKey = await post("/v1/me/terms", YES, key);
    check(apps.status === 200 && byKey.status === 403, "terms: API keys keep working without acceptance, and cannot accept", [apps.status, byKey]);
  }

  // ── Deletion ──
  {
    const left = async (email: string) => (await one("SELECT (SELECT COUNT(*) FROM beta_requests WHERE email = $1)::int + (SELECT COUNT(*) FROM beta_codes WHERE email = $1)::int AS n", [email])).n;
    await submit("del1@beta.test"); await submit("del1b@beta.test"); await submit("keep@beta.test");
    await clerkUser("ba_del1", "del1@beta.test", ["del1b@beta.test"]);
    await pool.query("INSERT INTO users (clerk_user_id, email) VALUES ('ba_del1', 'del1@beta.test')");
    const d1 = await request("DELETE", "/v1/me", { headers: as("ba_del1"), body: { confirm_email: "del1@beta.test" } });
    check(d1.status === 200 && (await left("del1@beta.test")) === 0 && (await left("del1b@beta.test")) === 0 && (await left("keep@beta.test")) > 0,
      "deleting the account deletes the request and codes of all its verified addresses, not others", d1);

    await submit("del2@beta.test");
    await clerkUser("ba_del2", "del2@beta.test");
    const d2 = await request("DELETE", "/v1/me", { headers: as("ba_del2") });
    check(d2.status === 200 && (await left("del2@beta.test")) === 0, "also for an account without a users row", d2);

    await submit("del3@beta.test");
    await pool.query("INSERT INTO users (clerk_user_id, email) VALUES ('ba_del3', 'del3@beta.test')");
    const { deleteUserData } = await import("../src/lib/userDelete");
    const clerkGone = await one("SELECT id FROM users WHERE clerk_user_id = 'ba_del3'"); // what the user.deleted webhook calls
    await deleteUserData(clerkGone.id, { clerkUserId: "ba_del3" });
    check((await left("del3@beta.test")) === 0, "also when Clerk reports the deletion (webhook path)");

    await submit("erase@beta.test");
    const app = await one(`WITH o AS (INSERT INTO orgs (clerk_org_id, name, slug) VALUES ('ba_erase_org', 'Erase', 'ba-erase') RETURNING id)
      INSERT INTO apps (org_id, name, slug) SELECT id, 'ba-erase', 'ba-erase' FROM o RETURNING id, org_id`);
    for (const e of ["erase@beta.test", "keep@beta.test"]) {
      await pool.query("INSERT INTO email_otps (app_id, email, code_hash, expires_at) VALUES ($1, $2, 'x', now() + INTERVAL '10 minutes')", [app.id, e]);
      await pool.query("INSERT INTO pending_access (app_id, email) VALUES ($1, $2)", [app.id, e]);
      await pool.query("INSERT INTO workspace_invitations (org_id, email, invited_by_name, invited_by_email) VALUES ($1, $2, 'Zelda', $3)",
        [app.org_id, e, e === "keep@beta.test" ? "erase@beta.test" : "keep@beta.test"]);
    }
    const tied = async (email: string) => same(await one(`SELECT (SELECT COUNT(*)::int FROM email_otps WHERE email = $1) AS codes,
      (SELECT COUNT(*)::int FROM pending_access WHERE email = $1) AS access, (SELECT COUNT(*)::int FROM workspace_invitations WHERE email = $1) AS invites`, [email]),
      { codes: 1, access: 1, invites: 1 });
    const eraseEvents = async () => (await pool.query("SELECT * FROM activity_events WHERE event_type = 'admin.person_erased' ORDER BY occurred_at DESC")).rows;

    await pool.query("INSERT INTO users (clerk_user_id, email) VALUES ('ba_erase', 'ERASE@beta.test')");
    const before = (await eraseEvents()).length;
    const refusedErase = await post("/v1/admin/activity/erase", { email: "erase@beta.test" }, ADMIN);
    check(refusedErase.status === 409 && refusedErase.body.error === "account_exists" && /account must be deleted first/.test(refusedErase.body.message)
      && (await left("erase@beta.test")) > 0 && (await tied("erase@beta.test")) && (await eraseEvents()).length === before,
      "erase: refused while the account exists, and nothing is deleted", refusedErase);
    await pool.query("DELETE FROM users WHERE clerk_user_id = 'ba_erase'");

    const erased = await post("/v1/admin/activity/erase", { email: "Erase@beta.test" }, ADMIN);
    check(erased.status === 200 && (await left("erase@beta.test")) === 0, "also with the admin's erase-a-person", erased);
    const rest = await one("SELECT (SELECT COUNT(*) FROM email_otps WHERE email = $1)::int AS codes, (SELECT COUNT(*) FROM pending_access WHERE email = $1)::int AS access, (SELECT COUNT(*) FROM workspace_invitations WHERE email = $1)::int AS invites", ["erase@beta.test"]);
    check(same(rest, { codes: 0, access: 0, invites: 0 }), "erase: sign-in codes, app access and invitations for the address are gone", rest);
    const kept = await one("SELECT invited_by_name AS n, invited_by_email AS e FROM workspace_invitations WHERE email = 'keep@beta.test'");
    check((await tied("keep@beta.test")) && same(kept, { n: "", e: "" }) && !!(await one("SELECT 1 FROM apps WHERE id = $1", [app.id])),
      "erase: another person's stay, without the erased sender's name, and so does the app", kept);

    // Only who and when. An encoded or hashed address could be turned back.
    const [event] = await eraseEvents();
    const age = Date.now() - new Date(event.occurred_at).getTime();
    check((await eraseEvents()).length === before + 1 && same(event.metadata, {}) && event.target_id === null
      && event.actor_email === (await one("SELECT email FROM users WHERE clerk_user_id = 'user_admintest1'")).email && age < 60_000,
      "erase: the event says who and when, and holds nothing made from the address", event);

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const add = async (type: string) => (await db.query("INSERT INTO activity_events (event_type, actor_type, metadata) VALUES ($1, 'user', $2) RETURNING id", [type, { email_hash: "x", other: 1 }])).rows[0].id;
      const ids = [await add("admin.person_erased"), await add("app.created")];
      await db.query(fs.readFileSync(path.join(__dirname, "../migrations/031_erase_event_hash.sql"), "utf8"));
      const { rows } = await db.query("SELECT metadata FROM activity_events WHERE id = ANY($1) ORDER BY event_type", [ids]);
      check(same(rows.map((r) => r.metadata.email_hash ?? null), [null, "x"]) && rows.every((r) => r.metadata.other === 1), "migration 031: removes email_hash from erase events only", rows);
      const locked = await db.query("UPDATE activity_events SET metadata = '{}' WHERE id = ANY($1)", [ids]).then(() => false, () => true);
      check(locked, "migration 031: the activity log is append-only again afterwards");
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }

    await pool.query("INSERT INTO beta_codes (email, code_hash, expires_at) VALUES ('reap@beta.test','x', now() - INTERVAL '2 hours'), ('stay@beta.test','x', now())");
    await post("/test/run-beta-code-reaper");
    const codes = (await pool.query("SELECT email FROM beta_codes WHERE email IN ('reap@beta.test','stay@beta.test')")).rows;
    check(same(codes, [{ email: "stay@beta.test" }]), "the reaper deletes old codes", codes);
  }

  // ── Privacy ──
  {
    const fakeKey = "FAKEKEY000EXAMPLE";
    const body = { type: "organization.deleted", data: { id: "ba_no_such_org" } };
    const sign = (await post("/test/sign-webhook-event", { body })).body;
    await drainLogs();
    await post("/test/fail-next-query", { match: "FROM orgs WHERE clerk_org_id", key: fakeKey });
    const hook = await post("/v1/webhooks/clerk", body, { "svix-id": sign.svixId, "svix-timestamp": sign.svixTimestamp, "svix-signature": sign.svixSignature });
    const hookLogs = await drainLogs();
    check(hook.status >= 200 && hookLogs.includes("[webhooks] event handling error") && hookLogs.includes("status code 401") && !hookLogs.includes(fakeKey),
      "a failed webhook logs the error without the key in its request", hookLogs);

    const speed = JSON.stringify(scrubEvent({
      request: { url: `https://x/a?token=${fakeKey}`, query_string: `code=${fakeKey}` }, exception: { values: [{ value: "no user zelda@beta.test" }] },
      spans: [{ description: `GET https://x/?token=${fakeKey}`, data: { "url.full": `https://x/?token=${fakeKey}` } }],
    }));
    check(!speed.includes(fakeKey) && !PRIVATE.test(speed), "the API's Sentry scrubber covers addresses, error texts and spans", speed);
    check(!/^\s*tracesSampleRate/m.test(fs.readFileSync(path.join(__dirname, "../src/lib/sentry.ts"), "utf8")), "the API sends Sentry no speed data");

    await drainLogs();
    await submit("logs@beta.test");
    await request("POST", "/v1/beta/requests", { headers: { "Content-Type": "application/json" }, body: '{"email": zelda@beta.test, "phone": "3125550142"}' });
    await post("/test/set-email-disabled", { disabled: true });
    await getCode("logs2@beta.test");
    await post("/test/set-email-disabled", { disabled: false });
    const logs = await drainLogs();
    check(!PRIVATE.test(logs) && logs.includes("invalid JSON body"), "no form data in the logs, not even from broken JSON", logs);

    const event = scrubEvent({ request: { url: "https://x/v1/beta/requests", data: { ...FORM, email: "zelda@beta.test", code: "123456" } }, message: "failed for zelda@beta.test" });
    const crumb = scrubBreadcrumb({ category: "fetch", message: "zelda@beta.test", data: { url: "/v1/beta/requests", status_code: 400 } });
    check(!PRIVATE.test(JSON.stringify([event, crumb])), "the Sentry scrubber drops the form body", [event, crumb]);

    const site = (p: string) => fs.readFileSync(path.join(__dirname, `../../site/app/${p}/page.tsx`), "utf8");
    const date = new Date(`${POLICY_VERSION}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    check(["terms", "privacy"].every((p) => site(p).includes(`Last updated: ${date}`)), "policy_version is the date on the terms and privacy pages", date);
  }

  // ── The real server: routes mounted, and the dashboard's browser may call them ──
  {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ssc-ba-"));
    fs.writeFileSync(path.join(bin, "flyctl"), "#!/bin/sh\necho 'flyctl v0.5.1'\n", { mode: 0o755 });
    const child = spawn(process.execPath, [path.join(__dirname, "../dist/index.js")], {
      cwd: path.join(__dirname, ".."), stdio: "ignore",
      env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, PORT: "14190", SSC_TEST: "1", FLY_API_TOKEN: "test-token", FLY_ORG_SLUG: "test-org",
        CLERK_SECRET_KEY: "sk_test_fake", CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsubG9jYWxob3N0JA", ALERT_DISCORD_WEBHOOK_URL: "", WATCHDOG_ENABLED: "false",
        PROXY_IMAGE: `registry.fly.io/ssc-proxy@sha256:${"a".repeat(64)}`, API_PUBLIC_URL: "http://localhost:14190", WEB_URL: "https://web.example",
      },
    });
    try {
      const base = "http://localhost:14190";
      for (let i = 0; i < 60; i++) { if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break; await sleep(250); }
      const preflight = await fetch(`${base}/v1/beta/requests`, {
        method: "OPTIONS",
        headers: { Origin: "https://web.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
      });
      const h = (n: string) => preflight.headers.get(n) ?? "";
      check(preflight.ok && h("access-control-allow-origin") === "https://web.example" && h("access-control-allow-methods").includes("POST") && h("access-control-allow-headers").includes("content-type"),
        "CORS: the dashboard origin may POST JSON", [...preflight.headers]);
      const invalid = await fetch(`${base}/v1/beta/code`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const admin = await fetch(`${base}/v1/admin/beta`);
      check(invalid.status === 400 && admin.status === 401, "index.ts serves the public and the admin routes", [invalid.status, admin.status]);
    } finally {
      child.kill("SIGTERM");
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }

  await pool.query("DELETE FROM orgs WHERE clerk_org_id LIKE 'ba-%' OR clerk_org_id LIKE 'ba\\_%'");
  await pool.query("DELETE FROM beta_requests; DELETE FROM beta_codes; DELETE FROM users WHERE clerk_user_id LIKE 'ba\\_%'");
  await post("/test/reset-beta-limits");
  await emails();
  await discord();
}
