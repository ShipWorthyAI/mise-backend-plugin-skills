import fs from "node:fs";
import path from "node:path";
import {
  cacheRoot,
  exists,
  hash,
  isErrorCode,
  locked,
  readJSON,
  run,
  stateRoot,
  writeJSON,
} from "./shared.ts";

export const offline = () => /^(1|true|yes|on)$/i.test(process.env.MISE_OFFLINE ?? "");

export function git(root: string, args: readonly string[]): string {
  // Partial clones can otherwise contact the remote implicitly during a read.
  return run("git", ["-C", root, ...args], {
    env: offline() ? { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } : {},
  });
}

export function readCache<T>(file: string, fallback: T): T {
  try {
    return readJSON(file, fallback);
  } catch (error) {
    if (error instanceof SyntaxError) return fallback;
    throw error;
  }
}

// Removing a loose object or a pack changes its parent directory. Use that
// signal to avoid traversing a large repository for each skill in one lookup.
function objectLayout(root: string): string {
  const objects = path.join(root, "objects");
  const entries = fs
    .readdirSync(objects)
    .filter((name) => /^(pack|[0-9a-f]{2})$/.test(name))
    .sort();
  return hash(
    entries
      .map((name) => name + ":" + fs.statSync(path.join(objects, name), { bigint: true }).ctimeNs)
      .join("/"),
  );
}

// A previous cache prune could leave HEAD and a pack index without its pack.
// Verify the raw origin, not the URL after applying user insteadOf rules.
function healthy(root: string, url: string, previousLayout?: string): boolean {
  if (!exists(root)) return false;
  if (!fs.lstatSync(root).isDirectory()) throw new Error(`unsafe mirror path: ${root}`);
  if (!["HEAD", "config", "objects"].every((name) => exists(path.join(root, name)))) return false;
  const packs = path.join(root, "objects/pack");
  if (exists(packs)) {
    const names = new Set(fs.readdirSync(packs));
    for (const name of names) {
      if (/\.(idx|promisor|rev)$/.test(name) && !names.has(name.replace(/\.[^.]+$/, ".pack")))
        return false;
      if (name.endsWith(".pack") && !names.has(name.slice(0, -5) + ".idx")) return false;
    }
  }
  try {
    if (
      git(root, ["rev-parse", "--is-bare-repository"]) !== "true" ||
      git(root, ["config", "--local", "--get-all", "remote.origin.url"]) !== url ||
      git(root, ["config", "--local", "--get-all", "remote.origin.fetch"]) !== "+refs/*:refs/*"
    )
      return false;
    const env = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
    if (!git(root, ["symbolic-ref", "HEAD"]).startsWith("refs/heads/")) return false;
    run("git", ["-C", root, "rev-parse", "--verify", "HEAD^{commit}"], { env });
    if (previousLayout !== objectLayout(root))
      run("git", ["-C", root, "fsck", "--connectivity-only", "--no-dangling"], { env });
    return true;
  } catch {
    return false;
  }
}

interface Mirror {
  root: string;
  cache: string;
  branch: string;
}

function refresh(root: string, url: string): string {
  git(root, ["fetch", "--atomic", "--prune", "origin"]);
  const head = run("git", ["ls-remote", "--symref", "--", url, "HEAD"]);
  const branch = /^ref: (refs\/heads\/[^\t\n]+)\tHEAD$/m.exec(head)?.[1];
  if (!branch) throw new Error("cannot discover default branch");
  git(root, ["rev-parse", "--verify", branch + "^{commit}"]);
  git(root, ["symbolic-ref", "HEAD", branch]);
  return branch;
}

// The caller holds the per-URL lock across validation, publication and use.
// Keep the old directory recoverable if interrupted between the two renames.
function rebuild(root: string, url: string, legacy: string): string {
  const staging = fs.mkdtempSync(root + ".new-");
  const backup = root + ".previous";
  try {
    // Copy a healthy legacy mirror so locally retained pins survive migration,
    // including commits that are no longer reachable from an upstream ref.
    let imported = false;
    if (!exists(root) && exists(legacy) && fs.lstatSync(legacy).isDirectory()) {
      try {
        fs.cpSync(legacy, staging, {
          recursive: true,
          filter: (file) =>
            path.dirname(file) !== legacy || !path.basename(file).startsWith("skills-"),
        });
        imported = healthy(staging, url);
      } catch (error) {
        // An external prune may have removed files during the copy.
        if (!isErrorCode(error, "ENOENT")) throw error;
      }
    }
    if (!imported) {
      if (offline()) throw new Error("no usable skill mirror offline");
      fs.rmSync(staging, { recursive: true });
      const options = path.isAbsolute(url) ? ["--no-hardlinks"] : ["--filter=blob:none"];
      run("git", ["clone", "--mirror", ...options, "--", url, staging]);
      if (!healthy(staging, url)) throw new Error("invalid replacement skill mirror");
    }
    const branch =
      imported && !offline() ? refresh(staging, url) : git(staging, ["symbolic-ref", "HEAD"]);
    if (exists(root)) fs.renameSync(root, backup);
    try {
      fs.renameSync(staging, root);
    } catch (error) {
      if (exists(backup)) fs.renameSync(backup, root);
      throw error;
    }
    if (exists(backup)) fs.rmSync(backup, { recursive: true });
    return branch;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export async function withMirror<T>(
  url: string,
  action: (mirror: Mirror) => T | Promise<T>,
): Promise<T> {
  const key = hash(url);
  const root = path.join(stateRoot(), "repositories", key);
  const cache = path.join(cacheRoot(), "indexes", key);
  const stamp = path.join(cache, "skills-fetch.json");
  return locked(root + ".lock", async () => {
    const backup = root + ".previous";
    if (exists(backup)) {
      if (!exists(root)) fs.renameSync(backup, root);
      else fs.rmSync(backup, { recursive: true });
    }
    const last = readCache<{ parent?: number; layout?: string } | null>(stamp, null);
    let branch: string;
    if (!healthy(root, url, last?.layout)) {
      branch = rebuild(root, url, path.join(cacheRoot(), "repositories", key));
    } else if (offline() || (!path.isAbsolute(url) && last?.parent === process.ppid)) {
      // Share one remote refresh across Lua hooks in the same mise process.
      branch = git(root, ["symbolic-ref", "HEAD"]);
    } else {
      branch = refresh(root, url);
    }
    const result = await action({ root, cache, branch });
    // Reads of a partial clone may have added more packs.
    writeJSON(stamp, {
      parent: offline() ? undefined : process.ppid,
      layout: objectLayout(root),
    });
    return result;
  });
}
