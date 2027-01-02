/**
 * zipDirectory: pack a local folder into a Buffer using yazl,
 * honouring .gitignore patterns via the `ignore` package.
 *
 * Safety checks:
 *  - Refuses the home directory and filesystem root
 *  - Refuses directories without a recognised project marker file
 *  - Never uploads files that usually hold secrets, whatever .gitignore says
 *  - Leaves out heavyweight build artefacts, unless .gitignore re-includes them
 *  - Caps total zip size at 50 MB
 *  - Prints top-level entries being uploaded to stderr
 */

import yazl from "yazl";
import fs from "fs";
import os from "os";
import path from "path";
import ignore, { Ignore } from "ignore";

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_ZIP_BYTES = 50 * 1024 * 1024; // 50 MB

/**
 * Files and folders that usually hold secrets. Never uploaded: no .gitignore line brings them back.
 * Same syntax as .gitignore, at any depth; upper and lower case are the same. Static sites have the
 * same list in their .dockerignore (apps/api/src/services/dockerfileGen.ts); a test compares the two.
 */
export const SECRET_FILES = [
  // Environment
  ".env",
  ".env.*",
  ".env-*",
  ".env_*",
  "*.env",
  ".envrc",
  // Private keys and key stores
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.ppk",
  "*.p8",
  "*.jks",
  "*.keystore",
  "*.kdbx",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  // Cloud credentials
  ".aws",
  ".azure",
  ".gcloud",
  ".kube",
  "credentials",
  "credentials.json",
  "client_secret*.json",
  "service-account*.json",
  "service_account*.json",
  "serviceAccount*.json",
  "*-firebase-adminsdk-*.json",
  "*.tfstate",
  "*.tfstate.*",
  "*.tfvars",
  "*.tfvars.json",
  // Logins and settings of other tools
  ".ssh",
  ".gnupg",
  ".npmrc",
  ".yarnrc",
  ".netrc",
  ".pgpass",
  ".pypirc",
  ".git-credentials",
  ".htpasswd",
  "**/.streamlit/secrets.toml",
];

/** Templates without values. ".env.*" leaves them out too, but no message names them. */
const ENV_TEMPLATE = /^\.env\.(example|sample|template)$/i;

/** Also left out, but a "!" line in the project's .gitignore can bring these back. */
const DEFAULT_IGNORE = [
  // SCM
  ".git",
  ".hg",
  ".svn",
  // Dependencies
  "node_modules",
  "vendor",
  ".pnp.js",
  ".pnp.cjs",
  // Build outputs
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".output",
  "__pycache__",
  "*.pyc",
  "*.pyo",
  ".pytest_cache",
  ".mypy_cache",
  // Misc
  ".DS_Store",
  "Thumbs.db",
  "*.log",
  "*.tmp",
  ".cache",
];

/** A project must have at least one of these files at its root. */
const PROJECT_MARKERS = [
  "package.json",
  "requirements.txt",
  "index.html",
  "go.mod",
  "Cargo.toml",
  "pom.xml",
  "Gemfile",
  "pyproject.toml",
  "Dockerfile",
  "dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

const secretFiles = ignore().add(SECRET_FILES);

/** The ignore rules of one folder. `base` is its path in the project: "" or "sub/folder/". */
interface FolderRules {
  base: string;
  ig: Ignore;
}

/** The default list and the project's own .gitignore, in one set so that its "!" lines work. */
function rootRules(dir: string): FolderRules {
  const ig = ignore().add(DEFAULT_IGNORE);
  const gitignorePath = path.join(dir, ".gitignore");
  if (fs.existsSync(gitignorePath)) ig.add(fs.readFileSync(gitignorePath, "utf8"));
  return { base: "", ig };
}

/** True when the rules of any folder from the project root down leave this path out. */
function isIgnored(rules: FolderRules[], relPath: string, isDir: boolean): boolean {
  return rules.some(({ base, ig }) => {
    const p = relPath.slice(base.length);
    // "logs/" in a .gitignore only matches a path that ends in a slash.
    return ig.ignores(p) || (isDir && ig.ignores(`${p}/`));
  });
}

/** Paths for a message: 10 at most. A control character in a name could fake another line. */
export function listLeftOut(paths: string[]): string[] {
  const shown = paths.slice(0, 10).map((p) => p.replace(/[\p{Cc}\u2028\u2029]/gu, "?"));
  return paths.length > shown.length ? [...shown, `and ${paths.length - shown.length} more`] : shown;
}

function hasProjectMarker(dir: string): boolean {
  return PROJECT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)));
}

