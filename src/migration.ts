import type {
  Repository,
  LegacySkill,
  LegacyLock,
  MigrationInventory,
  Scope,
  TargetSnapshot,
} from "./types.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { repositoryFor } from "./git.ts";
import { readJSON, writeJSON, run, digestDirectory, exists, errorMessage } from "./shared.ts";
import { canonical, selectedAgents, agentRoot, targets, snapshot } from "./adapters/vercel.ts";

const optionalPackaging = new Set([
  "README.md",
  "metadata.json",
  "rules/_sections.md",
  "rules/_template.md",
]);
const git = (repository: Pick<Repository, "root">, args: readonly string[]): string =>
  run("git", ["-C", repository.root, ...args]);

function equivalentTree(source: string, installed: string): boolean {
  // Older registry packages omitted documentation and rule build templates.
  // Every installed file must still match upstream byte-for-byte.
  for (const name of fs.readdirSync(source)) {
    if (name === "metadata.json") continue;
    const expected = path.join(source, name);
    const actual = path.join(installed, name);
    if (fs.statSync(expected).isDirectory()) {
      if (!exists(actual) || !fs.statSync(actual).isDirectory()) return false;
      if (!equivalentTree(expected, actual)) return false;
    } else if (!exists(actual)) {
      if (!optionalPackaging.has(name) && !optionalPackaging.has(`rules/${name}`)) return false;
    } else if (!fs.readFileSync(expected).equals(fs.readFileSync(actual))) return false;
  }
  for (const name of fs.readdirSync(installed))
    if (
      ![".DS_Store", "metadata.json", "__pycache__", "__pypackages__"].includes(name) &&
      !exists(path.join(source, name))
    )
      return false;
  return true;
}

export function verifiedTree(
  repository: Pick<Repository, "root">,
  entry: Pick<LegacySkill, "skillPath" | "skillFolderHash">,
  installed: string,
  verify: string,
): string {
  const content = fs.readFileSync(path.join(installed, "SKILL.md"));
  const blob = crypto
    .createHash("sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
  const directory = path.posix.dirname(entry.skillPath);
  const candidates = new Set<string>();
  function check(tree: string): boolean {
    if (!/^[0-9a-f]{40}$/.test(tree) || candidates.has(tree)) return false;
    candidates.add(tree);
    let id: string;
    try {
      id = git(repository, ["rev-parse", `${tree}:SKILL.md`]);
    } catch {
      return false;
    }
    if (id !== blob) return false;
    const source = path.join(verify, tree);
    fs.mkdirSync(source);
    const archive = path.join(verify, `${tree}.tar`);
    git(repository, ["archive", "--format=tar", `--output=${archive}`, tree]);
    run("tar", ["-xf", archive, "-C", source]);
    return equivalentTree(source, installed);
  }
  if (check(entry.skillFolderHash)) return entry.skillFolderHash;
  for (const commit of git(repository, ["log", "--all", "--format=%H", "--", entry.skillPath])
    .split("\n")
    .filter(Boolean)) {
    let candidate: string;
    try {
      candidate = git(repository, ["rev-parse", `${commit}:${entry.skillPath}`]);
    } catch {
      continue;
    }
    if (candidate === blob) {
      const tree = git(repository, [
        "rev-parse",
        `${commit}:${directory === "." ? "" : directory}`,
      ]);
      if (check(tree)) return tree;
    }
  }
  throw new Error("installed files do not match a reachable upstream skill revision");
}

// Explicit migration only: ordinary reconciliation never adopts foreign files.
export async function prepareMigration(
  legacyFile: string,
  outputFile: string,
): Promise<MigrationInventory> {
  const legacy = readJSON<LegacyLock>(legacyFile);
  const scope: Scope = { global: true, root: fs.realpathSync(os.homedir()) };
  const inventory: MigrationInventory = { schema: 1, skills: {}, missing: [], errors: [] };
  for (const [name, entry] of Object.entries(legacy.skills)) {
    if (entry.sourceType !== "github") {
      inventory.errors.push(`${name}: unsupported legacy source`);
      continue;
    }
    if (!exists(canonical(scope, name))) {
      inventory.missing.push(name);
      continue;
    }
    try {
      if (fs.lstatSync(canonical(scope, name)).isSymbolicLink())
        throw new Error("canonical skill is a foreign symlink");
      await repositoryFor({ tool: `${entry.source}/${name}` }, (repository) => {
        const verify = fs.mkdtempSync(path.join(path.dirname(outputFile), ".verify-"));
        try {
          const tree = verifiedTree(repository, entry, canonical(scope, name), verify);
          const expected = digestDirectory(canonical(scope, name));
          const agents = selectedAgents(scope, { agents: null }).filter((agent) =>
            exists(path.join(agentRoot(scope, agent), name)),
          );
          const recorded: Record<string, TargetSnapshot> = {};
          for (const target of targets(scope, name, agents)) {
            if (!exists(target)) continue;
            const value = snapshot(target);
            if (
              value.kind === "link" &&
              fs.realpathSync(target) !== fs.realpathSync(canonical(scope, name))
            )
              throw new Error(`foreign agent link ${target}`);
            if (value.kind === "directory" && value.digest !== expected)
              throw new Error(`modified agent copy ${target}`);
            recorded[target] = value;
          }
          inventory.skills[name] = {
            repository: entry.source,
            skill_path: entry.skillPath,
            tree,
            legacy_tree: entry.skillFolderHash,
            agents,
            targets: recorded,
          };
          console.error(
            `verified existing skill: ${name}${tree !== entry.skillFolderHash ? " (stale lock metadata)" : ""}`,
          );
        } finally {
          fs.rmSync(verify, { recursive: true, force: true });
        }
      });
    } catch (error) {
      inventory.errors.push(`${name}: ${errorMessage(error)}`);
      console.error(`migration conflict: ${name}: ${errorMessage(error)}`);
    }
  }
  writeJSON(outputFile, inventory);
  if (inventory.errors.length)
    throw new Error(
      `migration verification found ${inventory.errors.length} conflicts; see ${outputFile}`,
    );
  return inventory;
}
