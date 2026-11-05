import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exists, globalTool, run, digestDirectory, within } from "../shared.mjs";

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
const linked = {
  "claude-code": [".claude", "CLAUDE_CONFIG_DIR"],
  grok: [".grok", "GROK_HOME"],
  roo: [".roo"],
  windsurf: [".windsurf"],
  goose: [".goose"],
  openhands: [".openhands"],
};
export function canonical(scope, name) {
  return path.join(scope.root, ".agents/skills", name);
}
export function agentRoot(scope, agent) {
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
export function selectedAgents(scope, manifest, previous) {
  if (manifest.agents) {
    if (!manifest.agents.length)
      throw new Error("explicit agents must contain at least one registered agent");
    for (const agent of manifest.agents) agentRoot(scope, agent);
    return manifest.agents;
  }
  if (previous?.agents?.length) return previous.agents;
  const agents = ["codex"];
  for (const agent of ["claude-code", "grok"])
    if (exists(path.dirname(agentRoot(scope, agent)))) agents.push(agent);
  return agents;
}
function parentSafety(scope, target) {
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
export function snapshot(target) {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return { kind: "link", link: fs.readlinkSync(target) };
  if (stat.isDirectory()) return { kind: "directory", digest: digestDirectory(target) };
  throw new Error(`skill destination is not a directory: ${target}`);
}
function checkSnapshot(target, expected) {
  if (!exists(target)) return;
  if (JSON.stringify(snapshot(target)) !== JSON.stringify(expected))
    throw new Error(`refusing modified or foreign skill destination: ${target}`);
}
export function targets(scope, name, agents) {
  return [
    ...new Set([
      canonical(scope, name),
      ...agents.map((agent) => path.join(agentRoot(scope, agent), name)),
    ]),
  ];
}
export function lockPath(scope) {
  return scope.global
    ? path.join(
        process.env.XDG_STATE_HOME || path.join(os.homedir(), ".agents"),
        process.env.XDG_STATE_HOME ? "skills/.skill-lock.json" : ".skill-lock.json",
      )
    : path.join(scope.root, "skills-lock.json");
}
export function preflight(scope, name, agents, previous) {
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
export function cli(scope, args) {
  const record = globalTool("npm:skills");
  const entrypoint = ["node_modules/skills/bin/cli.mjs", "bin/skills", "node_modules/.bin/skills"]
    .map((relative) => path.join(record.install_path, relative))
    .find(exists);
  if (!entrypoint)
    throw new Error("the configured npm:skills installation has no Skills executable");
  const executable = fs.realpathSync(entrypoint);
  return run(process.execPath, [executable, ...args, ...(scope.global ? ["--global"] : [])], {
    cwd: scope.root,
    env: { DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", CI: "1" },
  });
}
export function capture(scope, manifest, agents) {
  const destination = canonical(scope, manifest.skill);
  if (!fs.existsSync(path.join(destination, "SKILL.md")))
    throw new Error(`Skills did not install ${manifest.skill}`);
  if (digestDirectory(destination) !== manifest.digest)
    throw new Error(`Skills installed unexpected content for ${manifest.skill}`);
  const recorded = {};
  for (const target of targets(scope, manifest.skill, agents)) {
    if (!exists(target)) throw new Error(`Skills did not create agent destination: ${target}`);
    recorded[target] = snapshot(target);
    if (
      recorded[target].kind === "link" &&
      fs.realpathSync(target) !== fs.realpathSync(destination)
    )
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
export function add(scope, manifest, previous) {
  const agents = selectedAgents(scope, manifest, previous);
  preflight(scope, manifest.skill, agents, previous);
  if (previous && JSON.stringify(agents) !== JSON.stringify(previous.agents))
    remove(scope, previous);
  const response = JSON.parse(
    cli(scope, [
      "add",
      manifest.source,
      "--skill",
      manifest.skill,
      "--agent",
      ...agents,
      "--full-depth",
      "--yes",
      "--json",
    ]),
  );
  if (!response.some((entry) => entry.name === manifest.skill && entry.status === "installed"))
    throw new Error(`Skills did not report successful installation of ${manifest.skill}`);
  return capture(scope, manifest, agents);
}
export function remove(scope, previous) {
  preflight(scope, previous.skill, previous.agents, previous);
  cli(scope, ["remove", previous.skill, "--agent", ...previous.agents, "--yes"]);
  for (const target of Object.keys(previous.targets))
    if (exists(target)) throw new Error(`Skills did not remove ${target}`);
}
export function unchanged(scope, manifest, previous) {
  if (
    !previous ||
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

export function validate(scope, manifest, previous) {
  preflight(scope, manifest.skill, selectedAgents(scope, manifest, previous), previous);
}

export function effects(scope, manifest, previous) {
  return [
    ...targets(scope, manifest.skill, selectedAgents(scope, manifest, previous)),
    ...Object.keys(previous?.targets || {}),
    lockPath(scope),
  ];
}

export default { add, remove, unchanged, validate, effects };
