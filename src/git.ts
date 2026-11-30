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
} from "./types.ts";
import { getAdapter } from "./adapters/index.ts";
import {
  hash,
  cacheRoot,
  run,
  locked,
  readJSON,
  writeJSON,
  digestDirectory,
  isRecord,
} from "./shared.ts";

const git = (repository: string, args: readonly string[]): string =>
  run("git", ["-C", repository, ...args]);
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
  const root = path.join(cacheRoot(), "repositories", hash(url));
  return locked(`${root}.lock`, async () => {
    fs.mkdirSync(path.dirname(root), { recursive: true });
    if (!fs.existsSync(path.join(root, "HEAD")))
      run("git", ["clone", "--mirror", "--filter=blob:none", "--", url, root]);
    // Share a refresh across Lua invocations belonging to the same mise process.
    const stamp = readJSON<{ parent?: number; branch?: string }>(
      path.join(root, "skills-fetch.json"),
      {},
    );
    if (path.isAbsolute(url) || stamp.parent !== process.ppid) {
      git(root, ["fetch", "--prune", "origin"]);
      const head = run("git", ["ls-remote", "--symref", "--", url, "HEAD"]);
      const branch = /^ref: (refs\/heads\/[^\t\n]+)\tHEAD$/m.exec(head)?.[1];
      if (!branch) throw new Error(`cannot discover default branch of ${id.repository}`);
      writeJSON(path.join(root, "skills-fetch.json"), { parent: process.ppid, branch });
    }
    const { branch } = readJSON<{ branch: string }>(path.join(root, "skills-fetch.json"));
    return action({ root, branch, ...id, options, url });
  });
}
export function discover(repository: Repository, revision: string): ResolvedSkill {
  const commit = git(repository.root, ["rev-parse", "--verify", `${revision}^{commit}`]);
  const indexFile = path.join(repository.root, "skills-index", `${commit}.json`);
  let candidates = readJSON<SkillDefinition[] | null>(indexFile, null);
  if (!candidates) {
    const files = git(repository.root, ["ls-tree", "-r", "--name-only", commit])
      .split("\n")
      .filter((file) => /(^|\/)SKILL\.md$/.test(file));
    candidates = [];
    for (const file of files) {
      const text = git(repository.root, ["show", `${commit}:${file}`]);
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      if (!frontmatter) continue;
      let data: unknown;
      try {
        data = Bun.YAML.parse(frontmatter[1] ?? "");
      } catch {
        continue;
      }
      if (isRecord(data) && typeof data.name === "string")
        candidates.push({ name: data.name, file, directory: path.posix.dirname(file) });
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
    const skill = discover(repository, repository.branch);
    const indexFile = path.join(
      repository.root,
      "skills-versions-datetime",
      `${hash(skill.directory)}.json`,
    );
    const cached = readJSON<Record<string, AvailableVersion>>(indexFile, {});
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
    let skill: ResolvedSkill;
    try {
      skill = discover(repository, requested);
    } catch (error) {
      if (!/^[0-9a-f]{40}$/.test(requested)) throw error;
      git(repository.root, ["fetch", "origin", requested]);
      skill = discover(repository, requested);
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
    const directory = path.join(source, skill.directory);
    const tree = git(repository.root, [
      "rev-parse",
      `${skill.commit}:${skill.directory === "." ? "" : skill.directory}`,
    ]);
    const manifest: InstallManifest = {
      schema: 1,
      tool: ctx.tool,
      version: ctx.version,
      canonical_version: version,
      commit: skill.commit,
      repository: repository.repository,
      repository_url: repository.url,
      skill: skill.name,
      skill_path: skill.file,
      tree,
      cli: repository.options.cli || "vercel-labs/skills",
      agents: parseAgents(repository.options.agents),
      source: directory,
      digest: digestDirectory(directory),
    };
    writeJSON(path.join(ctx.install_path, ".skills-install.json"), manifest);
    return {};
  });
}
