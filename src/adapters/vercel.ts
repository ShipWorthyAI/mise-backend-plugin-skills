import type {
  Scope,
  AgentSelection,
  EffectSelection,
  TargetSnapshot,
  OwnedSkill,
  InstallManifest,
  SkillAdapter,
} from "../types.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exists, globalTool, run, readJSON, digestDirectory, within, isRecord } from "../shared.ts";

// The manager creates the links. These paths let us check ownership before it
// can replace anything. Universal agents share the canonical .agents directory.
const universal = new Set([
  "codex",
  "cursor",
  "opencode",
  "pi",
  "gemini-cli",
  "github-copilot",
  "amp",
  "cline",
  "kilo",
]);
const linked: Record<string, readonly [string, string?]> = {
  "claude-code": [".claude", "CLAUDE_CONFIG_DIR"],
  grok: [".grok", "GROK_HOME"],
  roo: [".roo"],
  windsurf: [".windsurf"],
  goose: [".goose"],
  openhands: [".openhands"],
};

// Read the user's policy independently of project-level Skills CLI overrides.
export function agentAllowlist(watches?: Set<string>): string[] | null {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const files = ["config.yaml", "config.yml"].map((name) => path.join(base, "skills", name));
  for (const file of files) watches?.add(`F\t${file}`);
  const file = files.find(exists);
  if (!file) return null;
  const config: unknown = Bun.YAML.parse(fs.readFileSync(file, "utf8"));
  if (!isRecord(config) || config.agents === undefined) return null;
  const agents = config.agents;
  if (!isRecord(agents)) throw new Error(`invalid agent allowlist in ${file}`);
  if (agents.include === undefined) return null;
  const { include, exclude = [] } = agents;
  if (!Array.isArray(include) || !Array.isArray(exclude))
    throw new Error(`invalid agent allowlist in ${file}`);
  const allowed = [...new Set(include.filter((id) => !exclude.includes(id)))];
  if (
    !allowed.length ||
    !allowed.every(
      (id) => typeof id === "string" && (universal.has(id) || Object.hasOwn(linked, id)),
    )
  )
    throw new Error(`invalid or empty agent allowlist in ${file}`);
  return allowed;
}

