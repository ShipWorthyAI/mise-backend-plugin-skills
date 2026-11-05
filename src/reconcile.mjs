import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exists, hash, readJSON, writeJSON, stateRoot, mise, locked, within } from "./shared.mjs";
import { adapters } from "./adapters/index.mjs";
import { recover, transaction } from "./transaction.mjs";
import { parse as parseToml } from "smol-toml";

const records = (value) =>
  Object.entries(value).flatMap(([tool, entries]) =>
    entries.map((record) => ({ ...record, tool })),
  );
const real = (file) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};
export function configRoot(file) {
  const full = path.resolve(file);
  for (const segment of ["/.config/mise/", "/.mise/", "/conf.d/"]) {
    const index = full.indexOf(segment);
    if (index !== -1) return real(full.slice(0, index));
  }
  return real(path.dirname(full));
}
function globalRoots() {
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
    .filter(Boolean)
    .map(real);
}
function isGlobal(file, roots) {
  return roots.some((root) => within(root, real(file)));
}
function nativeRecords(scope) {
  return records(
    JSON.parse(
      mise(
        ["ls", "--current", "--json", scope.global ? "--global" : "--no-global"],
        scope.global ? "/" : scope.root,
      ),
    ),
  );
}
function desired(scope) {
  const result = new Map();
  const configs = new Map();
  for (const record of nativeRecords(scope)) {
    if (
      !record.tool.startsWith("skills:") ||
      (!scope.global && configRoot(record.source?.path || scope.root) !== scope.root)
    )
      continue;
    if (!record.installed || !record.install_path)
      throw new Error(`${record.tool} is not prepared; run mise install`);
    const manifest = readJSON(path.join(record.install_path, ".skills-install.json"));
    if (
      manifest.schema !== 1 ||
      `skills:${manifest.tool}` !== record.tool ||
      manifest.version !== record.version
    )
      throw new Error(`invalid skill installation metadata: ${record.tool}`);
    // Manager/agent choices belong to the declaring scope, not to whichever
    // project first populated a shared revision directory.
    let options = {};
    if (record.source?.path?.endsWith(".toml")) {
      if (!configs.has(record.source.path))
        configs.set(record.source.path, parseToml(fs.readFileSync(record.source.path, "utf8")));
      const value = configs.get(record.source.path).tools?.[record.tool];
      if (value && !Array.isArray(value) && typeof value === "object") options = value;
    }
    manifest.cli = options.cli || "vercel-labs/skills";
    manifest.agents = options.agents
      ? (Array.isArray(options.agents) ? options.agents : String(options.agents).split(",")).filter(
          Boolean,
        )
      : null;
    if (result.has(manifest.skill))
      throw new Error(`multiple skills declare the name ${manifest.skill} in ${scope.root}`);
    if (!adapters[manifest.cli]) throw new Error(`unsupported skills CLI adapter: ${manifest.cli}`);
    if (!exists(manifest.source))
      throw new Error(`${record.tool} payload is missing; run mise install`);
    result.set(manifest.skill, manifest);
  }
  return result;
}
export async function reconcile(cwd) {
  cwd = real(cwd);
  const root = stateRoot();
  const states = path.join(root, "scopes");
  fs.mkdirSync(states, { recursive: true, mode: 0o700 });
  const configs = JSON.parse(mise(["config", "ls", "--json"], cwd));
  const globals = globalRoots();
  const localRoots = new Set(
    configs
      .filter((record) => !isGlobal(record.path, globals))
      .map((record) => configRoot(record.path)),
  );
  for (const file of fs.readdirSync(states).filter((name) => name.endsWith(".json"))) {
    const state = readJSON(path.join(states, file));
    if (!state.global && within(state.root, cwd)) localRoots.add(state.root);
  }
  const scopes = [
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
      const state = readJSON(stateFile, { schema: 1, ...scope, skills: {} });
      const requested = desired(scope);
      // Validate every collision before doing any destructive operation.
      for (const [name, manifest] of requested)
        adapters[manifest.cli].validate(scope, manifest, state.skills[name]);
      for (const [name, old] of Object.entries(state.skills)) {
        if (requested.has(name)) continue;
        transaction(
          recovery,
          [
            ...Object.keys(old.targets),
            adapters[old.cli].effects(scope, old, old).at(-1),
            stateFile,
          ],
          () => {
            adapters[old.cli].remove(scope, old);
            delete state.skills[name];
            writeJSON(stateFile, state);
          },
        );
        console.error(`mise skills: removed ${name} (${scope.global ? "global" : scope.root})`);
      }
      for (const [name, manifest] of requested) {
        if (adapters[manifest.cli].unchanged(scope, manifest, state.skills[name])) continue;
        transaction(
          recovery,
          [...adapters[manifest.cli].effects(scope, manifest, state.skills[name]), stateFile],
          () => {
            state.skills[name] = adapters[manifest.cli].add(scope, manifest, state.skills[name]);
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

export async function adopt(cwd, inventory) {
  const scope = { root: real(os.homedir()), global: true };
  const requested = desired(scope);
  const { canonical, selectedAgents, snapshot, targets } = await import("./adapters/vercel.mjs");
  const approved = readJSON(inventory).skills;
  const stateFile = path.join(stateRoot(), "scopes", `${hash(`true:${scope.root}`)}.json`);
  return locked(`${stateFile}.lock`, () => {
    const state = readJSON(stateFile, { schema: 1, ...scope, skills: {} });
    for (const [name, manifest] of requested) {
      if (state.skills[name] || !exists(canonical(scope, name))) continue;
      const entry = approved[name];
      if (!entry || entry.repository !== manifest.repository)
        throw new Error(`unapproved migration identity: ${name}`);
      const agents = entry.agents || selectedAgents(scope, manifest);
      const saved = {};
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
