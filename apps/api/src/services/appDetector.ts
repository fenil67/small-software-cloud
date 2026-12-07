/**
 * Rule-based app-type detection.
 *
 * Detection priority (first match wins):
 *   1. Dockerfile present → pass-through (user knows what they're doing)
 *   2. package.json with a start script or "main" field → Node web service
 *   3. requirements.txt + a recognisable WSGI/ASGI entrypoint → Python web service
 *   4. index.html at root (or only static files) → static site
 *   5. Unrecognised → throw with a helpful message
 */

import fs from "fs/promises";
import path from "path";

export type AppType =
  | { kind: "dockerfile" }
  | { kind: "node"; packageManager: "npm" | "pnpm" | "yarn"; startCommand: string }
  | { kind: "python"; server: "gunicorn" | "uvicorn"; entrypoint: string }
  | { kind: "static" }
  | { kind: "static-build"; packageManager: "npm" | "pnpm" | "yarn"; outputDir: string };

export async function detectAppType(dir: string): Promise<AppType> {
  const entries = await fs.readdir(dir);
  const has = (name: string) => entries.some((e) => e.toLowerCase() === name.toLowerCase());

  // ─── 1. Existing Dockerfile ───────────────────────────────────────────────
  if (has("Dockerfile") || has("dockerfile")) {
    return { kind: "dockerfile" };
  }

  // ─── 2. Node.js ───────────────────────────────────────────────────────────
  if (has("package.json")) {
    const raw = await fs.readFile(path.join(dir, "package.json"), "utf8");
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(raw);
    } catch {
      throw new Error("package.json is not valid JSON");
    }

    const scripts = (pkg.scripts as Record<string, string>) ?? {};
    const startCommand = scripts.start ?? scripts["start:prod"] ?? null;
    const buildCommand = scripts.build ?? null;

    const pm = has("pnpm-lock.yaml")
      ? "pnpm"
      : has("yarn.lock")
      ? "yarn"
      : "npm";

    // static-build: has a build script but no start/main → Vite, CRA, etc.
    // Checked BEFORE the "no start script" error so a Vite project is never
    // rejected with a confusing "add a start script" message.
    if (buildCommand && !startCommand && !pkg.main) {
      const allDeps: Record<string, string> = {
        ...((pkg.dependencies as Record<string, string>) ?? {}),
        ...((pkg.devDependencies as Record<string, string>) ?? {}),
      };
      const hasVite =
        "vite" in allDeps ||
        entries.some((e) => /^vite\.config\./i.test(e));
      const hasReactScripts = "react-scripts" in allDeps;
      const outputDir = hasVite ? "dist" : hasReactScripts ? "build" : "dist";
      return { kind: "static-build", packageManager: pm, outputDir };
    }

    if (!startCommand && !pkg.main) {
      throw new Error(
        'Found package.json but no "start" script, "build" script, or "main" field. ' +
          'Add a "start" script (e.g. "node index.js") to run a server, ' +
          'or a "build" script (e.g. Vite or Create React App) for a static build.'
      );
    }

    return { kind: "node", packageManager: pm, startCommand: startCommand ?? `node ${pkg.main}` };
  }

  // ─── 3. Python ────────────────────────────────────────────────────────────
  if (has("requirements.txt")) {
    // Determine WSGI vs ASGI by scanning requirements.txt for known servers/frameworks
    const reqRaw = await fs.readFile(
      path.join(dir, "requirements.txt"),
      "utf8"
    );
    const reqLines = reqRaw.toLowerCase().split("\n");
    const hasAsgi =
      reqLines.some((l) => l.startsWith("fastapi") || l.startsWith("starlette") || l.startsWith("uvicorn"));

    // Find the entrypoint module (e.g. "app", "main", "wsgi", "asgi")
    const entrypointCandidates = ["app.py", "main.py", "wsgi.py", "asgi.py", "server.py"];
    let entryFile: string | null = null;
    for (const candidate of entrypointCandidates) {
      if (has(candidate)) {
        entryFile = candidate.replace(".py", "");
        break;
      }
    }

    // Check Procfile for the app variable name
    if (!entryFile && has("Procfile")) {
      const procfile = await fs.readFile(path.join(dir, "Procfile"), "utf8");
      const webLine = procfile.split("\n").find((l) => l.startsWith("web:"));
      if (webLine) {
        // e.g. "web: gunicorn myapp.wsgi:application"
        const match = webLine.match(/(?:gunicorn|uvicorn)\s+(\S+)/);
        if (match) {
          return {
            kind: "python",
            server: webLine.includes("uvicorn") ? "uvicorn" : "gunicorn",
            entrypoint: match[1],
          };
        }
      }
    }

    if (!entryFile) {
      // Default guess: app.py with an "app" variable
      entryFile = "app";
    }

    return {
      kind: "python",
      server: hasAsgi ? "uvicorn" : "gunicorn",
      entrypoint: `${entryFile}:app`,
    };
  }

  // ─── 4. Static site ───────────────────────────────────────────────────────
  if (has("index.html")) {
    return { kind: "static" };
  }

  throw new Error(
    "Couldn't detect an app type. Supported: Node (package.json), Python (requirements.txt), " +
      "a Dockerfile, or a static site with index.html at the root."
  );
}
