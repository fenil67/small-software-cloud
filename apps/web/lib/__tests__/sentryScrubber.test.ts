import { describe, it, expect } from "vitest";
import { scrubString, scrubEvent, scrubBreadcrumb } from "../sentryScrubber";
import type { ScrubbableEvent, ScrubbableBreadcrumb } from "../sentryScrubber";

// ─── scrubString ─────────────────────────────────────────────────────────────

describe("scrubString – emails", () => {
  it("redacts a plain email address", () => {
    expect(scrubString("user@example.com")).toBe("[email]");
  });

  it("redacts email embedded in a message", () => {
    expect(scrubString("Login failed for alice@corp.io")).toBe("Login failed for [email]");
  });

  it("leaves non-email text unchanged", () => {
    expect(scrubString("hello world")).toBe("hello world");
  });
});

describe("scrubString – Bearer token", () => {
  it("redacts Bearer token", () => {
    expect(scrubString("Authorization: Bearer FAKE000EXAMPLE000TOKEN")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
  });

  it("is case-insensitive for Bearer", () => {
    expect(scrubString("bearer FAKE000EXAMPLE000TOKEN")).toBe("Bearer [REDACTED]");
  });
});

describe("scrubString – FlyV1 token", () => {
  it("redacts FlyV1 token", () => {
    expect(scrubString("FlyV1 fm2_FAKE000EXAMPLE=")).toBe("FlyV1 [REDACTED]");
  });
});

describe("scrubString – fm2_ / fo1_ prefix tokens", () => {
  it("redacts fm2_ token", () => {
    expect(scrubString("token=fm2_FAKE000EXAMPLE")).toBe("token=fm2_[REDACTED]");
  });

  it("redacts fo1_ token", () => {
    expect(scrubString("fo1_FAKE000EXAMPLE=")).toBe("fo1_[REDACTED]");
  });
});

describe("scrubString – Clerk keys", () => {
  it("redacts sk_test_ key", () => {
    expect(scrubString("sk_test_FAKE000EXAMPLE")).toBe("sk_test_[REDACTED]");
  });

  it("redacts sk_live_ key", () => {
    expect(scrubString("sk_live_FAKE000EXAMPLE")).toBe("sk_live_[REDACTED]");
  });

  it("redacts pk_test_ key", () => {
    expect(scrubString("pk_test_FAKE000EXAMPLE")).toBe("pk_test_[REDACTED]");
  });

  it("redacts pk_live_ key", () => {
    expect(scrubString("pk_live_FAKE000EXAMPLE")).toBe("pk_live_[REDACTED]");
  });
});

describe("scrubString – ssc_ API keys", () => {
  it("redacts ssc_ prefixed key", () => {
    expect(scrubString("ssc_FAKE000-EXAMPLE")).toBe("ssc_[REDACTED]");
  });

  it("redacts ssc_ key embedded in a message", () => {
    expect(scrubString("API key ssc_FAKE000EXAMPLE was used")).toBe("API key ssc_[REDACTED] was used");
  });
});

// ─── scrubEvent ──────────────────────────────────────────────────────────────

describe("scrubEvent – sensitive headers", () => {
  it("redacts Authorization header", () => {
    const event: ScrubbableEvent = {
      request: { headers: { Authorization: "Bearer FAKE000EXAMPLE000", "content-type": "application/json" } },
    };
    const result = scrubEvent(event);
    expect(result.request!.headers!["Authorization"]).toBe("[REDACTED]");
    expect(result.request!.headers!["content-type"]).toBe("application/json");
  });

  it("redacts cookie header case-insensitively", () => {
    const event: ScrubbableEvent = {
      request: { headers: { Cookie: "session=abc" } },
    };
    const result = scrubEvent(event);
    expect(result.request!.headers!["Cookie"]).toBe("[REDACTED]");
  });

  it("redacts set-cookie header", () => {
    const event: ScrubbableEvent = {
      request: { headers: { "set-cookie": "token=xyz; HttpOnly" } },
    };
    const result = scrubEvent(event);
    expect(result.request!.headers!["set-cookie"]).toBe("[REDACTED]");
  });
});

describe("scrubEvent – request body removed", () => {
  it("removes data field entirely", () => {
    const event: ScrubbableEvent = {
      request: { data: { password: "secret123" } },
    };
    const result = scrubEvent(event);
    expect(result.request!.data).toBeUndefined();
  });
});

describe("scrubEvent – cookies field removed", () => {
  it("removes cookies field entirely", () => {
    const event: ScrubbableEvent = {
      request: { cookies: { session: "abc123" } },
    };
    const result = scrubEvent(event);
    expect(result.request!.cookies).toBeUndefined();
  });
});

describe("scrubEvent – env vars removed", () => {
  it("removes env field entirely", () => {
    const event: ScrubbableEvent = {
      request: { env: { DATABASE_URL: "postgres://..." } },
    };
    const result = scrubEvent(event);
    expect(result.request!.env).toBeUndefined();
  });
});

describe("scrubEvent – sensitive query params", () => {
  it("redacts code param in string query string", () => {
    const event: ScrubbableEvent = {
      request: { query_string: "?code=abc123&foo=bar" },
    };
    const result = scrubEvent(event);
    expect(result.request!.query_string).toBe("?code=[REDACTED]&foo=bar");
  });

  it("redacts token param in Record query string", () => {
    const event: ScrubbableEvent = {
      request: { query_string: { token: "secretvalue", page: "1" } },
    };
    const result = scrubEvent(event);
    expect((result.request!.query_string as Record<string, string>)["token"]).toBe("[REDACTED]");
    expect((result.request!.query_string as Record<string, string>)["page"]).toBe("1");
  });

  it("redacts otp param in array query string", () => {
    const event: ScrubbableEvent = {
      request: { query_string: [["otp", "123456"], ["foo", "bar"]] },
    };
    const result = scrubEvent(event);
    const qs = result.request!.query_string as Array<[string, string]>;
    expect(qs[0][1]).toBe("[REDACTED]");
    expect(qs[1][1]).toBe("bar");
  });
});

describe("scrubEvent – message scrubbed", () => {
  it("scrubs email in event message", () => {
    const event: ScrubbableEvent = { message: "Error for user@example.com" };
    const result = scrubEvent(event);
    expect(result.message).toBe("Error for [email]");
  });

  it("leaves non-sensitive message unchanged", () => {
    const event: ScrubbableEvent = { message: "Internal server error" };
    const result = scrubEvent(event);
    expect(result.message).toBe("Internal server error");
  });
});

// ─── scrubBreadcrumb ─────────────────────────────────────────────────────────

describe("scrubBreadcrumb", () => {
  it("scrubs email in breadcrumb message", () => {
    const bc: ScrubbableBreadcrumb = { message: "Fetching data for user@test.com" };
    const result = scrubBreadcrumb(bc);
    expect(result.message).toBe("Fetching data for [email]");
  });

  it("scrubs string values in breadcrumb data", () => {
    const bc: ScrubbableBreadcrumb = {
      data: { token: "Bearer FAKE000EXAMPLE000", page: "home" },
    };
    const result = scrubBreadcrumb(bc);
    expect(result.data!["token"]).toBe("Bearer [REDACTED]");
    expect(result.data!["page"]).toBe("home");
  });

  it("leaves non-string data values unchanged", () => {
    const bc: ScrubbableBreadcrumb = {
      data: { count: 42, flag: true } as unknown as Record<string, unknown>,
    };
    const result = scrubBreadcrumb(bc);
    expect(result.data!["count"]).toBe(42);
    expect(result.data!["flag"]).toBe(true);
  });

  it("does not modify original breadcrumb", () => {
    const bc: ScrubbableBreadcrumb = { message: "user@example.com logged in" };
    scrubBreadcrumb(bc);
    expect(bc.message).toBe("user@example.com logged in");
  });
});
