/**
 * Round-trip test for zipDirectory.
 *
 * Creates a fixture directory with:
 *  - package.json (project marker)
 *  - index.js (regular file)
 *  - src/app.js (file in nested directory)
 *  - .gitignore that ignores ignored.txt
 *  - ignored.txt (should be absent from zip)
 *  - .env (should be absent — SECRET_FILES)
 *
 * Zips with zipDirectory, unzips with unzipper, and asserts:
 *  - Expected files are present with identical byte content
 *  - ignored.txt and .env are absent
 *  - All paths in the zip use forward slashes
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import ignore from "ignore";
import { listLeftOut, SECRET_FILES, zipDirectory } from "./zip";
import { normalizeAppUrl } from "./appUrl";
import fs from "fs";
import path from "path";
import os from "os";
import unzipper from "unzipper";

describe("zipDirectory round-trip", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssc-zip-test-"));

    // Project marker (required by zipDirectory)
    fs.writeFileSync(path.join(tmpDir, "package.json"), '{"name":"fixture"}');

    // Regular top-level file
    fs.writeFileSync(path.join(tmpDir, "index.js"), 'console.log("hello")');

    // Nested directory + file
    fs.mkdirSync(path.join(tmpDir, "src"));
    fs.writeFileSync(path.join(tmpDir, "src", "app.js"), "module.exports = {}");

    // .gitignore that ignores ignored.txt
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "ignored.txt\n");

    // File listed in .gitignore — must be excluded
    fs.writeFileSync(path.join(tmpDir, "ignored.txt"), "SHOULD NOT APPEAR");

    // .env — excluded by SECRET_FILES
    fs.writeFileSync(path.join(tmpDir, ".env"), "SECRET=abc123");
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("includes expected files, excludes .env and gitignored file, uses forward-slash paths", async () => {
    const buf = await zipDirectory(tmpDir);
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.length).toBeGreaterThan(0);

    // Open the zip with unzipper
    const zip = await unzipper.Open.buffer(buf);
    const entryPaths = zip.files.map((f) => f.path);

    // Expected files are present
    expect(entryPaths).toContain("package.json");
    expect(entryPaths).toContain("index.js");
    expect(entryPaths).toContain("src/app.js");

    // Excluded files are absent
    expect(entryPaths).not.toContain(".env");
    expect(entryPaths).not.toContain("ignored.txt");

    // All paths use forward slashes (not backslashes)
    for (const p of entryPaths) {
      expect(p, `path "${p}" contains backslash`).not.toContain("\\");
    }

    // Byte content is identical for index.js
    const indexEntry = zip.files.find((f) => f.path === "index.js");
    expect(indexEntry).toBeDefined();
    const content = await indexEntry!.buffer();
    expect(content.toString("utf8")).toBe('console.log("hello")');

    // Byte content is identical for src/app.js
    const appEntry = zip.files.find((f) => f.path === "src/app.js");
    expect(appEntry).toBeDefined();
    const appContent = await appEntry!.buffer();
    expect(appContent.toString("utf8")).toBe("module.exports = {}");
  });
});

/** Zips a project with these files. The project marker and the .gitignore files are not in the result. */
async function pack(files: string[], gitignores: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssc-secret-test-"));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  try {
    write("package.json", "{}");
    for (const f of files) write(f, "FAKE");
    for (const [folder, text] of Object.entries(gitignores)) write(`${folder}.gitignore`, text);
    const reports: string[][] = [];
    const zip = await unzipper.Open.buffer(await zipDirectory(dir, (paths) => reports.push(paths)));
    const uploaded = zip.files.map((f) => f.path).filter((p) => p !== "package.json" && !p.endsWith(".gitignore"));
    return { uploaded: uploaded.sort(), reports };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("files that usually hold secrets", () => {
  const SECRETS = [
    ".env", ".env.local", ".env.example", ".env.sample", ".env.template", ".env-prod", ".env_prod", "prod.env", ".envrc",
    "server.pem", "server.key", "cert.p12", "cert.pfx", "putty.ppk", "AuthKey.p8", "release.jks", "debug.keystore", "vault.kdbx",
    "id_rsa", "id_rsa.pub", "id_rsa_work", "id_dsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519.old",
    "credentials", "credentials.json", "client_secret_123.json", ".aws/config", ".azure/config", ".gcloud/config", ".kube/config",
    "service-account.json", "service-account-prod.json", "service_account.json", "serviceAccountKey.json",
    "shop-firebase-adminsdk-a1b2c.json", "main.tfstate", "main.tfstate.backup", "prod.tfvars", "prod.tfvars.json",
    ".ssh/config", ".gnupg/config", ".npmrc", ".yarnrc", ".netrc", ".pgpass", ".pypirc", ".git-credentials", ".htpasswd",
    ".streamlit/secrets.toml",
  ];
  const upper = (s: string) => s.toUpperCase();

  it("has a name in this test for every pattern", () => {
    const untested = SECRET_FILES.filter((p) => ignore().add(p).filter(SECRETS).length === SECRETS.length);
    expect(untested).toEqual([]);
  });

  it.each([
    ["at the root", SECRETS],
    ["in a subfolder", SECRETS.map((s) => `a/b/${s}`)],
    ["in upper case", SECRETS.map(upper)],
    ["in mixed case, in a subfolder", SECRETS.map((s) => `a/b/${s.replace(/[a-z]/, upper)}`)],
  ])("are not uploaded: %s", async (_where, files) => {
    expect((await pack(files)).uploaded).toEqual([]);
  });

  it("are not brought back by any .gitignore line", async () => {
    const back = "!.env\n!*.pem\n!id_rsa\n!**\n";
    const files = [...SECRETS, ...SECRETS.map((s) => `a/b/${s}`)];
    expect((await pack(files, { "": back, "a/b/": back })).uploaded).toEqual([]);
  });

  it("do not take normal files with a similar name with them", async () => {
    const normal = [
      ".streamlit/config.toml", "client_secret.ts", "config.env.js", "credentials.ts", "env-prod.ts", "env.ts",
      "env_prod.ts", "environment.json", "keys.ts", "monkey.txt", "service-account.ts", "src/env/index.ts",
      "src/keys/index.ts", "tokens.json",
    ];
    expect((await pack(normal)).uploaded).toEqual(normal);
  });

  it("are reported: each once, a folder by its name, nothing from folders that are left out anyway", async () => {
    const files = [
      ".env", "certs/server.key", ".aws/config", ".aws/credentials", "web/.ssh/id_rsa", "index.js",
      "node_modules/x/cert.pem", "dist/.env", "venv/lib/cacert.pem", "web/tmp/.env", ".env.example", ".env.example.local",
    ];
    const { uploaded, reports } = await pack(files, { "": ".env\nvenv/\n", "web/": "/tmp/\n" });
    expect(reports).toEqual([[".aws/", ".env", ".env.example.local", "certs/server.key", "web/.ssh/"]]);
    expect(uploaded).toEqual(["index.js"]);
  });

  it("are not reported when there are none: a template without values is left out without a word", async () => {
    const files = ["index.js", "node_modules/x/cert.pem", ".env.example", "web/.env.sample", "web/.ENV.TEMPLATE"];
    expect(await pack(files)).toEqual({ uploaded: ["index.js"], reports: [] });
  });

  it("are listed for a message: 10 at most, and a name cannot fake a line of its own", () => {
    const names = Array.from({ length: 12 }, (_, i) => `${i}.pem`);
    expect(listLeftOut(names.slice(0, 10))).toEqual(names.slice(0, 10));
    expect(listLeftOut(names)).toEqual([...names.slice(0, 10), "and 2 more"]);
    expect(listLeftOut(["a\nstatus: success\u001b[2K\u2028.pem"])).toEqual(["a?status: success?[2K?.pem"]);
  });
});

describe(".gitignore", () => {
  it("brings dist back with a !dist line, and only dist", async () => {
    const files = ["dist/app.js", "dist/server.key", "build/app.js", "node_modules/x/index.js"];
    expect((await pack(files)).uploaded).toEqual([]);
    expect((await pack(files, { "": "!dist\n" })).uploaded).toEqual(["dist/app.js"]);
  });

  it("is followed in a subfolder, for that folder only", async () => {
    const { uploaded } = await pack(
      [
        "web/cache/a.txt", "web/src/cache/a.txt", "web/b.local", "web/src/b.local", "web/src/c.md", "web/c.md",
        "cache/a.txt", "b.local", "api/cache/a.txt", "api/b.local", "api/c.md", "webapp/b.local",
      ],
      { "web/": "/cache/\n*.local\n", "web/src/": "*.md\n" },
    );
    expect(uploaded).toEqual([
      "api/b.local", "api/c.md", "api/cache/a.txt", "b.local", "cache/a.txt", "web/c.md", "web/src/cache/a.txt", "webapp/b.local",
    ]);
  });

  it("in a subfolder does not bring back what a higher one leaves out", async () => {
    const files = ["web/keep.txt", "web/src/keep.txt", "web/only.txt", "web/src/only.txt", "web/dist/app.js"];
    const { uploaded } = await pack(files, { "": "keep.txt\n", "web/": "!keep.txt\n!dist\nonly.txt\n", "web/src/": "!only.txt\n!**\n" });
    expect(uploaded).toEqual([]);
  });
});

describe("zipDirectory without a project marker", () => {
  let dir: string;
  const project = (name: string) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "package.json"), "{}");
  };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssc-sub-test-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("suggests the only subfolder that is a project", async () => {
    project("web");
    project("node_modules");
    project(".hidden");
    fs.mkdirSync(path.join(dir, "notes"));
    await expect(zipDirectory(dir)).rejects.toThrow(`No project found here. Did you mean: ssc deploy ${dir}/web`);
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await expect(zipDirectory(".")).rejects.toThrow(/^No project found here\. Did you mean: ssc deploy \.\/web$/);
    } finally {
      process.chdir(cwd);
    }
  });

  it("quotes a name the shell would split", async () => {
    project("my app");
    await expect(zipDirectory(dir)).rejects.toThrow(`ssc deploy '${dir}/my app'`);
  });

  it("does not guess with two projects, or with one two levels down", async () => {
    project("nested/web");
    await expect(zipDirectory(dir)).rejects.toThrow(/No project marker found/);
    project("api");
    project("web");
    await expect(zipDirectory(dir)).rejects.toThrow(/No project marker found/);
  });
});

it("normalizeAppUrl never doubles https://", () => {
  for (const v of ["ssc-a.fly.dev", "https://ssc-a.fly.dev", "https://https://ssc-a.fly.dev"]) {
    expect(normalizeAppUrl(v)).toBe("https://ssc-a.fly.dev");
  }
  for (const v of [null, "", "evil.example", "https://evil.example/x.fly.dev"]) expect(normalizeAppUrl(v)).toBeNull();
});
