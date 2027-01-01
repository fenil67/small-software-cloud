/**
 * Persistent storage: one fixed 1 GB Fly volume per app, mounted at /data.
 * Static sites (nginx) get none.
 */
import fs from "fs/promises";
import path from "path";
import { pool } from "../db";
import type { AppType } from "./appDetector";
import { createVolume, destroyMachine, listMachines, listVolumes } from "./flyClient";

export const VOLUME_NAME = "utir_data";
export const VOLUME_SIZE_GB = 1;
export const DATA_PATH = "/data";
/** Where new apps start. Was "ord" (Chicago), which Fly.io is closing and moving to "iad" (Ashburn). */
export const DEFAULT_REGION = "iad";
/** Same size as [[vm]] in the generated fly.toml. */
export const MACHINE_GUEST = { cpu_kind: "shared", cpus: 1, memory_mb: 256 };

/** Every app that runs a server process gets a volume; nginx-served sites do not. */
export function appNeedsVolume(kind: AppType["kind"]): boolean {
  return kind !== "static" && kind !== "static-build";
}

const GONE_VOLUME_STATES = new Set(["scheduling_destroy", "pending_destroy", "destroying", "destroyed"]);

/**
 * Returns the app's volume, creating it only when there is none.
 *
 * We create it ourselves because `flyctl deploy` only creates volumes on an
 * app's first deploy. For an app that already has a machine without a volume it
 * stops with "needs volumes with name …" (flyctl v0.5.1, validateVolumeConfig).
 * With a volume waiting, flyctl replaces the machine and attaches it.
 *
 * The advisory lock keeps two deploys of one app from both creating a volume.
 */
export async function ensureAppVolume(
  appName: string,
): Promise<{ id: string; region: string; created: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`app-volume:${appName}`]);

    const machines = (await listMachines(appName)).filter(
      (m) => m.state !== "destroyed" && m.state !== "destroying",
    );
    const mine = (await listVolumes(appName)).filter(
      (v) => v.name === VOLUME_NAME && !GONE_VOLUME_STATES.has(v.state),
    );
    let volume = mine.find((v) => v.attached_machine_id) ?? mine[0];
    const created = !volume;
    if (!volume) {
      volume = await createVolume(appName, {
        name: VOLUME_NAME,
        region: machines[0]?.region ?? DEFAULT_REGION,
        size_gb: VOLUME_SIZE_GB,
        compute: MACHINE_GUEST,
      });
    }

    // One volume serves one machine. flyctl asks for a second volume when an app
    // has a second machine, or its machine is in another region, so drop those.
    const region = volume.region;
    const keep =
      machines.find((m) => (m.config?.mounts?.length ?? 0) > 0) ??
      machines.find((m) => (m.region ?? region) === region);
    for (const m of machines) {
      if (m !== keep) await destroyMachine(appName, m.id);
    }

    await client.query("COMMIT");
    return { id: volume.id, region, created };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ─── Project data/ folder ─────────────────────────────────────────────────────

const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|py|rb|go|php)$/i;

/**
 * "link" — the project has a top-level data/ folder to keep on the volume.
 * "code" — it holds source files. Linking would freeze that code at its first
 *          version (volume files are never overwritten) and break its imports.
 * "file" — something that is not a folder has that name (a file or a symlink).
 */
export async function inspectDataDir(dir: string): Promise<{ mode: "none" | "link" | "code" | "file"; codeFile?: string }> {
  const root = path.join(dir, "data");
  const stat = await fs.lstat(root).catch(() => null);
  if (!stat) return { mode: "none" };
  if (!stat.isDirectory()) return { mode: "file" };
  const entries = await fs.readdir(root, { recursive: true });
  const codeFile = entries.find((e) => CODE_FILE_RE.test(e));
  return codeFile ? { mode: "code", codeFile: `data/${codeFile}` } : { mode: "link" };
}

// ─── Container entrypoint ─────────────────────────────────────────────────────

export const ENTRYPOINT_FILE = "ssc-entrypoint.sh";

/**
 * Runs as root before the app: makes /data writable for the app's user only,
 * seeds it from the image, then becomes the app process as that user.
 *
 * Mode 0700 is also what keeps the proxy container out. Fly shows a machine's
 * volume to every container and has no per-container option, but the proxy runs
 * as a non-root user, so it cannot open a directory owned by someone else.
 */
