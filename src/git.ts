import fs from "node:fs";
import path from "node:path";
import type {
  BackendRequest,
  InstallRequest,
  Repository,
  SkillDefinition,
  ResolvedSkill,
  AvailableVersion,
  InstallManifest,
  BundleManifest,
} from "./types.ts";
import { getAdapter } from "./adapters/index.ts";
import { hash, run, writeJSON, digestDirectory, isRecord } from "./shared.ts";

import { git, offline, readCache, withMirror } from "./mirror.ts";

export function parseAgents(value?: string | string[]): string[] | null {
  if (value === undefined) return null;
  const entries = Array.isArray(value) ? value : String(value).split(",");
  return entries.map((agent) => agent.trim()).filter(Boolean);
}
function identifier(tool: string): { repository: string; selector: string } {
  const match = /^([\w.-]+)\/([\w.-]+)\/(.+)$/.exec(tool || "");
  const owner = match?.[1],
    name = match?.[2],
    selector = match?.[3];
  if (
    !owner ||
    !name ||
    !selector ||
    selector.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("expected skills:owner/repo/skill");
  return { repository: `${owner}/${name}`, selector };
}
export async function repositoryFor<T>(
  ctx: BackendRequest,
  action: (repository: Repository) => T | Promise<T>,
): Promise<T> {
  const id = identifier(ctx.tool);
  const options = ctx.options || {};
  getAdapter(options.cli || "vercel-labs/skills");
  const url = options.repository_url || `https://github.com/${id.repository}.git`;
  if (
    !(
      url.startsWith("https://") ||
      url.startsWith("ssh://") ||
      url.startsWith("git@") ||
      path.isAbsolute(url)
    )
  )
    throw new Error("unsupported repository URL");
  return withMirror(url, (mirror) => action({ ...mirror, ...id, options, url }));
}
function skillName(repository: Repository, commit: string, file: string): string | undefined {
  const text = git(repository.root, ["show", `${commit}:${file}`]);
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!frontmatter) return;
  try {
    const data: unknown = Bun.YAML.parse(frontmatter[1] ?? "");
    if (isRecord(data) && typeof data.name === "string") return data.name;
  } catch {
    return;
  }
}
function bundleDirectory(repository: Repository): string | undefined {
  const option = repository.options.bundle;
  if (option === undefined || option === false || option === "false") return;
  if (option !== true && option !== "true") throw new Error("bundle must be a boolean");
  if (!/^[\w./-]+$/.test(repository.selector)) throw new Error("unsafe bundle path");
  return repository.selector + "/skills";
}
function resolveSource(repository: Repository, revision: string) {
  const directory = bundleDirectory(repository);
  if (!directory) {
    const skill = discover(repository, revision);
    return { directory: skill.directory, commit: skill.commit, file: skill.file, members: [skill] };
  }
  const commit = git(repository.root, ["rev-parse", "--verify", `${revision}^{commit}`]);
  const names = new Set<string>();
  const members: SkillDefinition[] = [];
  const files = git(repository.root, ["ls-tree", "-r", "--name-only", commit, "--", directory]);
  for (const file of files.split("\n")) {
    const parts = file.slice(directory.length + 1).split("/");
    if (parts.length !== 2 || parts[1] !== "SKILL.md") continue;
    const name = skillName(repository, commit, file);
    if (!name || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) || name !== parts[0])
      throw new Error(`bundle member must have a safe name matching its folder: ${file}`);
    if (names.has(name)) throw new Error(`duplicate bundle member: ${name}`);
    names.add(name);
    members.push({ name, file, directory: path.posix.dirname(file) });
  }
  if (!members.length) throw new Error(`no bundle skills in ${directory} at ${commit}`);
  return { directory, commit, file: directory, members };
}
export function discover(repository: Repository, revision: string): ResolvedSkill {
  const commit = git(repository.root, ["rev-parse", "--verify", `${revision}^{commit}`]);
  const indexFile = path.join(repository.cache, "skills-index", `${commit}.json`);
  let candidates = readCache<SkillDefinition[] | null>(indexFile, null);
  if (!Array.isArray(candidates)) {
    const files = git(repository.root, ["ls-tree", "-r", "--name-only", commit])
      .split("\n")
      .filter((file) => /(^|\/)SKILL\.md$/.test(file));
    candidates = [];
    for (const file of files) {
      const name = skillName(repository, commit, file);
      if (name) candidates.push({ name, file, directory: path.posix.dirname(file) });
    }
    writeJSON(indexFile, candidates);
  }
  const matches = candidates.filter(
    (candidate) =>
      candidate.name === repository.selector || candidate.directory === repository.selector,
  );
  const selected = matches[0];
  if (matches.length !== 1 || !selected)
    throw new Error(
      `${repository.repository}/${repository.selector}: ${matches.length ? "ambiguous skill name" : "skill not found"} at ${commit}`,
    );
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(selected.name))
    throw new Error(`unsafe skill name: ${selected.name}`);
  return { ...selected, commit };
}
export function commitVersion(
  repository: Pick<Repository, "root">,
  commit: string,
): AvailableVersion {
  const timestamp = git(repository.root, ["show", "-s", "--format=%ct", commit]);
  const createdAt = new Date(Number(timestamp) * 1000).toISOString();
  return {
    version: `${createdAt.slice(0, 19).replace(/[T:]/g, "-")}.g${commit.slice(0, 6)}`,
    created_at: createdAt,
  };
}
export async function listVersions(ctx: BackendRequest): Promise<{ versions: AvailableVersion[] }> {
  return repositoryFor(ctx, (repository) => {
    const skill = resolveSource(repository, repository.branch);
    const indexFile = path.join(
      repository.cache,
      "skills-versions-datetime",
      `${hash(skill.directory)}.json`,
    );
    const cached = readCache<Record<string, AvailableVersion> | null>(indexFile, null) ?? {};
    const commits = git(repository.root, [
      "log",
      "--first-parent",
      "--format=%H",
      repository.branch,
      "--",
      skill.directory,
    ])
      .split("\n")
      .filter(Boolean)
      .reverse();
    const versions: AvailableVersion[] = [];
    for (const commit of commits) {
      try {
        git(repository.root, ["rev-parse", "--verify", `${commit}:${skill.file}`]);
      } catch {
        continue;
      }
      const version = (cached[commit] ??= commitVersion(repository, commit));
      versions.push(version);
    }
    writeJSON(indexFile, cached);
    if (!versions.length) throw new Error(`no revisions for ${ctx.tool}`);
    return { versions };
  });
}
export async function install(ctx: InstallRequest): Promise<Record<string, never>> {
  return repositoryFor(ctx, (repository) => {
    const canonical = /^\d{4}(?:-\d{2}){5}\.g([0-9a-f]{6})$/.exec(ctx.version);
    // Previously written lockfiles and explicit pins remain installable.
    const legacy = /^(\d+)\.(\d+)\.0\+g([0-9a-f]{40})$/.exec(ctx.version);
    const requested = canonical?.[1] || legacy?.[3] || ctx.version;
    if (!/^[0-9a-f]{6,40}$/.test(requested))
      throw new Error(`expected a commit or resolved skills version, got ${ctx.version}`);
    let skill: ReturnType<typeof resolveSource>;
    try {
      skill = resolveSource(repository, requested);
    } catch (error) {
      if (offline() || !/^[0-9a-f]{40}$/.test(requested)) throw error;
      git(repository.root, ["fetch", "origin", requested]);
      skill = resolveSource(repository, requested);
    }
    const version = commitVersion(repository, skill.commit).version;
    if (canonical && version !== ctx.version)
      throw new Error("revision does not match its canonical version");
    if (
      legacy &&
      (legacy[1] !== git(repository.root, ["rev-list", "--count", skill.commit]) ||
        legacy[2] !== git(repository.root, ["show", "-s", "--format=%ct", skill.commit]))
    )
      throw new Error("revision does not match its legacy version");
    fs.mkdirSync(ctx.install_path, { recursive: true });
    const source = path.join(ctx.install_path, "source");
    fs.mkdirSync(source, { recursive: true });
    const archive = path.join(ctx.install_path, "source.tar");
    git(repository.root, [
      "archive",
      "--format=tar",
      `--output=${archive}`,
      skill.commit,
      "--",
      skill.directory,
    ]);
    run("tar", ["-xf", archive, "-C", source]);
    fs.unlinkSync(archive);
    const members = skill.members.map((member): InstallManifest => {
      const directory = path.join(source, member.directory);
      const tree = git(repository.root, [
        "rev-parse",
        `${skill.commit}:${member.directory === "." ? "" : member.directory}`,
      ]);
      return {
        schema: 1,
        tool: ctx.tool,
        version: ctx.version,
        canonical_version: version,
        commit: skill.commit,
        repository: repository.repository,
        repository_url: repository.url,
        skill: member.name,
        skill_path: member.file,
        tree,
        cli: repository.options.cli || "vercel-labs/skills",
        agents: parseAgents(repository.options.agents),
        source: directory,
        digest: digestDirectory(directory),
      };
    });
    const manifest: BundleManifest | InstallManifest | undefined = bundleDirectory(repository)
      ? { schema: 2, tool: ctx.tool, version: ctx.version, members }
      : members[0];
    if (!manifest) throw new Error("empty skill installation");
    writeJSON(path.join(ctx.install_path, ".skills-install.json"), manifest);
    return {};
  });
}
