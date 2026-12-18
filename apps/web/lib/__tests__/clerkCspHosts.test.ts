import { describe, it, expect } from "vitest";
import { clerkHostFromKey } from "../clerkCspHosts";

// Construct test keys from known hostnames so the test is self-documenting
// and survives key rotation (we never embed real credentials).
const PK_TEST_KEY = `pk_test_${Buffer.from("fake-FAKE000-test.clerk.accounts.dev$").toString("base64")}`;
const PK_LIVE_KEY = `pk_live_${Buffer.from("fake-FAKE000-live.example.com$").toString("base64")}`;

describe("clerkHostFromKey – pk_test_", () => {
  it("decodes the host and sets isDev:true", () => {
    const result = clerkHostFromKey(PK_TEST_KEY);
    expect(result).toEqual({
      host: "fake-FAKE000-test.clerk.accounts.dev",
      isDev: true,
    });
  });
});

describe("clerkHostFromKey – pk_live_", () => {
  it("decodes the host and sets isDev:false", () => {
    const result = clerkHostFromKey(PK_LIVE_KEY);
    expect(result).toEqual({
      host: "fake-FAKE000-live.example.com",
      isDev: false,
    });
  });
});

describe("clerkHostFromKey – edge cases", () => {
  it("undefined → null", () => {
    expect(clerkHostFromKey(undefined)).toBeNull();
  });

  it("empty string → null", () => {
    expect(clerkHostFromKey("")).toBeNull();
  });

  it("wrong prefix → null", () => {
    expect(clerkHostFromKey("sk_test_abc")).toBeNull();
  });

  it("valid prefix but no base64 → null", () => {
    expect(clerkHostFromKey("pk_test_")).toBeNull();
  });

  it("base64 without trailing $ → null", () => {
    // Buffer.from("nodollar").toString("base64") → no "$" at end
    const key = `pk_test_${Buffer.from("no-dollar-sign").toString("base64")}`;
    expect(clerkHostFromKey(key)).toBeNull();
  });

  it("base64 of empty string + $ → null (empty host)", () => {
    const key = `pk_test_${Buffer.from("$").toString("base64")}`;
    expect(clerkHostFromKey(key)).toBeNull();
  });

  it("payload with whitespace → null (would break CSP header)", () => {
    const key = `pk_test_${Buffer.from("bad host name$").toString("base64")}`;
    expect(clerkHostFromKey(key)).toBeNull();
  });
});