export const ENTRYPOINT_SCRIPT = `#!/bin/sh
# Added by Utir: prepares /data (this app's persistent storage), then starts the app.
# Usage: ssc-entrypoint.sh <user> <command...>
run_as="$1"
shift

if ! grep -q ' ${DATA_PATH} ' /proc/mounts; then
  echo "Utir: persistent storage is not attached at ${DATA_PATH}. Please deploy again." >&2
  exit 1
fi

name=root uid=0 gid=0 home=/root
if [ "$run_as" != root ] && [ "$run_as" != 0 ]; then
  name=
  while IFS=: read -r n _ u g _ h _; do
    if [ "$n" = "$run_as" ] || [ "$u" = "$run_as" ]; then
      name="$n" uid="$u" gid="$g" home="$h"
      break
    fi
  done < /etc/passwd
  if [ -z "$name" ]; then
    name=utirapp uid="$run_as" gid=0 home=/
    echo "$name:x:$uid:$gid::/:/bin/sh" >> /etc/passwd
  fi
fi

[ "$(stat -c %u ${DATA_PATH})" = "$uid" ] || chown -R "$uid:$gid" ${DATA_PATH}
chmod 700 ${DATA_PATH}

# Copies files that are new in the image to the volume. Never overwrites. Each
# file is offered once, so one the app deleted does not come back.
seeded=${DATA_PATH}/.utir-seeded
seed() {
  [ -d "$1" ] || return 0
  (cd "$1" && find . -type d) > /tmp/utir-dirs
  while IFS= read -r d; do
    [ -d "$2/$d" ] || { mkdir -p "$2/$d" && chown "$uid:$gid" "$2/$d"; }
  done < /tmp/utir-dirs
  # Never empty: BusyBox grep -f with an empty file matches every line.
  [ -s "$seeded" ] || echo "# Files Utir copied here from your project" > "$seeded"
  (cd "$1" && find . ! -type d) | while IFS= read -r f; do echo "$2/\${f#./}"; done > /tmp/utir-all
  grep -vxFf "$seeded" /tmp/utir-all > /tmp/utir-new
  while IFS= read -r dst; do
    if [ ! -e "$dst" ] && [ ! -L "$dst" ]; then
      if cp -pP "$1/\${dst#"$2"/}" "$dst.utir-tmp" && chown -h "$uid:$gid" "$dst.utir-tmp" && mv "$dst.utir-tmp" "$dst"; then :; else
        rm -f "$dst.utir-tmp"
        echo "Utir: could not copy $dst to persistent storage." >&2
        continue
      fi
    fi
    echo "$dst" >> "$seeded"
  done < /tmp/utir-new
  rm -f /tmp/utir-dirs /tmp/utir-all /tmp/utir-new
}
seed /opt/utir/seed-root ${DATA_PATH}
seed /opt/utir/seed-data ${DATA_PATH}/app-data

[ "$uid" = 0 ] && exec "$@"
[ "$HOME" = /root ] && export HOME="$home"
if setpriv --help 2>&1 | grep -q -e --reuid; then
  exec setpriv --reuid="$uid" --regid="$gid" --init-groups "$@"
fi
exec su -m -s /bin/sh "$name" -c 'exec "$0" "$@"' "$@"
`;

/**
 * Dockerfile lines that install the entrypoint. They come last in the final
 * stage: the build must see the real data/ folder, not the link.
 *
 * Anything the image already has in /data would be hidden by the mount, so it is
 * kept as a seed too. A Dockerfile may not copy data/ into the image: the empty
 * seed folder then makes the entrypoint create the link's target, because mkdir
 * fails on a link that points nowhere.
 */
export function entrypointDockerLines(linkDataDir: boolean): string {
  const link = linkDataDir
    ? `\nRUN if [ "$(pwd)" != / ]; then if [ -d data ] && [ ! -L data ]; then mv data /opt/utir/seed-data; else mkdir /opt/utir/seed-data; fi; [ -e data ] || ln -s ${DATA_PATH}/app-data data; fi`
    : "";
  return `COPY ${ENTRYPOINT_FILE} /${ENTRYPOINT_FILE}
RUN mkdir -p /opt/utir && if [ -d ${DATA_PATH} ]; then cp -a ${DATA_PATH} /opt/utir/seed-root; fi${link}`;
}

/**
 * Same, for the Dockerfiles we generate. These link data/ even when the project
 * has none, because many apps create ./data at runtime. The build may have produced a
 * data/ folder of its own: if that holds code, it stays in the image.
 */
export function generatedStorageLines(linkDataDir: boolean): string {
  if (!linkDataDir) return entrypointDockerLines(false);
  return `${entrypointDockerLines(false)}
RUN if [ -d data ] && find data -type f | grep -qiE '${CODE_FILE_RE.source.replace(/\(\?:/g, "(")}'; then echo "data/ contains code: not kept between deploys"; else if [ -d data ]; then mv data /opt/utir/seed-data; else mkdir /opt/utir/seed-data; fi; [ -e data ] || ln -s ${DATA_PATH}/app-data data; fi`;
}

