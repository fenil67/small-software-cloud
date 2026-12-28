/** Runs the real posthog-js bundle in jsdom; only the network is fake. */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Surface } from "./allowlist";
import { fakePosthog, type Sent } from "../test/fakePosthog";

declare const jsdom: { reconfigure(o: { url: string }): void; cookieJar: { getCookiesSync(url: string): Array<{ key: string; domain: string; secure: boolean; hostOnly: boolean }>; removeAllCookiesSync(): void } };

const SITE: Surface = { events: ["$pageview", "signup_link_clicked"], paths: ["/", "/docs"], campaign: true };
const WEB: Surface = { events: ["$pageview", "$identify"], paths: ["/apps", "/apps/[id]", "/accept-invite"], campaign: false };
const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TICKET_URL = "https://app.utir.dev/accept-invite?__clerk_ticket=TICKET_SECRET&email=ann%40example.com#frag-secret";

let sent: Sent[];
let settle: () => Promise<void>;
let storageWrites: string[] = [];
const at = (url: string) => jsdom.reconfigure({ url });
const cookies = () => Object.fromEntries(document.cookie.split("; ").filter(Boolean).map((c) => c.split("=")));
/** A fresh page load: module state is gone, cookies stay. */
async function load(surface: Surface, needsAccept: boolean, key: string | undefined = "phc_test") {
  vi.resetModules();
  const { createAnalytics, writeConsent } = await import("./index");
  const client = createAnalytics({ key, surface, needsAccept });
  return {
    writeConsent,
    capture: (...args: Parameters<typeof client.capture>) => client.capture(...args).then(settle),
    setUser: (...args: Parameters<typeof client.setUser>) => client.setUser(...args).then(settle),
    consentChanged: () => client.consentChanged().then(settle),
  };
}

beforeEach(() => {
  ({ sent, settle } = fakePosthog());
  storageWrites = [];
  jsdom.cookieJar.removeAllCookiesSync();
  localStorage.clear();
  sessionStorage.clear();
  at("https://utir.dev/");
  Object.defineProperty(document, "referrer", { configurable: true, value: "https://news.example.com/item/secret-path?q=secret" });
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) { storageWrites.push(k); setItem.call(this, k, v); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("consent", () => {
  it("without a key nothing is sent or stored, even after Accept", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await load(WEB, false, "");
    a.writeConsent("accepted");
    await a.setUser(USER_A);
    await a.capture("$pageview", "/apps");
    expect(sent).toEqual([]);
    expect(Object.keys(cookies())).toEqual(["utir-consent"]);
    expect(logged).not.toHaveBeenCalled();
  });

  it("site: no request, cookie or storage before Accept", async () => {
    const a = await load(SITE, true);
    await a.capture("$pageview", "/");
    await a.capture("signup_link_clicked", "/", { leavingPage: true });
    expect(sent).toEqual([]);
    expect(document.cookie).toBe("");
    expect(storageWrites).toEqual([]);
  });

  it("site: Decline sends and stores nothing but the choice", async () => {
    const a = await load(SITE, true);
    a.writeConsent("declined");
    await a.consentChanged();
    await a.capture("$pageview", "/");
    expect(sent).toEqual([]);
    expect(cookies()).toEqual({ "utir-consent": "declined" });
  });

  it("site: withdrawing deletes the ids and stops capture; accepting again starts as someone new", async () => {
    const a = await load(SITE, true);
    a.writeConsent("accepted");
    await a.capture("$pageview", "/");
    const first = cookies()["utir-analytics"];
    expect(first).toBeTruthy();
    a.writeConsent("declined");
    await a.consentChanged();
    await a.capture("$pageview", "/docs");
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("beforeunload"));
    expect(cookies()).toEqual({ "utir-consent": "declined" });
    expect(sent).toHaveLength(1);
    a.writeConsent("accepted");
    await a.capture("$pageview", "/docs");
    expect(sent).toHaveLength(2);
    expect(sent[1].properties.distinct_id).not.toBe(sent[0].properties.distinct_id);
    expect(sent[1].properties.$device_id).not.toBe(sent[0].properties.$device_id);
  });

  it("dashboard, no choice: events are sent but nothing stays in the browser", async () => {
    at(TICKET_URL);
    const a = await load(WEB, false);
    await a.setUser(USER_A);
    await a.capture("$pageview", "/apps");
    expect(sent.map((e) => [e.event, e.properties.distinct_id])).toEqual([["$pageview", USER_A]]);
    expect(document.cookie).toBe("");
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
    // posthog-js tests if localStorage works and removes the key at once
    expect(new Set(storageWrites)).toEqual(new Set(["__mplssupport__"]));
  });

  it("dashboard, declined: nothing is sent, also when declined in another tab", async () => {
    at("https://app.utir.dev/apps");
    const a = await load(WEB, false);
    a.writeConsent("declined");
    await a.setUser(USER_A);
    await a.capture("$pageview", "/apps");
    expect(sent).toEqual([]);
    a.writeConsent("accepted");
    await a.capture("$pageview", "/apps");
    expect(sent.length).toBeGreaterThan(0);
    const before = sent.length;
    a.writeConsent("declined");
    await a.capture("$pageview", "/apps/[id]");
    expect(sent).toHaveLength(before);
  });
});

