/**
 * `ssc deploy` says which secret files it did not upload: names only, never contents.
 * The real command runs against a small fake API.
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { deploy } from "../commands/deploy.js";

const CONTENT = "CONTENT_OF_A_SECRET_FILE";
let busy = 0; // uploads to refuse first, because Utir is updating
let fails = false;
let output = "";
let dir: string;

const api = http.createServer((req, res) => {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url === "/v1/deployments/intake/zip") {
    req.resume().on("end", () => (busy-- > 0
      ? json(503, { error: "platform_updating", retry_after: 0 })
      : json(202, { deployment_id: "d1", app_id: "a1", stream_url: "" })));
  } else if (req.url === "/v1/deployments/d1/stream") {
    const events = fails
      ? [{ type: "error", stage: "deploy", message: "Build failed" }, { type: "done" }]
      : [{ type: "status", status: "success" }, { type: "done" }];
    res.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
  } else json(200, { app_startup_logs: null });
});

beforeAll(async () => {
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  vi.stubEnv("SSC_API_URL", `http://127.0.0.1:${(api.address() as { port: number }).port}`);
  vi.stubEnv("SSC_API_KEY", String(Date.now())); // the fake API takes anything
});
afterAll(() => { api.close(); vi.unstubAllEnvs(); });

beforeEach(() => {
  busy = 0;
  fails = false;
  output = "";
  const add = (s: unknown) => { output += String(s); return true; };
  vi.spyOn(console, "error").mockImplementation((s) => { add(`${s}\n`); });
  vi.spyOn(process.stderr, "write").mockImplementation(add);
  vi.spyOn(process.stdout, "write").mockImplementation(add);
  vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssc-deploy-test-"));
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

const addSecrets = () => {
  fs.mkdirSync(path.join(dir, "certs"));
  for (const f of [".env", "certs/server.key"]) fs.writeFileSync(path.join(dir, f), CONTENT);
};
const MESSAGE = `Not uploaded, because these files usually hold secrets:
  .env
  certs/server.key
Set the values your app needs as environment variables instead: npx @utir/ssc env set <app-id> NAME
`;

it("names the secret files it left out, never their contents", async () => {
  addSecrets();
  await deploy(dir, {});
  expect(output).toContain(MESSAGE);
  expect(output).toContain("Done.");
  expect(output).not.toContain(CONTENT);
});

it("does so once when the upload is retried, and also when the deploy fails", async () => {
  addSecrets();
  busy = 1;
  fails = true;
  await expect(deploy(dir, {})).rejects.toThrow("exit 1");
  expect(output).toContain("Retrying in 0s");
  expect(output.split(MESSAGE)).toHaveLength(2);
  expect(output).not.toContain(CONTENT);
});

it("says nothing when no secret file was left out", async () => {
  fs.writeFileSync(path.join(dir, ".env.example"), "NAME="); // not uploaded either, but holds no secret
  await deploy(dir, {});
  expect(output).toContain("Done.");
  expect(output).not.toMatch(/not uploaded|secret/i);
});
