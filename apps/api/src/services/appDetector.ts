/**
 * Rule-based app-type detection.
 *
 * Detection priority (first match wins):
 *   1. Dockerfile present → pass-through (user knows what they're doing)
 *   2. utir.json present with "type" field → use that type, apply field overrides
 *   3. package.json with a start script or "main" field → Node web service
 *   4. requirements.txt + a recognisable WSGI/ASGI entrypoint → Python web service
 *   5. index.html at root (or only static files) → static site
 *   6. Unrecognised → throw with a helpful message
 *
 * utir.json without "type" applies field overrides on top of auto-detected type.
 */

import fs from "fs/promises";
import path from "path";

export type AppType =
  | { kind: "dockerfile" }
  | { kind: "node"; packageManager: "npm" | "pnpm" | "yarn"; startCommand: string; hasBuildScript: boolean; skipPrune: boolean; port?: number }
  | { kind: "python"; server: "gunicorn" | "uvicorn"; entrypoint: string; port?: number }
  | { kind: "static" }
  | { kind: "static-build"; packageManager: "npm" | "pnpm" | "yarn"; outputDir: string; buildCmd?: string };

// ─── utir.json ────────────────────────────────────────────────────────────────

const UTIR_JSON_KNOWN_FIELDS = new Set(["type", "build", "output", "start", "port"]);

export interface UtirJson {
  type?: "static" | "static-build" | "node" | "python";
  build?: string;
  output?: string;
  start?: string;
  port?: number;
}

/**
 * Reads and strictly validates utir.json from `dir`.
 * Returns null if the file does not exist.
 * Throws a descriptive Error on any validation failure.
 */
export async function readUtirJson(dir: string): Promise<UtirJson | null> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(dir, "utir.json"), "utf8");
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("utir.json is not valid JSON. Fix the syntax and try again.");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("utir.json must be a JSON object.");
  }

  const obj = parsed as Record<string, unknown>;

  // Unknown fields
  const unknown = Object.keys(obj).filter((k) => !UTIR_JSON_KNOWN_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `utir.json has unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.map((k) => `"${k}"`).join(", ")}. ` +
        `Allowed fields: type, build, output, start, port.`,
    );
  }

  // type
  if (obj.type !== undefined) {
    const validTypes = ["static", "static-build", "node", "python"] as const;
    if (!validTypes.includes(obj.type as (typeof validTypes)[number])) {
      throw new Error(
        `utir.json "type" must be one of: ${validTypes.map((t) => `"${t}"`).join(", ")}.`,
      );
    }
  }

  // port
  if (obj.port !== undefined) {
    if (typeof obj.port !== "number" || !Number.isInteger(obj.port) || obj.port < 1 || obj.port > 65535) {
      throw new Error('utir.json "port" must be an integer between 1 and 65535.');
    }
    if (obj.port === 8787) {
      throw new Error(
        "utir.json port 8787 is reserved by the platform. Use a different port (8080 is the default).",
      );
    }
  }

  // output — must be a relative path with no ".." components
  if (obj.output !== undefined) {
    if (typeof obj.output !== "string") {
      throw new Error('utir.json "output" must be a string.');
    }
    if (path.isAbsolute(obj.output)) {
      throw new Error('utir.json "output" must be a relative path (e.g. "dist"), not an absolute path.');
    }
    if (obj.output.split("/").some((seg) => seg === "..")) {
      throw new Error('utir.json "output" must not contain ".." path components.');
    }
  }

  // build, start — must be strings
  if (obj.build !== undefined && typeof obj.build !== "string") {
    throw new Error('utir.json "build" must be a string.');
  }
  if (obj.start !== undefined && typeof obj.start !== "string") {
    throw new Error('utir.json "start" must be a string.');
  }

  return obj as unknown as UtirJson;
}

// ─── Detection helpers ────────────────────────────────────────────────────────

function utirJsonExample(type: "node" | "python" | "static-build" | "static"): string {
  switch (type) {
    case "node":    return '{"type":"node","start":"node server.js"}';
    case "python":  return '{"type":"python","port":8080}';
    case "static-build": return '{"type":"static-build","build":"npm run build","output":"dist"}';
    case "static":  return '{"type":"static"}';
  }
}

function withUtirHint(msg: string, suggestedType: "node" | "python" | "static-build" | "static"): string {
  return (
    msg +
    "\n\nOr create a utir.json at the app root to tell Utir how to run your app:\n  " +
    utirJsonExample(suggestedType)
  );
}