describe("what is sent", () => {
  it("a URL with a Clerk ticket and an email never leaves the browser or enters a cookie", async () => {
    at(TICKET_URL);
    document.title = "Private title";
    const a = await load(WEB, false);
    a.writeConsent("accepted");
    await a.capture("$pageview", "/accept-invite");
    await a.setUser(USER_A);
    await a.capture("$pageview", "/apps/[id]");
    expect(sent.map((e) => e.event)).toEqual(["$pageview", "$identify", "$pageview"]);
    const everything = JSON.stringify(sent) + document.cookie + JSON.stringify({ ...localStorage, ...sessionStorage });
    for (const secret of ["TICKET_SECRET", "example.com", "ann", "frag-secret", "Private title", "secret-path", "https://app", "Mozilla"]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("sends exactly the listed properties, to the events endpoint only", async () => {
    at("https://utir.dev/?utm_source=newsletter&utm_campaign=ann%40example.com&gclid=G123");
    const a = await load(SITE, true);
    a.writeConsent("accepted");
    await a.capture("$pageview", "/");
    await a.capture("signup_link_clicked", "/", { leavingPage: true });
    expect(sent.map((e) => [e.event, e.url.split("?")[0], e.beacon])).toEqual([
      ["$pageview", "https://us.i.posthog.com/e/", false],
      ["signup_link_clicked", "https://us.i.posthog.com/e/", true],
    ]);
    expect(Object.keys(sent[0].properties).sort()).toEqual([
      "$device_id", "$geoip_disable", "$lib", "$lib_version", "$pathname", "$process_person_profile", "$referring_domain",
      "$session_id", "distinct_id", "environment", "token", "utm_source",
    ]);
    expect(sent[0].properties).toMatchObject({ $pathname: "/", environment: "production", $referring_domain: "news.example.com", utm_source: "newsletter" });
  });

  it("drops an unknown property, an unknown event and an unknown page", async () => {
    const { cleanEvent } = await import("./allowlist");
    const event = (name: string, properties: Record<string, unknown>) => ({ uuid: "u", event: name, properties, $set: { email: "a@b.c" }, $set_once: { $initial_current_url: "x" } });
    const clean = cleanEvent(event("$pageview", { $pathname: "/apps", app_name: "secret", $current_url: "https://x/y?z", distinct_id: "ann@example.com", constructor: "x" }), WEB, "staging");
    expect(clean).toEqual({ uuid: "u", event: "$pageview", timestamp: undefined, properties: { $pathname: "/apps", environment: "staging", $geoip_disable: true } });
    expect(cleanEvent(event("$autocapture", { $pathname: "/apps" }), WEB, "staging")).toBeNull();
    expect(cleanEvent(event("$pageview", { $pathname: "/apps/123" }), WEB, "staging")).toBeNull();
  });
});

describe("who", () => {
  it("links the site visit to the user, and resets on sign-out and on a user change", async () => {
    let a = await load(SITE, true);
    a.writeConsent("accepted");
    await a.capture("$pageview", "/");
    const visitor = sent[0].properties.distinct_id;

    at("https://app.utir.dev/apps");
    a = await load(WEB, false);
    await a.setUser(USER_A);
    await a.capture("$pageview", "/apps");
    expect(sent[1]).toMatchObject({ event: "$identify", properties: { distinct_id: USER_A, $anon_distinct_id: visitor } });
    expect(sent[2]).toMatchObject({ event: "$pageview", properties: { distinct_id: USER_A, $session_id: sent[0].properties.$session_id } });
    expect(cookies()["utir-analytics"]).toContain(`${USER_A}.i.`);

    await a.setUser(null);
    await a.capture("$pageview", "/apps");
    expect([USER_A, visitor]).not.toContain(sent[3].properties.distinct_id);
    expect(cookies()["utir-analytics"]).not.toContain(USER_A);

    await a.setUser(USER_A);
    await a.setUser(USER_B); // no sign-out in between
    const merge = sent.at(-1)!;
    expect(merge).toMatchObject({ event: "$identify", properties: { distinct_id: USER_B } });
    expect(merge.properties.$anon_distinct_id).not.toBe(USER_A);
  });

  it("a signed-out page load forgets the previous user's id", async () => {
    at("https://app.utir.dev/apps");
    let a = await load(WEB, false);
    a.writeConsent("accepted");
    await a.setUser(USER_A);
    await a.capture("$pageview", "/apps");
    a = await load(WEB, false);
    await a.setUser(null);
    await a.capture("$pageview", "/accept-invite");
    expect(sent.at(-1)!.properties.distinct_id).not.toBe(USER_A);
  });

  it("an open tab follows a sign-in from another tab", async () => {
    const site = await load(SITE, true);
    site.writeConsent("accepted");
    await site.capture("$pageview", "/");
    const web = await load(WEB, false);
    await web.setUser(USER_A);
    await web.capture("$pageview", "/apps");
    await site.capture("$pageview", "/docs");
    expect(sent.at(-1)!.properties.distinct_id).toBe(USER_A);
  });
});

describe("staging and production", () => {
  it("production shares its cookies across .utir.dev; staging uses other names and ignores them", async () => {
    let a = await load(SITE, true);
    a.writeConsent("accepted");
    await a.capture("$pageview", "/");
    expect(jsdom.cookieJar.getCookiesSync("https://app.utir.dev/").map((c) => [c.key, c.domain, c.secure, c.hostOnly])).toEqual([
      ["utir-consent", "utir.dev", true, false],
      ["utir-analytics", "utir.dev", true, false],
    ]);
    at("https://staging-app.utir.dev/apps");
    const { readConsent } = await import("./cookies");
    expect(document.cookie).toContain("utir-consent=accepted"); // the browser sends it…
    expect(readConsent()).toBeNull(); // …but staging does not treat it as its own
    a = await load(WEB, false);
    a.writeConsent("accepted");
    await a.capture("$pageview", "/apps");
    expect(sent[1].properties.environment).toBe("staging");
    expect(sent[1].properties.distinct_id).not.toBe(sent[0].properties.distinct_id);
    expect(Object.keys(cookies()).sort()).toEqual(["utir-analytics", "utir-analytics-staging", "utir-consent", "utir-consent-staging"]);
  });

  it("starts a new session after 30 idle minutes and ignores a broken cookie", async () => {
    const { readIdentity, writeIdentity } = await import("./cookies");
    const sessionId = `${Date.now().toString(16).padStart(12, "0").replace(/^(.{8})/, "$1-")}-7000-8000-000000000001`;
    writeIdentity({ id: USER_A, identified: true, sessionId });
    expect(readIdentity()).toEqual({ id: USER_A, identified: true, sessionId });
    expect(readIdentity(Date.now() + 31 * 60_000)).toEqual({ id: USER_A, identified: true });
    document.cookie = "utir-analytics=ann@example.com; Domain=.utir.dev; Path=/";
    expect(readIdentity()).toBeNull();
  });
});