/** The one direct subfolder that is a project, or null when there is none or more than one. */
function onlyProjectSubfolder(dir: string): string | null {
  const root = [rootRules(dir)];
  const found = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !secretFiles.ignores(e.name) && !isIgnored(root, e.name, true))
    .filter((e) => hasProjectMarker(path.join(dir, e.name)));
  return found.length === 1 ? found[0].name : null;
}

// ─── Main export ──────────────────────────────────────────────────────────────

/** `onSecretsLeftOut` gets the files left out because they usually hold secrets, if there are any. */
export async function zipDirectory(dir: string, onSecretsLeftOut?: (paths: string[]) => void): Promise<Buffer> {
  const resolvedDir = path.resolve(dir);
  const homeDir = os.homedir();

  // Safety: refuse home directory and filesystem root
  if (resolvedDir === homeDir || resolvedDir === path.parse(resolvedDir).root) {
    throw new Error(
      `Refusing to zip the home directory or filesystem root (${resolvedDir}). ` +
        "Please point to a specific project directory.",
    );
  }

  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Directory not found: ${resolvedDir}`);
  }
  const stat = fs.statSync(resolvedDir);
  if (!stat.isDirectory()) {
    throw new Error(`Not a directory: ${resolvedDir}`);
  }

  // Safety: require a project marker
  if (!hasProjectMarker(resolvedDir)) {
    const sub = onlyProjectSubfolder(resolvedDir);
    if (sub) {
      const target = path.isAbsolute(dir) ? path.join(dir, sub) : `./${path.join(dir, sub)}`;
      // Quoted for the shell when the name has a space or other special character.
      const arg = /^[\w./-]+$/.test(target) ? target : `'${target.replace(/'/g, "'\\''")}'`;
      throw new Error(`No project found here. Did you mean: ssc deploy ${arg}`);
    }
    throw new Error(
      `No project marker found in ${resolvedDir}. ` +
        "Expected one of: " +
        PROJECT_MARKERS.join(", ") +
        ". Make sure you are pointing at your project root.",
    );
  }

  const root = [rootRules(resolvedDir)];

  // Print top-level entries being included (to stderr, so it doesn't pollute stdout)
  const topLevel = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const includedTopLevel = topLevel
    .filter((e) => !secretFiles.ignores(e.name) && !isIgnored(root, e.name, e.isDirectory()))
    .map((e) => e.name);
  process.stderr.write(`[ssc] Uploading from: ${resolvedDir}\n`);
  process.stderr.write(`[ssc] Top-level entries: ${includedTopLevel.join(", ")}\n`);

  let totalBytes = 0;

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let rejected = false;

    const zipfile = new yazl.ZipFile();

    zipfile.outputStream.on("data", (chunk: Buffer) => {
      if (rejected) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_ZIP_BYTES) {
        rejected = true;
        reject(
          new Error(
            `Zipped project exceeds the 50 MB upload limit (${(totalBytes / 1024 / 1024).toFixed(1)} MB so far). ` +
              "Add large files/directories to .gitignore and try again.",
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    zipfile.outputStream.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    zipfile.outputStream.on("error", reject);

    const leftOut: string[] = [];

    // Walk directory and add files not matched by ignore rules
    function addDir(absDir: string, base: string, rules: FolderRules[]): void {
      const entries = fs.readdirSync(absDir, { withFileTypes: true });
      // The .gitignore of a subfolder counts for that folder only, on top of the ones above it.
      if (base && entries.some((e) => e.name === ".gitignore" && e.isFile())) {
        const ig = ignore().add(fs.readFileSync(path.join(absDir, ".gitignore"), "utf8"));
        rules = [...rules, { base, ig }];
      }
      for (const entry of entries) {
        const relPath = base + entry.name;
        const isDir = entry.isDirectory();

        if (secretFiles.ignores(relPath)) {
          if (!ENV_TEMPLATE.test(entry.name)) leftOut.push(isDir ? `${relPath}/` : relPath);
          continue;
        }
        if (isIgnored(rules, relPath, isDir)) continue;
        if (entry.isSymbolicLink()) continue;

        const absPath = path.join(absDir, entry.name);
        if (isDir) {
          addDir(absPath, `${relPath}/`, rules);
        } else if (entry.isFile()) {
          zipfile.addFile(absPath, relPath);
        }
      }
    }

    addDir(resolvedDir, "", root);
    if (leftOut.length > 0) onSecretsLeftOut?.(leftOut.sort());
    zipfile.end();
  });
}
