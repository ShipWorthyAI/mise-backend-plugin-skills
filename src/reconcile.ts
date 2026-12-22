import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  exists,
  hash,
  readJSON,
  writeJSON,
  stateRoot,
  miseAsync,
  withGlobalToolCache,
  locked,
  within,
  isRecord,
  isErrorCode,
} from "./shared.ts";
import { getAdapter } from "./adapters/index.ts";
import { agentAllowlist } from "./adapters/vercel.ts";
import { parseAgents } from "./git.ts";
import type {
  Scope,
  ScopeState,
  InstallManifest,
  BundleManifest,
  NativeToolset,
  NamedToolRecord,
  NativeConfig,
  SourceOptions,
  TargetSnapshot,
  MigrationInventory,
} from "./types.ts";
import { recover, transaction } from "./transaction.ts";

const records = (value: NativeToolset): NamedToolRecord[] =>
  Object.entries(value).flatMap(([tool, entries]) =>
    entries.map((record) => ({ ...record, tool })),
  );
const real = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};
export function configRoot(file: string): string {
  const full = path.resolve(file);
  const parent = path.dirname(full);
  const filename = path.basename(full);
  if (path.basename(parent) === ".config" && /^mise(?:\..+)?\.toml$/.test(filename))
    return real(path.dirname(parent));
  if (path.basename(parent) === "mise" && /^config(?:\..+)?\.toml$/.test(filename))
    return real(
      path.basename(path.dirname(parent)) === ".config"
        ? path.dirname(path.dirname(parent))
        : path.dirname(parent),
    );
  for (const segment of ["/.config/mise/", "/.mise/", "/mise/conf.d/", "/conf.d/"]) {
    const index = full.indexOf(segment);
    if (index !== -1) return real(full.slice(0, index));
  }
  return real(path.dirname(full));
}
function globalRoots(): string[] {
  const base =
    process.env.MISE_CONFIG_DIR ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "mise");
  return [
    base,
    path.join(base, "conf.d"),
    process.env.MISE_SYSTEM_CONFIG_DIR || process.env.MISE_SYSTEM_DIR || "/etc/mise",
    process.env.MISE_GLOBAL_CONFIG_FILE,
    process.env.MISE_SYSTEM_CONFIG_FILE,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map(real);
}
function isGlobal(file: string, roots: readonly string[]): boolean {
  return roots.some((root) => within(root, real(file)));
}
async function nativeRecords(scope: Scope): Promise<NamedToolRecord[]> {
  return records(
    JSON.parse(
      await miseAsync(
        ["ls", "--current", "--json", scope.global ? "--global" : "--no-global"],
        scope.global ? "/" : scope.root,
      ),
    ) as NativeToolset,
  );
}
function desired(
  scope: Scope,
  native: readonly NamedToolRecord[],
  allowed: string[] | null,
): Map<string, InstallManifest> {
  const result = new Map<string, InstallManifest>();
  const configs = new Map<string, Record<string, unknown>>();
  for (const record of native) {
    if (
      !record.tool.startsWith("skills:") ||
      (!scope.global && configRoot(record.source?.path || scope.root) !== scope.root)
    )
      continue;
    if (!record.installed || !record.install_path)
      throw new Error(`${record.tool} is not prepared; run mise install`);
    const installation = readJSON<InstallManifest | BundleManifest>(
      path.join(record.install_path, ".skills-install.json"),
    );
    if (
      (installation.schema !== 1 && installation.schema !== 2) ||
      `skills:${installation.tool}` !== record.tool ||
      installation.version !== record.version
    )
      throw new Error(`invalid skill installation metadata: ${record.tool}`);
    // Manager/agent choices belong to the declaring scope, not to whichever
    // project first populated a shared revision directory.
    let options: SourceOptions = {};
    if (record.source?.path?.endsWith(".toml")) {
      let config = configs.get(record.source.path);
      if (!config) {
        const parsed: unknown = Bun.TOML.parse(fs.readFileSync(record.source.path, "utf8"));
        config = isRecord(parsed) ? parsed : {};
        configs.set(record.source.path, config);
      }
      const value = isRecord(config.tools) ? config.tools[record.tool] : undefined;
      if (isRecord(value)) {
        if (value.cli !== undefined && typeof value.cli !== "string")
          throw new Error(`invalid CLI identifier for ${record.tool}`);
        if (
          value.agents !== undefined &&
          typeof value.agents !== "string" &&
          !(
            Array.isArray(value.agents) &&
            value.agents.every((agent: unknown) => typeof agent === "string")
          )
        )
          throw new Error(`invalid agent list for ${record.tool}`);
        if (value.bundle !== undefined && typeof value.bundle !== "boolean")
          throw new Error("bundle must be a boolean");
        if (value.exclude !== undefined && (!value.bundle || typeof value.exclude !== "string"))
          throw new Error("exclude requires a bundle and a comma-separated list");
        options = {
          bundle: value.bundle,
          exclude: value.exclude as string | undefined,
          cli: value.cli as string | undefined,
          agents: value.agents as string | string[] | undefined,
        };
      }
    }
    if (Boolean(options.bundle) !== (installation.schema === 2))
      throw new Error(`bundle mode changed for ${record.tool}; reinstall this revision`);
    const members = installation.schema === 2 ? installation.members : [installation];
    const excluded = new Set(options.exclude?.split(",").map((name) => name.trim()));
    for (const name of excluded)
      if (!members.some((member) => member.skill === name))
        throw new Error(`unknown excluded skill ${name} in ${record.tool}`);
    const agents = parseAgents(options.agents) ?? allowed;
    if (allowed && agents?.some((agent) => !allowed.includes(agent)))
      throw new Error(`${record.tool} requests an agent outside the global allowlist`);
    for (const manifest of members) {
      if (excluded.has(manifest.skill)) continue;
      manifest.cli = options.cli || "vercel-labs/skills";
      manifest.agents = agents;
      if (result.has(manifest.skill))
        throw new Error(`multiple skills declare the name ${manifest.skill} in ${scope.root}`);
      getAdapter(manifest.cli);
      if (!exists(manifest.source))
        throw new Error(`${record.tool} payload is missing; run mise install`);
      result.set(manifest.skill, manifest);
    }
  }
  return result;
}
async function finishScopes(actions: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(actions);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}
async function reconcileCurrent(cwd: string): Promise<string[]> {
  cwd = real(cwd);
  const root = stateRoot();
  const states = path.join(root, "scopes");
  fs.mkdirSync(states, { recursive: true, mode: 0o700 });
  const globals = globalRoots();
  const watches = new Set([`J\t${states}`]);
  const allowed = agentAllowlist(watches);
  const knownScopes: ScopeState[] = [];
  for (const file of fs.readdirSync(states).filter((name) => name.endsWith(".json"))) {
    const state = readJSON<ScopeState>(path.join(states, file));
    if (!state.global) {
      knownScopes.push(state);
      watches.add(`S\t${state.root}`);
    }
  }
  const globalConfig =
    process.env.MISE_CONFIG_DIR ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "mise");
  watches.add(`F\t${path.join(globalConfig, "mise.lock")}`);
  const systemConfig =
    process.env.MISE_SYSTEM_CONFIG_DIR || process.env.MISE_SYSTEM_DIR || "/etc/mise";
  for (const base of [globalConfig, systemConfig]) {
    watches.add(`N\t${base}`);
    const fragments = path.join(base, "conf.d");
    watches.add(`N\t${fragments}`);
    if (exists(fragments)) {
      let entries: string[];
      try {
        entries = fs.readdirSync(fragments);
      } catch (error) {
        if (isErrorCode(error, "ENOENT") || isErrorCode(error, "ENOTDIR")) entries = [];
        else throw error;
      }
      for (const entry of entries) {
        const target = path.join(fragments, entry);
        try {
          if (fs.statSync(target).isDirectory()) watches.add(`N\t${target}`);
        } catch (error) {
          if (!isErrorCode(error, "ENOENT")) throw error;
        }
      }
    }
  }
  for (const file of [
    process.env.MISE_GLOBAL_CONFIG_FILE,
    process.env.MISE_CONFIG_FILE,
    process.env.MISE_SYSTEM_CONFIG_FILE,
  ])
    if (file) watches.add(`F\t${path.resolve(file)}`);
  const reconcileScope = async (scope: Scope, ready?: Promise<NativeConfig[]>): Promise<void> => {
    if (!exists(scope.root)) return;
    const stateFile = path.join(states, `${hash(`${scope.global}:${scope.root}`)}.json`);
    await locked(`${stateFile}.lock`, async () => {
      const recovery = `${stateFile}.transaction`;
      recover(recovery);
      // Each scope reads its toolset under its own lock. Different scopes can
      // query mise concurrently without losing shadowed parent revisions.
      const [native] = await Promise.all([nativeRecords(scope), ready]);
      const state = readJSON<ScopeState>(stateFile, { schema: 1, ...scope, skills: {} });
      const requested = desired(scope, native, allowed);
      const unchanged = new Set<string>();
      // Validate every collision before doing any destructive operation.
      for (const [name, manifest] of requested) {
        const adapter = getAdapter(manifest.cli);
        // An adapter's unchanged result includes ownership validation. Reuse
        // that result instead of hashing the same destinations a second time.
        if (adapter.unchanged(scope, manifest, state.skills[name])) unchanged.add(name);
        else adapter.validate(scope, manifest, state.skills[name]);
      }
      const removals = Object.entries(state.skills).filter(([name]) => !requested.has(name));
      const additions = [...requested].filter(([name]) => !unchanged.has(name));
      // A bundle may add and drop siblings at the same revision. Journal the
      // entire scope delta so a later manager failure cannot leave a mixed set.
      if (removals.length || additions.length) {
        const files = [stateFile];
        for (const [, old] of removals) {
          const adapter = getAdapter(old.cli);
          adapter.validate(scope, old, old);
          files.push(...adapter.effects(scope, old, old));
        }
        for (const [name, manifest] of additions)
          files.push(...getAdapter(manifest.cli).effects(scope, manifest, state.skills[name]));
        transaction(recovery, files, () => {
          for (const [name, old] of removals) {
            getAdapter(old.cli).remove(scope, old);
            delete state.skills[name];
          }
          for (const [name, manifest] of additions)
            state.skills[name] = getAdapter(manifest.cli).add(scope, manifest, state.skills[name]);
          writeJSON(stateFile, state);
        });
        const label = scope.global ? "global" : scope.root;
        for (const [name] of removals) console.error(`mise skills: removed ${name} (${label})`);
        for (const [name] of additions) console.error(`mise skills: installed ${name} (${label})`);
      }
      if (!exists(stateFile)) writeJSON(stateFile, state);
      if (!scope.global) watches.add(`S\t${scope.root}`);
      watches.add(`F\t${stateFile}`);
      watches.add(`F\t${path.join(scope.root, "mise.lock")}`);
      watches.add(`F\t${path.join(scope.root, "skills-lock.json")}`);
      watches.add(`N\t${path.join(scope.root, ".agents/skills")}`);
      for (const owned of Object.values(state.skills)) {
        // Prompt checks detect missing/replaced installations and entrypoints.
        // Full auxiliary-file digests remain part of reconciliation preflight.
        for (const target of Object.keys(owned.targets)) watches.add(`L\t${target}`);
        watches.add(`F\t${path.join(scope.root, ".agents/skills", owned.skill, "SKILL.md")}`);
      }
    });
  };
  const configsRequest = miseAsync(["config", "ls", "--json"], cwd).then(
    (value) => JSON.parse(value) as NativeConfig[],
  );
  const globalWork = reconcileScope({ root: real(os.homedir()), global: true }, configsRequest);
  const localWork = configsRequest.then(async (configs) => {
    for (const config of configs) watches.add(`F\t${path.resolve(config.path)}`);
    const localRoots = new Set(
      configs
        .filter((record) => !isGlobal(record.path, globals))
        .map((record) => configRoot(record.path)),
    );
    for (const state of knownScopes) if (within(state.root, cwd)) localRoots.add(state.root);
    await finishScopes(
      [...localRoots].sort().map((root) => reconcileScope({ root, global: false })),
    );
  });
  await finishScopes([globalWork, localWork]);
  // A headless use may precede entering a project. Its declarations, not the
  // event queue, determine ownership when that project is eventually entered.
  const pending = path.join(root, "pending");
  if (exists(pending))
    for (const file of fs.readdirSync(pending))
      if (file.startsWith("event.")) fs.unlinkSync(path.join(pending, file));
  watches.add(`N\t${pending}`);
  for (const watch of [...watches].sort()) {
    if (watch.includes("\n") || watch.slice(2).includes("\t"))
      throw new Error("skill watch paths cannot contain tabs or newlines");
  }
  return [...watches].sort();
}
export const reconcile = (cwd: string): Promise<string[]> =>
  withGlobalToolCache(() => reconcileCurrent(cwd));