export function entrypointArgs(user: string): string[] {
  return ["/bin/sh", `/${ENTRYPOINT_FILE}`, user];
}

// ─── Custom Dockerfiles ───────────────────────────────────────────────────────

/** Official images with a shell, and the ENTRYPOINT each one sets. All run as root by default. */
const KNOWN_BASES: Record<string, string[]> = {
  node: ["docker-entrypoint.sh"],
  python: [],
  ruby: [],
  golang: [],
  alpine: [],
  debian: [],
  ubuntu: [],
};

interface Stage {
  user: string;
  entrypoint: string[];
  entrypointSet: boolean;
  cmd: string[] | null;
}

/** Exec form (JSON array) or shell form, as Docker reads CMD and ENTRYPOINT. */
function parseCommand(rest: string): string[] {
  try {
    const parsed: unknown = JSON.parse(rest);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) return parsed as string[];
  } catch { /* shell form */ }
  return ["/bin/sh", "-c", rest];
}

/**
 * Works out the user and start command of a customer Dockerfile's final stage.
 * Returns null whenever that is not certain (unknown base image, heredoc,
 * variable, custom SHELL): then the Dockerfile is left alone.
 */
export function resolveDockerfileStart(
  content: string,
): { user: string; entrypoint: string[]; cmd: string[] } | null {
  if (/<<-?\s*["']?\w/.test(content) || /^\s*#\s*escape\s*=/im.test(content)) return null;
  const lines = content
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join("\n")
    .replace(/\\[ \t]*\n/g, " ")
    .split("\n");

  const stages = new Map<string, Stage | null>();
  let stage: Stage | null = null;
  let cmdSetHere = false;
  for (const line of lines) {
    const m = line.trim().match(/^(\w+)\s+(.*)$/);
    if (!m) continue;
    const op = m[1].toUpperCase();
    const rest = m[2].trim();
    if (op === "FROM") {
      const [base, as, alias] = rest.split(/\s+/).filter((p) => !p.startsWith("--")).map((p) => p.toLowerCase());
      const image = base.replace(/^docker\.io\//, "").replace(/^library\//, "").split(/[:@]/)[0];
      if (stages.has(base)) {
        const parent = stages.get(base);
        stage = parent ? { ...parent } : null;
      } else {
        stage = Object.hasOwn(KNOWN_BASES, image)
          ? { user: "root", entrypoint: KNOWN_BASES[image], entrypointSet: false, cmd: null }
          : null;
      }
      cmdSetHere = false;
      if (as === "as" && alias) stages.set(alias, stage);
    } else if (!stage) {
      continue;
    } else if (op === "SHELL") {
      stage.user = "$";
    } else if (op === "USER") {
      stage.user = rest.split(":")[0];
    } else if (op === "CMD") {
      stage.cmd = parseCommand(rest);
      cmdSetHere = true;
    } else if (op === "ENTRYPOINT") {
      stage.entrypoint = parseCommand(rest);
      stage.entrypointSet = true;
      if (!cmdSetHere) stage.cmd = null; // Docker drops an inherited CMD here
    }
  }
  if (!stage || !/^[\w.-]+$/.test(stage.user)) return null;
  if (!stage.cmd && !stage.entrypointSet) return null; // would run the base image's own command
  return { user: stage.user, entrypoint: stage.entrypoint, cmd: stage.cmd ?? [] };
}

/**
 * Adds the storage entrypoint to the copy of a customer Dockerfile we build.
 * The customer's own files are not changed. Returns false when it cannot be
 * done safely; the app then still gets /data, writable by root only.
 */
export async function addStorageToCustomDockerfile(dir: string, linkDataDir: boolean): Promise<boolean> {
  const file = path.join(dir, "Dockerfile");
  const content = await fs.readFile(file, "utf8");
  const start = resolveDockerfileStart(content);
  if (!start) return false;

  await fs.writeFile(path.join(dir, ENTRYPOINT_FILE), ENTRYPOINT_SCRIPT);
  // A customer .dockerignore such as "*.sh" must not hide our script.
  for (const name of [".dockerignore", "Dockerfile.dockerignore"]) {
    const ignore = path.join(dir, name);
    if (await fs.stat(ignore).catch(() => null)) await fs.appendFile(ignore, `\n!${ENTRYPOINT_FILE}\n`);
  }
  await fs.writeFile(
    file,
    `${content.trimEnd()}

# Added by Utir: persistent storage at ${DATA_PATH}
USER root
${entrypointDockerLines(linkDataDir)}
ENTRYPOINT ${JSON.stringify([...entrypointArgs(start.user), ...start.entrypoint])}
CMD ${JSON.stringify(start.cmd)}
`,
  );
  return true;
}
