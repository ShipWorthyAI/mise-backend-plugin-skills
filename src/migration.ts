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
import { git } from "./mirror.ts";
import { repositoryFor, discover } from "./git.ts";
import { readJSON, writeJSON, run, digestDirectory, exists, errorMessage } from "./shared.ts";
import {
  agentAllowlist,
  canonical,
  selectedAgents,
  agentRoot,
  targets,
  snapshot,
} from "./adapters/vercel.ts";

const optionalPackaging = new Set([
  "README.md",
  "metadata.json",
  "rules/_sections.md",
  "rules/_template.md",
]);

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

export interface VerifiedRevision {
  tree: string;
  commit?: string;
}

export function verifyInstalledSkill(
  repository: Pick<Repository, "root">,
  entry: Pick<LegacySkill, "skillFolderHash" | "commit"> & { skillPath: string },
  installed: string,
  verify: string,
): VerifiedRevision {
  const content = fs.readFileSync(path.join(installed, "SKILL.md"));
  const blob = crypto
    .createHash("sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
  const directory = path.posix.dirname(entry.skillPath);
  const treeSpec = directory === "." ? "" : directory;
  const candidates = new Set<string>();
  function check(tree: string): boolean {
    if (!/^[0-9a-f]{40}$/.test(tree) || candidates.has(tree)) return false;
    candidates.add(tree);
    let id: string;
    try {
      id = git(repository.root, ["rev-parse", `${tree}:SKILL.md`]);
    } catch {
      return false;
    }
    if (id !== blob) return false;
    const source = path.join(verify, tree);
    fs.mkdirSync(source);
    const archive = path.join(verify, `${tree}.tar`);
    git(repository.root, ["archive", "--format=tar", `--output=${archive}`, tree]);
    run("tar", ["-xf", archive, "-C", source]);
    return equivalentTree(source, installed);
  }
  function checkCommit(commit: string): string | null {
    if (!/^[0-9a-f]{40}$/.test(commit)) return null;
    let candidate: string;
    try {
      candidate = git(repository.root, ["rev-parse", `${commit}:${entry.skillPath}`]);
    } catch {
      return null;
    }
    if (candidate !== blob) return null;
    let tree: string;
    try {
      tree = git(repository.root, ["rev-parse", `${commit}:${treeSpec}`]);
    } catch {
      return null;
    }
    return check(tree) ? tree : null;
  }
  if (entry.skillFolderHash && check(entry.skillFolderHash)) {
    let commit: string | undefined;
    if (entry.commit && /^[0-9a-f]{40}$/.test(entry.commit)) {
      try {
        if (
          git(repository.root, ["rev-parse", `${entry.commit}:${treeSpec}`]) ===
          entry.skillFolderHash
        )
          commit = entry.commit;
      } catch {
        // Ignore unreachable lock commit; the tree hash itself already verified.
      }
    }
    return commit ? { tree: entry.skillFolderHash, commit } : { tree: entry.skillFolderHash };
  }
  if (entry.commit) {
    const tree = checkCommit(entry.commit);
    if (tree) return { tree, commit: entry.commit };
  }
  const paths = directory === "." ? [entry.skillPath] : [entry.skillPath, directory];
  for (const target of paths) {
    for (const commit of git(repository.root, ["log", "--all", "--format=%H", "--", target])
      .split("\n")
      .filter(Boolean)) {
      const tree = checkCommit(commit);
      if (tree) return { tree, commit };
    }
  }
  throw new Error("installed files do not match a reachable upstream skill revision");
}

export function verifiedTree(
  repository: Pick<Repository, "root">,
  entry: Pick<LegacySkill, "skillFolderHash" | "commit"> & { skillPath: string },
  installed: string,
  verify: string,
): string {
  return verifyInstalledSkill(repository, entry, installed, verify).tree;
}

// Explicit migration only: ordinary reconciliation never adopts foreign files.
export async function prepareMigration(
  legacyFile: string,
  outputFile: string,
  projectRoot?: string,
): Promise<MigrationInventory> {
  const legacy = readJSON<LegacyLock>(legacyFile);
  const allowed = agentAllowlist();
  const scope: Scope = projectRoot
    ? { global: false, root: fs.realpathSync(projectRoot) }
    : { global: true, root: fs.realpathSync(os.homedir()) };
  const inventory: MigrationInventory = {
    schema: 1,
    scope,
    skills: {},
    missing: [],
    errors: [],
  };
  fs.mkdirSync(path.dirname(outputFile), { recursive: true, mode: 0o700 });
  for (const [name, entry] of Object.entries(legacy.skills || {})) {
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
          const skillPath =
            entry.skillPath || discover(repository, entry.commit || repository.branch).file;
          const verified = verifyInstalledSkill(
            repository,
            { ...entry, skillPath },
            canonical(scope, name),
            verify,
          );
          const expected = digestDirectory(canonical(scope, name));
          const agents = selectedAgents(scope, { agents: allowed }).filter((agent) =>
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
            skill_path: skillPath,
            tree: verified.tree,
            ...(entry.skillFolderHash ? { legacy_tree: entry.skillFolderHash } : {}),
            ...(verified.commit ? { commit: verified.commit } : {}),
            agents,
            targets: recorded,
          };
          const stale = Boolean(entry.skillFolderHash && verified.tree !== entry.skillFolderHash);
          console.error(`verified existing skill: ${name}${stale ? " (stale lock metadata)" : ""}`);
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