async function adoptCurrent(_cwd: string, inventory: string): Promise<void> {
  const migration = readJSON<MigrationInventory>(inventory);
  const scope: Scope = migration.scope
    ? { global: Boolean(migration.scope.global), root: real(migration.scope.root) }
    : { root: real(os.homedir()), global: true };
  const allowed = agentAllowlist();
  const requested = desired(scope, await nativeRecords(scope), allowed);
  const { canonical, selectedAgents, snapshot, targets } = await import("./adapters/vercel.ts");
  const approved = migration.skills;
  const stateFile = path.join(
    stateRoot(),
    "scopes",
    `${hash(`${scope.global}:${scope.root}`)}.json`,
  );
  return locked(`${stateFile}.lock`, () => {
    const state = readJSON<ScopeState>(stateFile, { schema: 1, ...scope, skills: {} });
    for (const [name, manifest] of requested) {
      if (state.skills[name] || !exists(canonical(scope, name))) continue;
      const entry = approved[name];
      if (!entry || entry.repository !== manifest.repository)
        throw new Error(`unapproved migration identity: ${name}`);
      const agents = entry.agents || selectedAgents(scope, manifest);
      if (allowed && agents.some((agent) => !allowed.includes(agent)))
        throw new Error(`migration for ${name} includes an agent outside the global allowlist`);
      const saved: Record<string, TargetSnapshot> = {};
      for (const target of targets(scope, name, agents))
        if (exists(target)) saved[target] = snapshot(target);
      if (JSON.stringify(saved) !== JSON.stringify(entry.targets))
        throw new Error(`skill changed since migration backup: ${name}`);
      state.skills[name] = {
        tool: manifest.tool,
        skill: name,
        commit: entry.commit || "adopted",
        cli: manifest.cli,
        agents,
        targets: saved,
      };
    }
    writeJSON(stateFile, state);
  });
}
export const adopt = (cwd: string, inventory: string): Promise<void> =>
  withGlobalToolCache(() => adoptCurrent(cwd, inventory));
