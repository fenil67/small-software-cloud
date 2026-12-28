/**
 * Round-trip test for zipDirectory.
 *
 * Creates a fixture directory with:
 *  - package.json (project marker)
 *  - index.js (regular file)
 *  - src/app.js (file in nested directory)
 *  - .gitignore that ignores ignored.txt
 *  - ignored.txt (should be absent from zip)
 *  - .env (should be absent — HARD_IGNORE)
 *
 * Zips with zipDirectory, unzips with unzipper, and asserts:
 *  - Expected files are present with identical byte content
 *  - ignored.txt and .env are absent
 *  - All paths in the zip use forward slashes
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { zipDirectory } from "./zip";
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

    // .env — excluded by HARD_IGNORE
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
