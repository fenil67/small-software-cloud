// @vitest-environment node
/**
 * Speed measurements go through the real Sentry SDK here, because the SDK decides
 * whether beforeSendTransaction runs at all (it does not when it streams spans).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
vi.mock("@sentry/nextjs", async () => {
  const { init, ...sdk } = await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs");
  return {
    ...sdk,
    init: (options: Parameters<typeof init>[0]) => init({
      ...options,
      tracesSampleRate: 1,
      defaultIntegrations: false,
      transport: () => ({
        send: async (envelope: unknown) => { sent.push(JSON.stringify(envelope)); return {}; },
        flush: async () => true,
      }),
    }),
  };
});

const TOKEN = "tok_FAKE000EXAMPLE";

describe.each(["client", "server", "edge"])("sentry.%s.config: speed measurements", (name) => {
  afterEach(async () => {
    const Sentry = await import("@sentry/nextjs");
    Sentry.getCurrentScope().setClient(undefined); // or the SDK keeps the first config
    vi.unstubAllEnvs(); vi.resetModules(); sent.length = 0;
  });

  it("leave without the token in their URLs, query strings and headers", async () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "http://public@localhost:1/1");
    vi.stubEnv("SENTRY_DSN", "http://public@localhost:1/1");
    const Sentry = await import("@sentry/nextjs");
    await import(`../../sentry.${name}.config.ts`);

    Sentry.getIsolationScope().addEventProcessor((event) => ({
      ...event,
      request: {
        url: `https://app.utir.dev/accept-invite?__clerk_ticket=${TOKEN}`,
        query_string: `__clerk_ticket=${TOKEN}&page=2`,
        headers: { cookie: TOKEN, referer: `https://app.utir.dev/x?token=${TOKEN}` },
      },
    }));
    Sentry.addBreadcrumb({ category: "fetch", data: { url: `/v1/apps?token=${TOKEN}` } });
    Sentry.startSpan({
      name: `/accept-invite?__clerk_ticket=${TOKEN}`,
      attributes: { "sentry.segment.name.source": "url", "url.full": `https://app.utir.dev/?code=${TOKEN}`, "http.query": `ticket=${TOKEN}`, "http.request.header.x_api_key": [TOKEN] },
    }, () => Sentry.startSpan({
      name: `GET https://api.utir.dev/v1/apps?token=${TOKEN}`,
      attributes: { url: `https://api.utir.dev/v1/apps?token=${TOKEN}`, "http.query": `?token=${TOKEN}` },
    }, () => {}));
    await Sentry.flush(1000);

    const all = sent.join("\n");
    expect(all).toContain('"type":"transaction"');
    expect(all).toContain("https://api.utir.dev/v1/apps?token=[REDACTED]");
    expect(all).toContain("page=2");
    expect(all).not.toContain(TOKEN);
  });
});
