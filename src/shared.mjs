import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

export const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
export const stateRoot = () =>
  path.join(
    process.env.MISE_STATE_DIR ||
      path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "mise"),
    "skills",
  );
export const cacheRoot = () =>
  process.env.MISE_SKILLS_CACHE_DIR ||
  path.join(process.env.MISE_CACHE_DIR || path.join(os.homedir(), ".cache/mise"), "skills-backend");
export const exists = (file) => {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
};
export const within = (root, file) => file === root || file.startsWith(root + path.sep);
export function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && fallback !== undefined) return fallback;
    throw error;
  }
}
export function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temporary, file);
}
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    env: { ...process.env, MISE_NO_HOOKS: "1", ...options.env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${path.basename(command)} ${args[0] || ""}: ${(result.stderr || result.stdout || `exit ${result.status}`).trim()}`,
    );
  return result.stdout.trimEnd();
}
export const mise = (args, cwd, offline = true) =>
  run(process.env.MISE_BIN || "mise", args, { cwd, env: { MISE_OFFLINE: offline ? "1" : "0" } });
export function globalTool(name) {
  const records = JSON.parse(mise(["ls", "--global", "--current", "--json", name], os.tmpdir()));
  const record = records.find((entry) => entry.installed);
  if (!record)
    throw new Error(`skills requires ${name}: install it with mise in the global configuration`);
  return record;
}
export async function locked(file, action) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 120000;
  while (true) {
    try {
      fs.mkdirSync(file, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let owner;
      try {
        owner = readJSON(path.join(file, "owner.json"), null);
      } catch (race) {
        if (race.code === "ENOENT") continue;
        throw race;
      }
      if (owner) {
        try {
          process.kill(owner.pid, 0);
        } catch (probe) {
          if (probe.code === "ESRCH") {
            fs.rmSync(file, { recursive: true, force: true });
            continue;
          }
        }
      } else {
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > 10000) {
            fs.rmSync(file, { recursive: true, force: true });
            continue;
          }
        } catch (race) {
          if (race.code === "ENOENT") continue;
          throw race;
        }
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for skills lock ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }
  writeJSON(path.join(file, "owner.json"), { pid: process.pid });
  try {
    return await action();
  } finally {
    fs.rmSync(file, { recursive: true, force: true });
  }
}
export function digestDirectory(root) {
  const digest = crypto.createHash("sha256");
  const base = fs.realpathSync(root);
  function walk(directory, prefix = "", ancestors = new Set()) {
    const real = fs.realpathSync(directory);
    if (!within(base, real) || ancestors.has(real))
      throw new Error(`unsafe skill symlink: ${directory}`);
    const next = new Set([...ancestors, real]);
    for (const name of fs.readdirSync(directory).sort()) {
      if ([".git", "__pycache__", "__pypackages__", "metadata.json", ".DS_Store"].includes(name))
        continue;
      const file = path.join(directory, name);
      const relative = prefix + name;
      const target = fs.realpathSync(file);
      if (!within(base, target)) throw new Error(`skill symlink leaves its directory: ${file}`);
      const stat = fs.statSync(file);
      if (stat.isDirectory()) walk(file, `${relative}/`, next);
      else if (stat.isFile()) {
        digest.update(`${relative}\0${stat.size}\0`);
        digest.update(fs.readFileSync(file));
      } else throw new Error(`unsupported skill file: ${file}`);
    }
  }
  walk(root);
  return digest.digest("hex");
}
