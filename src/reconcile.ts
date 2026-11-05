import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  exists,
  hash,
  readJSON,
  writeJSON,
  stateRoot,
  mise,
  locked,
  within,
  isRecord,
} from "./shared.ts";
import { getAdapter } from "./adapters/index.ts";
import type {
  Scope,
  ScopeState,
  InstallManifest,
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
  for (const segment of ["/.config/mise/", "/.mise/", "/conf.d/"]) {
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
    "/etc/mise",
    process.env.MISE_GLOBAL_CONFIG_FILE,
    process.env.MISE_SYSTEM_CONFIG_FILE,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map(real);
}
function isGlobal(file: string, roots: readonly string[]): boolean {
  return roots.some((root) => within(root, real(file)));
}
function nativeRecords(scope: Scope): NamedToolRecord[] {
  return records(
    JSON.parse(
      mise(
        ["ls", "--current", "--json", scope.global ? "--global" : "--no-global"],
        scope.global ? "/" : scope.root,
      ),
    ) as NativeToolset,
  );
}
function desired(scope: Scope): Map<string, InstallManifest> {
  const result = new Map<string, InstallManifest>();
  const configs = new Map<string, Record<string, unknown>>();
  for (const record of nativeRecords(scope)) {
    if (
      !record.tool.startsWith("skills:") ||
      (!scope.global && configRoot(record.source?.path || scope.root) !== scope.root)
    )
      continue;
    if (!record.installed || !record.install_path)
      throw new Error(`${record.tool} is not prepared; run mise install`);
    const manifest = readJSON<InstallManifest>(
      path.join(record.install_path, ".skills-install.json"),
    );
    if (
      manifest.schema !== 1 ||
      `skills:${manifest.tool}` !== record.tool ||
      manifest.version !== record.version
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
        options = {
          cli: value.cli as string | undefined,
          agents: value.agents as string | string[] | undefined,
        };
      }
    }
    manifest.cli = options.cli || "vercel-labs/skills";
    manifest.agents = options.agents
      ? (Array.isArray(options.agents) ? options.agents : String(options.agents).split(",")).filter(
          Boolean,
        )
      : null;
    if (result.has(manifest.skill))
      throw new Error(`multiple skills declare the name ${manifest.skill} in ${scope.root}`);
    getAdapter(manifest.cli);
    if (!exists(manifest.source))
      throw new Error(`${record.tool} payload is missing; run mise install`);
    result.set(manifest.skill, manifest);
  }
  return result;
}
export async function reconcile(cwd: string): Promise<string[]> {
  cwd = real(cwd);
  const root = stateRoot();
  const states = path.join(root, "scopes");
  fs.mkdirSync(states, { recursive: true, mode: 0o700 });
  const configs = JSON.parse(mise(["config", "ls", "--json"], cwd)) as NativeConfig[];
  const globals = globalRoots();
  const localRoots = new Set(
    configs
      .filter((record) => !isGlobal(record.path, globals))
      .map((record) => configRoot(record.path)),
  );
  for (const file of fs.readdirSync(states).filter((name) => name.endsWith(".json"))) {
    const state = readJSON<ScopeState>(path.join(states, file));
    if (!state.global && within(state.root, cwd)) localRoots.add(state.root);
  }
  const scopes: Scope[] = [
    { root: real(os.homedir()), global: true },
    ...[...localRoots].sort().map((root) => ({ root, global: false })),
  ];
  const watches = new Set(configs.map((record) => `F\t${path.resolve(record.path)}`));
  const globalConfig =
    process.env.MISE_CONFIG_DIR ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "mise");
  watches.add(`F\t${path.join(globalConfig, "mise.lock")}`);
  watches.add(`D\t${globalConfig}`);
  watches.add(`D\t${path.join(globalConfig, "conf.d")}`);
  const fragments = path.join(globalConfig, "conf.d");
  if (exists(fragments))
    for (const entry of fs.readdirSync(fragments))
      if (fs.statSync(path.join(fragments, entry)).isDirectory())
        watches.add(`D\t${path.join(fragments, entry)}`);
  for (const scope of scopes) {
    if (!exists(scope.root)) continue;
    const stateFile = path.join(states, `${hash(`${scope.global}:${scope.root}`)}.json`);
    await locked(`${stateFile}.lock`, () => {
      const recovery = `${stateFile}.transaction`;
      recover(recovery);
      const state = readJSON<ScopeState>(stateFile, { schema: 1, ...scope, skills: {} });
      const requested = desired(scope);
      // Validate every collision before doing any destructive operation.
      for (const [name, manifest] of requested)
        getAdapter(manifest.cli).validate(scope, manifest, state.skills[name]);
      for (const [name, old] of Object.entries(state.skills)) {
        if (requested.has(name)) continue;
        transaction(recovery, [...getAdapter(old.cli).effects(scope, old, old), stateFile], () => {
          getAdapter(old.cli).remove(scope, old);
          delete state.skills[name];
          writeJSON(stateFile, state);
        });
        console.error(`mise skills: removed ${name} (${scope.global ? "global" : scope.root})`);
      }
      for (const [name, manifest] of requested) {
        if (getAdapter(manifest.cli).unchanged(scope, manifest, state.skills[name])) continue;
        transaction(
          recovery,
          [...getAdapter(manifest.cli).effects(scope, manifest, state.skills[name]), stateFile],
          () => {
            state.skills[name] = getAdapter(manifest.cli).add(scope, manifest, state.skills[name]);
            writeJSON(stateFile, state);
          },
        );
        console.error(`mise skills: installed ${name} (${scope.global ? "global" : scope.root})`);
      }
      if (!exists(stateFile)) writeJSON(stateFile, state);
      watches.add(`F\t${stateFile}`);
      watches.add(`F\t${path.join(scope.root, "mise.lock")}`);
      watches.add(`F\t${path.join(scope.root, "skills-lock.json")}`);
      watches.add(`D\t${path.join(scope.root, ".agents/skills")}`);
      for (const owned of Object.values(state.skills))
        for (const target of Object.keys(owned.targets)) watches.add(`D\t${target}`);
    });
  }
  // A headless use may precede entering a project. Its declarations, not the
  // event queue, determine ownership when that project is eventually entered.
  const pending = path.join(root, "pending");
  if (exists(pending))
    for (const file of fs.readdirSync(pending))
      if (file.startsWith("event.")) fs.unlinkSync(path.join(pending, file));
  watches.add(`D\t${pending}`);
  for (let parent = cwd; ; parent = path.dirname(parent)) {
    for (const name of [
      "mise.toml",
      ".mise.toml",
      "mise.local.toml",
      ".mise.local.toml",
      "mise.lock",
    ])
      watches.add(`F\t${path.join(parent, name)}`);
    watches.add(`D\t${path.join(parent, ".mise")}`);
    watches.add(`D\t${path.join(parent, ".config/mise")}`);
    if (parent === path.dirname(parent)) break;
  }
  for (const watch of [...watches].sort()) {
    if (watch.includes("\n") || watch.slice(2).includes("\t"))
      throw new Error("skill watch paths cannot contain tabs or newlines");
  }
  return [...watches].sort();
}

export async function adopt(_cwd: string, inventory: string): Promise<void> {
  const scope = { root: real(os.homedir()), global: true };
  const requested = desired(scope);
  const { canonical, selectedAgents, snapshot, targets } = await import("./adapters/vercel.ts");
  const approved = readJSON<MigrationInventory>(inventory).skills;
  const stateFile = path.join(stateRoot(), "scopes", `${hash(`true:${scope.root}`)}.json`);
  return locked(`${stateFile}.lock`, () => {
    const state = readJSON<ScopeState>(stateFile, { schema: 1, ...scope, skills: {} });
    for (const [name, manifest] of requested) {
      if (state.skills[name] || !exists(canonical(scope, name))) continue;
      const entry = approved[name];
      if (!entry || entry.repository !== manifest.repository)
        throw new Error(`unapproved migration identity: ${name}`);
      const agents = entry.agents || selectedAgents(scope, manifest);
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
