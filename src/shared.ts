import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { InstalledToolRecord, NativeToolRecord } from "./types.ts";

export const hash = (value: string | Uint8Array): string =>
  crypto.createHash("sha256").update(value).digest("hex");
export const stateRoot = (): string =>
  path.join(
    process.env.MISE_STATE_DIR ||
      path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "mise"),
    "skills",
  );
export const cacheRoot = (): string =>
  process.env.MISE_SKILLS_CACHE_DIR ||
  path.join(process.env.MISE_CACHE_DIR || path.join(os.homedir(), ".cache/mise"), "skills-backend");
export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
export const isErrorCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const within = (root: string, file: string): boolean =>
  file === root || file.startsWith(root + path.sep);
export function exists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}
export function readJSON<T>(file: string): T;
export function readJSON<T>(file: string, fallback: T): T;
export function readJSON<T>(file: string, fallback?: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error) {
    if (isErrorCode(error, "ENOENT") && fallback !== undefined) return fallback;
    throw error;
  }
}
export function writeJSON(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temporary, file);
}
export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}
export function run(command: string, args: readonly string[], options: RunOptions = {}): string {
  const result = Bun.spawnSync([command, ...args], {
    cwd: options.cwd,
    env: { ...process.env, MISE_NO_HOOKS: "1", ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = result.stdout.toString();
  if (result.exitCode !== 0)
    throw new Error(
      `${path.basename(command)} ${args[0] || ""}: ${(result.stderr.toString() || stdout || `exit ${result.exitCode}`).trim()}`,
    );
  return stdout.trimEnd();
}
export async function runAsync(
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<string> {
  const child = Bun.spawn([command, ...args], {
    cwd: options.cwd,
    env: { ...process.env, MISE_NO_HOOKS: "1", ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (status !== 0)
    throw new Error(
      `${path.basename(command)} ${args[0] || ""}: ${(stderr || stdout || `exit ${status}`).trim()}`,
    );
  return stdout.trimEnd();
}
export const mise = (args: readonly string[], cwd: string, offline = true): string =>
  run(process.env.MISE_BIN || "mise", args, { cwd, env: { MISE_OFFLINE: offline ? "1" : "0" } });
export const miseAsync = (args: readonly string[], cwd: string, offline = true): Promise<string> =>
  runAsync(process.env.MISE_BIN || "mise", args, {
    cwd,
    env: { MISE_OFFLINE: offline ? "1" : "0" },
  });
const globalTools = new AsyncLocalStorage<Map<string, InstalledToolRecord>>();
export const withGlobalToolCache = <T>(action: () => T): T => globalTools.run(new Map(), action);
export function globalTool(name: string): InstalledToolRecord {
  const cached = globalTools.getStore()?.get(name);
  if (cached) return cached;
  const records = JSON.parse(
    mise(["ls", "--global", "--current", "--json", name], "/"),
  ) as NativeToolRecord[];
  const record = records.find(
    (entry): entry is InstalledToolRecord =>
      entry.installed && typeof entry.install_path === "string",
  );
  if (!record)
    throw new Error(`skills requires ${name}: install it with mise in the global configuration`);
  globalTools.getStore()?.set(name, record);
  return record;
}
export async function locked<T>(file: string, action: () => T | Promise<T>): Promise<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 120000;
  while (true) {
    try {
      fs.mkdirSync(file, { mode: 0o700 });
      break;
    } catch (error) {
      if (!isErrorCode(error, "EEXIST")) throw error;
      let owner: { pid: number } | null;
      try {
        owner = readJSON<{ pid: number } | null>(path.join(file, "owner.json"), null);
      } catch (race) {
        if (isErrorCode(race, "ENOENT")) continue;
        throw race;
      }
      if (owner) {
        try {
          process.kill(owner.pid, 0);
        } catch (probe) {
          if (isErrorCode(probe, "ESRCH")) {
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
          if (isErrorCode(race, "ENOENT")) continue;
          throw race;
        }
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for skills lock ${file}`);
      await Bun.sleep(30);
    }
  }
  writeJSON(path.join(file, "owner.json"), { pid: process.pid });
  try {
    return await action();
  } finally {
    fs.rmSync(file, { recursive: true, force: true });
  }
}
export function digestDirectory(root: string): string {
  const digest = crypto.createHash("sha256");
  const base = fs.realpathSync(root);
  function walk(directory: string, prefix = "", ancestors: Set<string> = new Set()): void {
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
