import { describe, it, expect } from "vitest";
import { buildCsp } from "../buildCsp";
import { clerkHostFromKey } from "../clerkCspHosts";

// Synthetic pk_live_ key (host: live.example.com)
const PK_LIVE_KEY = `pk_live_${Buffer.from("live.example.com$").toString("base64")}`;
// Synthetic pk_test_ key (host: test.clerk.accounts.dev)
const PK_TEST_KEY = `pk_test_${Buffer.from("test.clerk.accounts.dev$").toString("base64")}`;

const liveInfo = clerkHostFromKey(PK_LIVE_KEY)!;
const testInfo = clerkHostFromKey(PK_TEST_KEY)!;

// ── Helper ────────────────────────────────────────────────────────────────────

function parseDirective(csp: string, name: string): string {
  const directive = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `));
  if (!directive) throw new Error(`Directive "${name}" not found in CSP: ${csp}`);
  return directive;
}

// ── pk_live_ key ──────────────────────────────────────────────────────────────

describe("buildCsp with pk_live_ key", () => {
  const csp = buildCsp(liveInfo);

  it("script-src contains https://*.protect.clerk.com (bot-protection bootstrap)", () => {
    expect(parseDirective(csp, "script-src")).toContain("https://*.protect.clerk.com");
  });

  it("connect-src contains https://*.protect.clerk.com:* (bot-protection challenge, port wildcard)", () => {
    expect(parseDirective(csp, "connect-src")).toContain("https://*.protect.clerk.com:*");
  });

  it("frame-src contains https://*.protect.clerk.com (bot-protection iframe)", () => {
    expect(parseDirective(csp, "frame-src")).toContain("https://*.protect.clerk.com");
  });

  it("connect-src contains Clerk telemetry hosts", () => {
    const dir = parseDirective(csp, "connect-src");
    expect(dir).toContain("https://clerk-telemetry.com");
    expect(dir).toContain("https://*.clerk-telemetry.com");
  });

  it("script-src contains the specific live FAPI host", () => {
    expect(parseDirective(csp, "script-src")).toContain("https://live.example.com");
  });

  it("script-src does NOT contain *.clerk.accounts.dev (live key — no dev wildcard)", () => {
    expect(parseDirective(csp, "script-src")).not.toContain("*.clerk.accounts.dev");
  });

  it("connect-src contains the specific live FAPI host", () => {
    expect(parseDirective(csp, "connect-src")).toContain("https://live.example.com");
  });

  it("connect-src does NOT contain *.clerk.accounts.dev (live key — no dev wildcard)", () => {
    expect(parseDirective(csp, "connect-src")).not.toContain("*.clerk.accounts.dev");
  });
});

// ── pk_test_ key ──────────────────────────────────────────────────────────────

describe("buildCsp with pk_test_ key", () => {
  const csp = buildCsp(testInfo);

  it("script-src contains https://*.protect.clerk.com (bot-protection bootstrap)", () => {
    expect(parseDirective(csp, "script-src")).toContain("https://*.protect.clerk.com");
  });

  it("connect-src contains https://*.protect.clerk.com:* (bot-protection challenge, port wildcard)", () => {
    expect(parseDirective(csp, "connect-src")).toContain("https://*.protect.clerk.com:*");
  });

  it("frame-src contains https://*.protect.clerk.com (bot-protection iframe)", () => {
    expect(parseDirective(csp, "frame-src")).toContain("https://*.protect.clerk.com");
  });

  it("connect-src contains Clerk telemetry hosts", () => {
    const dir = parseDirective(csp, "connect-src");
    expect(dir).toContain("https://clerk-telemetry.com");
    expect(dir).toContain("https://*.clerk-telemetry.com");
  });

  it("script-src contains *.clerk.accounts.dev wildcard (dev instance)", () => {
    expect(parseDirective(csp, "script-src")).toContain("https://*.clerk.accounts.dev");
  });
});

// ── null key (fallback) ───────────────────────────────────────────────────────

describe("buildCsp with null (key absent)", () => {
  const csp = buildCsp(null);

  it("script-src contains https://*.protect.clerk.com", () => {
    expect(parseDirective(csp, "script-src")).toContain("https://*.protect.clerk.com");
  });

  it("connect-src contains https://*.protect.clerk.com:*", () => {
    expect(parseDirective(csp, "connect-src")).toContain("https://*.protect.clerk.com:*");
  });

  it("frame-src contains https://*.protect.clerk.com", () => {
    expect(parseDirective(csp, "frame-src")).toContain("https://*.protect.clerk.com");
  });

  it("falls back to *.clerk.accounts.dev wildcard", () => {
    expect(parseDirective(csp, "script-src")).toContain("https://*.clerk.accounts.dev");
  });
});

// ── PostHog ───────────────────────────────────────────────────────────────────

describe("buildCsp and PostHog", () => {
  it("with a key adds exactly one host, to connect-src only", () => {
    const [without, withKey] = [buildCsp(liveInfo, false), buildCsp(liveInfo, true)];
    expect(parseDirective(withKey, "connect-src")).toBe(`${parseDirective(without, "connect-src")} https://us.i.posthog.com`);
    expect(withKey.replace(" https://us.i.posthog.com", "")).toBe(without);
  });

  it("without a key does not mention PostHog", () => {
    expect(buildCsp(liveInfo)).not.toContain("posthog");
  });
});