export function canonical(scope: Scope, name: string): string {
  return path.join(scope.root, ".agents/skills", name);
}
export function agentRoot(scope: Scope, agent: string): string {
  if (universal.has(agent)) return path.join(scope.root, ".agents/skills");
  const entry = linked[agent];
  if (!entry)
    throw new Error(
      `unsupported Vercel agent target: ${agent}; its destination must be registered for ownership checks`,
    );
  if (scope.global && agent === "goose")
    return path.join(
      process.env.XDG_CONFIG_HOME || path.join(scope.root, ".config"),
      "goose/skills",
    );
  if (scope.global && agent === "windsurf")
    return path.join(scope.root, ".codeium/windsurf/skills");
  return path.join(
    (scope.global && entry[1] && process.env[entry[1]]) || path.join(scope.root, entry[0]),
    "skills",
  );
}
export function selectedAgents(
  scope: Scope,
  manifest: AgentSelection,
  previous?: OwnedSkill,
): string[] {
  if (manifest.agents) {
    if (!manifest.agents.length)
      throw new Error("explicit agents must contain at least one registered agent");
    for (const agent of manifest.agents) agentRoot(scope, agent);
    return manifest.agents;
  }
  if (previous?.agents?.length) return previous.agents;
  const agents = ["codex"];
  for (const agent of Object.keys(linked))
    if (exists(path.dirname(agentRoot(scope, agent)))) agents.push(agent);
  return agents;
}
function parentSafety(scope: Scope, target: string): void {
  if (!within(scope.root, target))
    throw new Error(`agent destination is outside the scope: ${target}`);
  for (
    let current = path.dirname(target);
    current !== scope.root;
    current = path.dirname(current)
  ) {
    if (exists(current) && fs.lstatSync(current).isSymbolicLink())
      throw new Error(`refusing symlinked skill parent: ${current}`);
  }
}
export function snapshot(target: string): TargetSnapshot {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return { kind: "link", link: fs.readlinkSync(target) };
  if (stat.isDirectory()) return { kind: "directory", digest: digestDirectory(target) };
  throw new Error(`skill destination is not a directory: ${target}`);
}
function checkSnapshot(target: string, expected: TargetSnapshot): void {
  if (!exists(target)) return;
  if (JSON.stringify(snapshot(target)) !== JSON.stringify(expected))
    throw new Error(`refusing modified or foreign skill destination: ${target}`);
}
export function targets(scope: Scope, name: string, agents: readonly string[]): string[] {
  return [
    ...new Set([
      canonical(scope, name),
      ...agents.map((agent) => path.join(agentRoot(scope, agent), name)),
    ]),
  ];
}
export function lockPath(scope: Scope): string {
  return scope.global
    ? path.join(
        process.env.XDG_STATE_HOME || path.join(os.homedir(), ".agents"),
        process.env.XDG_STATE_HOME ? "skills/.skill-lock.json" : ".skill-lock.json",
      )
    : path.join(scope.root, "skills-lock.json");
}
export function preflight(
  scope: Scope,
  name: string,
  agents: readonly string[],
  previous?: OwnedSkill,
): void {
  const lock = lockPath(scope);
  if (exists(lock) && fs.lstatSync(lock).isSymbolicLink())
    throw new Error(`preserve the Skills lock as a regular file before migration: ${lock}`);
  const candidates = new Set([
    ...targets(scope, name, agents),
    ...Object.keys(previous?.targets || {}),
  ]);
  for (const target of candidates) {
    parentSafety(scope, target);
    if (!exists(target)) continue;
    const expected = previous?.targets?.[target];
    if (!expected) throw new Error(`refusing unmanaged skill destination: ${target}`);
    checkSnapshot(target, expected);
  }
}
export function cli(scope: Scope, args: readonly string[]): string {
  const record = globalTool("npm:skills");
  const packageFile = path.join(record.install_path, "node_modules/skills/package.json");
  const metadata = readJSON<{ bin?: string | Record<string, string> }>(packageFile);
  const entrypoint = typeof metadata.bin === "string" ? metadata.bin : metadata.bin?.skills;
  if (!entrypoint)
    throw new Error("the configured npm:skills installation has no Skills executable");
  const executable = fs.realpathSync(path.resolve(path.dirname(packageFile), entrypoint));
  return run(
    process.execPath,
    [...process.execArgv, executable, ...args, ...(scope.global ? ["--global"] : [])],
    {
      cwd: scope.root,
      env: {
        DISABLE_TELEMETRY: "1",
        DO_NOT_TRACK: "1",
        CI: "1",
        // Uninstall uses the preflighted ownership snapshot, even after policy changes.
        ...(args[0] === "remove" && { SKILLS_NO_CONFIG: "1" }),
      },
    },
  );
}
export function capture(scope: Scope, manifest: InstallManifest, agents: string[]): OwnedSkill {
  const destination = canonical(scope, manifest.skill);
  if (!fs.existsSync(path.join(destination, "SKILL.md")))
    throw new Error(`Skills did not install ${manifest.skill}`);
  if (digestDirectory(destination) !== manifest.digest)
    throw new Error(`Skills installed unexpected content for ${manifest.skill}`);
  const recorded: Record<string, TargetSnapshot> = {};
  for (const target of targets(scope, manifest.skill, agents)) {
    if (!exists(target)) throw new Error(`Skills did not create agent destination: ${target}`);
    const value = snapshot(target);
    recorded[target] = value;
    if (value.kind === "link" && fs.realpathSync(target) !== fs.realpathSync(destination))
      throw new Error(`unexpected agent link: ${target}`);
  }
  return {
    tool: manifest.tool,
    skill: manifest.skill,
    commit: manifest.commit,
    payload_digest: manifest.digest,
    cli: manifest.cli,
    agents,
    targets: recorded,
  };
}
export function add(scope: Scope, manifest: InstallManifest, previous?: OwnedSkill): OwnedSkill {
  const agents = selectedAgents(scope, manifest, previous);
  preflight(scope, manifest.skill, agents, previous);
  if (previous) {
    // Retire only verified paths. Agent IDs can share the same canonical directory.
    const keep = new Set(targets(scope, manifest.skill, agents));
    for (const target of Object.keys(previous.targets))
      if (!keep.has(target)) fs.rmSync(target, { recursive: true, force: true });
  }
  const response = JSON.parse(
    cli(scope, [
      "add",
      manifest.source,
      ...(!scope.global ? ["--project"] : []),
      "--symlink",
      "--skill",
      manifest.skill,
      "--agent",
      ...agents,
      "--full-depth",
      "--yes",
      "--json",
    ]),
  ) as Array<{ name?: string; status: string }>;
  if (!response.some((entry) => entry.name === manifest.skill && entry.status === "installed"))
    throw new Error(`Skills did not report successful installation of ${manifest.skill}`);
  return capture(scope, manifest, agents);
}
export function remove(scope: Scope, previous: OwnedSkill): void {
  preflight(scope, previous.skill, previous.agents, previous);
  // The CLI also removes native directories for universal agents. Only the
  // shared directory is owned here, and Codex addresses that directory alone.
  const agents = new Set(previous.agents.map((agent) => (universal.has(agent) ? "codex" : agent)));
  const args = ["remove", previous.skill, "--agent", ...agents, "--yes"];
  cli(scope, args);
  const destination = canonical(scope, previous.skill);
  for (const target of Object.keys(previous.targets))
    if (target !== destination && exists(target))
      throw new Error(`Skills did not remove ${target}`);
  if (exists(destination)) {
    const expected = previous.targets[destination];
    if (!expected) throw new Error(`refusing unmanaged skill destination: ${destination}`);
    checkSnapshot(destination, expected);
    // Agent-filtered removal retains the shared payload when another detected
    // universal agent exists, even without its own installation. Finish only
    // our verified payload; widening --agent would delete foreign agent files.
    fs.rmSync(destination, { recursive: true });
    // Let Skills remove its lock-only entry after the shared payload is gone.
    cli(scope, args);
  }
  for (const target of Object.keys(previous.targets))
    if (exists(target)) throw new Error(`Skills did not remove ${target}`);
}
export function unchanged(scope: Scope, manifest: InstallManifest, previous?: OwnedSkill): boolean {
  if (
    !previous ||
    previous.tool !== manifest.tool ||
    previous.commit !== manifest.commit ||
    previous.cli !== manifest.cli ||
    previous.payload_digest !== manifest.digest
  )
    return false;
  const agents = selectedAgents(scope, manifest, previous);
  if (JSON.stringify(agents) !== JSON.stringify(previous.agents)) return false;
  preflight(scope, manifest.skill, agents, previous);
  return Object.keys(previous.targets).every(exists);
}

export function validate(scope: Scope, manifest: EffectSelection, previous?: OwnedSkill): void {
  preflight(scope, manifest.skill, selectedAgents(scope, manifest, previous), previous);
}

export function effects(scope: Scope, manifest: EffectSelection, previous?: OwnedSkill): string[] {
  return [
    ...targets(scope, manifest.skill, selectedAgents(scope, manifest, previous)),
    ...Object.keys(previous?.targets || {}),
    lockPath(scope),
  ];
}

export default { add, remove, unchanged, validate, effects } satisfies SkillAdapter;
