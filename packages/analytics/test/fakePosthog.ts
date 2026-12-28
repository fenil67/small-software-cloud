/** Test only: a fake network that decodes what the real posthog-js sends. */
import { gunzipSync } from "node:zlib";
import { vi } from "vitest";

export interface Sent { url: string; beacon: boolean; uuid: string; event: string; properties: Record<string, unknown> }

declare const jsdom: { window: Window };

async function decode(body: unknown): Promise<string> {
  let bytes: Buffer;
  if (typeof body === "string") bytes = Buffer.from(body);
  else if (typeof (body as Blob).size === "number") {
    bytes = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(Buffer.from(new Uint8Array(reader.result as ArrayBuffer)));
      reader.onerror = reject;
      reader.readAsArrayBuffer(body as Blob);
    });
  } else bytes = Buffer.from(new Uint8Array(body as ArrayBuffer));
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return gunzipSync(bytes).toString();
  const text = bytes.toString();
  return text.startsWith("{") ? text : Buffer.from(text, "base64").toString();
}

export function fakePosthog() {
  const sent: Sent[] = [];
  const errors: unknown[] = [];
  const record = (url: unknown, body: unknown, beacon: boolean) =>
    void decode(body).then((text) => {
      for (const e of (JSON.parse(text) as { batch: Sent[] }).batch) sent.push({ ...e, url: String(url), beacon });
      sent.sort((a, b) => (a.uuid < b.uuid ? -1 : 1)); // UUID v7: the order they were captured in
    }).catch((e) => errors.push(e));

  vi.stubGlobal("fetch", async (url: unknown, init: { body: unknown }) => { record(url, init.body, false); return new Response("{}"); });
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: (url: unknown, body: unknown) => { record(url, body, true); return true; } });
  // posthog-js ignores browsers that look like bots, and jsdom does
  Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Macintosh) Chrome/140.0" });
  // Node 25 has its own empty localStorage that hides the one from jsdom
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  vi.stubGlobal("sessionStorage", jsdom.window.sessionStorage);

  /** Compression is asynchronous: wait until everything has arrived. */
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 40));
    if (errors.length > 0) throw errors[0];
  };
  return { sent, settle };
}