export async function detectAppType(dir: string): Promise<AppType> {
  const entries = await fs.readdir(dir);
  const has = (name: string) => entries.some((e) => e.toLowerCase() === name.toLowerCase());

  // ─── 1. Existing Dockerfile ───────────────────────────────────────────────
  if (has("Dockerfile") || has("dockerfile")) {
    return { kind: "dockerfile" };
  }

  // ─── 2. utir.json (read once; errors surface immediately) ─────────────────
  const utir = await readUtirJson(dir);

  // ─── 3. Node.js ───────────────────────────────────────────────────────────
  if (has("package.json") || utir?.type === "node") {
    let pkg: Record<string, unknown> = {};
    if (has("package.json")) {
      const raw = await fs.readFile(path.join(dir, "package.json"), "utf8");
      try {
        pkg = JSON.parse(raw);
      } catch {
        throw new Error("package.json is not valid JSON");
      }
    }

    const scripts = (pkg.scripts as Record<string, string>) ?? {};
    const rawStartCommand = utir?.start ?? scripts.start ?? scripts["start:prod"] ?? null;
    const buildCommand = scripts.build ?? null;

    const pm = has("pnpm-lock.yaml")
      ? "pnpm"
      : has("yarn.lock")
      ? "yarn"
      : "npm";

    const allDeps: Record<string, string> = {
      ...((pkg.dependencies as Record<string, string>) ?? {}),
      ...((pkg.devDependencies as Record<string, string>) ?? {}),
    };
    const hasVite =
      "vite" in allDeps ||
      entries.some((e) => /^vite\.config\./i.test(e));
    const hasReactScripts = "react-scripts" in allDeps;
    const hasNext = "next" in allDeps;

    // Commands that are static-site dev servers: Vite and CRA.
    // When one of these is the start command and a build script exists, treat the
    // app as a static-build (nginx-served). NOT for Next.js — Next.js is a
    // server-rendered framework whose dev-server is replaced with "next start".
    const isStaticDevServer = (cmd: string | null): boolean => {
      if (!cmd) return false;
      const c = cmd.trim();
      return (
        /^(npx\s+)?vite(\s+(dev|preview))?(\s|$)/.test(c) ||
        /^react-scripts\s+start(\s|$)/.test(c)
      );
    };

    // static-build: has a build script but no start/main → Vite, CRA, etc.
    // Also reclassify when start is a static dev-server (vite, react-scripts start)
    // and there is a build script.
    // Skip this branch when utir.json explicitly sets type=node.
    if (
      buildCommand &&
      utir?.type !== "node" &&
      (!rawStartCommand && !pkg.main || isStaticDevServer(rawStartCommand))
    ) {
      const outputDir = utir?.output ?? (hasVite ? "dist" : hasReactScripts ? "build" : "dist");
      const buildCmd = utir?.build ?? undefined;
      return { kind: "static-build", packageManager: pm, outputDir, ...(buildCmd !== undefined ? { buildCmd } : {}) };
    }

    if (!rawStartCommand && !pkg.main) {
      throw new Error(
        withUtirHint(
          'Found package.json but no "start" script, "build" script, or "main" field. ' +
            'Add a "start" script (e.g. "node index.js") to run a server, ' +
            'or a "build" script (e.g. Vite or Create React App) for a static build.',
          "node",
        ),
      );
    }

    // Resolve start command: replace "next dev" with "next start" so the
    // production image never runs the Next.js development server.
    let resolvedStart = rawStartCommand ?? `node ${pkg.main}`;
    if (/^next\s+dev(\s|$)/.test(resolvedStart.trim()) && hasNext) {
      resolvedStart = "next start";
    }

    const hasBuildScript = !!buildCommand;

    // next start needs TypeScript at runtime to load next.config.ts / next.config.mts.
    // npm prune --omit=dev removes typescript (a devDependency), causing next start to
    // try to install it inside the running container and then exit when it can't.
    // Skip prune when any TS-extension next.config file is present.
    const hasNextConfigTs = entries.some((e) => /^next\.config\.(ts|mts)$/i.test(e));
    const skipPrune = hasNext && hasNextConfigTs;

    const port = utir?.port;
    return { kind: "node", packageManager: pm, startCommand: resolvedStart, hasBuildScript, skipPrune, ...(port !== undefined ? { port } : {}) };
  }

  // ─── 4. Python ────────────────────────────────────────────────────────────
  if (has("requirements.txt") || utir?.type === "python") {
    // Determine WSGI vs ASGI by scanning requirements.txt for known servers/frameworks
    let hasAsgi = false;
    let entryFile: string | null = null;

    if (has("requirements.txt")) {
      const reqRaw = await fs.readFile(path.join(dir, "requirements.txt"), "utf8");
      const reqLines = reqRaw.toLowerCase().split("\n");
      hasAsgi = reqLines.some(
        (l) => l.startsWith("fastapi") || l.startsWith("starlette") || l.startsWith("uvicorn"),
      );
    }

    // Find the entrypoint module (e.g. "app", "main", "wsgi", "asgi")
    const entrypointCandidates = ["app.py", "main.py", "wsgi.py", "asgi.py", "server.py"];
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
          const port = utir?.port;
          return {
            kind: "python",
            server: webLine.includes("uvicorn") ? "uvicorn" : "gunicorn",
            entrypoint: match[1],
            ...(port !== undefined ? { port } : {}),
          };
        }
      }
    }

    if (!entryFile) {
      // Default guess: app.py with an "app" variable
      entryFile = "app";
    }

    const port = utir?.port;
    return {
      kind: "python",
      server: hasAsgi ? "uvicorn" : "gunicorn",
      entrypoint: `${entryFile}:app`,
      ...(port !== undefined ? { port } : {}),
    };
  }

  // ─── 5. utir.json with type=static-build (no package.json) ───────────────
  if (utir?.type === "static-build") {
    throw new Error(
      withUtirHint(
        'utir.json sets type="static-build" but no package.json was found. ' +
          "Add a package.json with a build script.",
        "static-build",
      ),
    );
  }

  // ─── 6. Static site ───────────────────────────────────────────────────────
  if (has("index.html") || utir?.type === "static") {
    return { kind: "static" };
  }

  throw new Error(
    withUtirHint(
      "Couldn't detect an app type. Supported: Node (package.json), Python (requirements.txt), " +
        "a Dockerfile, or a static site with index.html at the root.",
      "node",
    ),
  );
}
