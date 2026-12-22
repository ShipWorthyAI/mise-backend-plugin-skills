import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import type { InstallManifest, MigrationInventory } from "../src/types.ts";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
import { withMirror } from "../src/mirror.ts";
import { listVersions, install, parseAgents } from "../src/git.ts";
import { run, digestDirectory, hash } from "../src/shared.ts";
import { transaction, recover } from "../src/transaction.ts";
import { verifiedTree, verifyInstalledSkill, prepareMigration } from "../src/migration.ts";
import { selectedAgents } from "../src/adapters/vercel.ts";

function setEnv(values: Record<string, string | undefined>): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanups.push(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function createSkillRepository(root: string): {
  repository: string;
  commit: (content: string, date: string, relativePath?: string) => string;
} {
  const repository = path.join(root, "repository");
  fs.mkdirSync(repository, { recursive: true });
  run("git", ["init", "-b", "main", repository]);
  const defaultFile = path.join(repository, "nested/different-folder/SKILL.md");
  fs.mkdirSync(path.dirname(defaultFile), { recursive: true });
  function commit(content: string, date: string, relativePath?: string): string {
    const target = relativePath ? path.join(repository, relativePath) : defaultFile;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      target === defaultFile
        ? `---\nname: demo-skill\ndescription: Fixture\n---\n${content}\n`
        : content,
    );
    run("git", ["add", "."], { cwd: repository });
    run(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-qm",
        content,
      ],
      {
        cwd: repository,
        env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      },
    );
    return run("git", ["rev-parse", "HEAD"], { cwd: repository });
  }
  return { repository, commit };
}

function mirrorFixture() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "skill-mirror-"));
  cleanups.push(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const state = path.join(fixture, "state");
  const cache = path.join(fixture, "cache");
  setEnv({ MISE_STATE_DIR: state, MISE_SKILLS_CACHE_DIR: cache, MISE_OFFLINE: undefined });
  const { repository, commit } = createSkillRepository(fixture);
  const first = commit("first", "2026-10-01T12:00:00Z");
  const id = hash(repository);
  return {
    first,
    commit,
    repository,
    ctx: { tool: "fixture/repository/demo-skill", options: { repository_url: repository } },
    mirror: path.join(state, "skills/repositories", id),
    legacy: path.join(cache, "repositories", id),
    destination: path.join(fixture, "install"),
    cache,
  };
}

test("an offline legacy mirror keeps the exact pin even after upstream rewrites history", async () => {
  const { repository, first, ctx, mirror, legacy, destination, cache, commit } = mirrorFixture();
  run("git", ["clone", "--mirror", repository, legacy]);
  run("git", ["-C", repository, "update-ref", "-d", "refs/heads/main"]);
  const next = commit("replacement history", "2026-10-03T12:00:00Z");
  fs.renameSync(repository, repository + ".offline");
  setEnv({ MISE_OFFLINE: "1" });
  const version = "2026-10-01-12-00-00.g" + first.slice(0, 6);
  await install({ ...ctx, version, install_path: destination });
  fs.rmSync(cache, { recursive: true });
  assert.equal(run("git", ["-C", mirror, "rev-parse", "HEAD"]), first);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(destination, ".skills-install.json"), "utf8"),
  );
  assert.equal(manifest.commit, first);
  assert.equal(manifest.digest, digestDirectory(manifest.source));
  assert.deepEqual(
    (await listVersions(ctx)).versions.map((item) => item.version),
    [version],
  );
  fs.renameSync(repository + ".offline", repository);
  setEnv({ MISE_OFFLINE: "0" });
  await install({ ...ctx, version, install_path: destination + "-after" });
  assert.equal(run("git", ["-C", mirror, "rev-parse", "HEAD"]), next);
  const pinned = JSON.parse(
    fs.readFileSync(path.join(destination + "-after", ".skills-install.json"), "utf8"),
  );
  assert.equal(pinned.commit, first);
  assert.equal(pinned.digest, manifest.digest);
});

test("a damaged mirror survives failed recovery and is repaired once for concurrent readers", async () => {
  const { repository, ctx, mirror, destination, first, commit } = mirrorFixture();
  const before = await listVersions(ctx);
  const version = before.versions[0]!.version;
  const config = path.join(mirror, "config");
  fs.unlinkSync(config);
  const head = fs.readFileSync(path.join(mirror, "HEAD"), "utf8");
  fs.renameSync(repository, repository + ".offline");
  await assert.rejects(listVersions(ctx), /clone/);
  assert.equal(fs.readFileSync(path.join(mirror, "HEAD"), "utf8"), head);
  assert.deepEqual(fs.readdirSync(path.dirname(mirror)), [path.basename(mirror)]);
  fs.renameSync(repository + ".offline", repository);
  commit("second", "2026-10-02T12:00:00Z");
  const [a, b] = await Promise.all([listVersions(ctx), listVersions(ctx)]);
  assert.deepEqual(a, b);
  assert.equal(a.versions.length, 2);
  assert.equal(run("git", ["-C", mirror, "config", "--local", "remote.origin.url"]), repository);
  await install({ ...ctx, version, install_path: destination });
  const manifest = JSON.parse(
    fs.readFileSync(path.join(destination, ".skills-install.json"), "utf8"),
  );
  assert.equal(manifest.commit, first);
  const inode = fs.statSync(mirror).ino;
  fs.renameSync(repository, repository + ".offline");
  await assert.rejects(listVersions(ctx), /fetch|Could not read|does not appear/);
  assert.equal(fs.statSync(mirror).ino, inode);
});

test("cache deletion cannot release the state lock or expose a half-published repair", async () => {
  const { ctx, repository, mirror, cache } = mirrorFixture();
  const expected = await listVersions(ctx);
  run("git", ["-C", mirror, "config", "--unset", "remote.origin.fetch"]);
  let released = false;
  let firstInode: number | undefined;
  const first = withMirror(repository, async ({ root }) => {
    firstInode = fs.statSync(root).ino;
    fs.rmSync(cache, { recursive: true });
    assert.ok(fs.existsSync(mirror + ".lock/owner.json"));
    await Bun.sleep(100);
    released = true;
  });
  const second = withMirror(repository, ({ root }) => {
    assert.equal(released, true);
    assert.equal(fs.statSync(root).ino, firstInode);
  });
  await Promise.all([first, second]);
  assert.equal(run("git", ["-C", mirror, "config", "remote.origin.fetch"]), "+refs/*:refs/*");
  fs.renameSync(mirror, mirror + ".previous");
  setEnv({ MISE_OFFLINE: "true" });
  assert.deepEqual(await listVersions(ctx), expected);
  assert.equal(fs.statSync(mirror).ino, firstInode);
  fs.unlinkSync(path.join(mirror, "config"));
  await assert.rejects(listVersions(ctx), /offline/);
  assert.equal(fs.statSync(mirror).ino, firstInode);
});

test("repairs incomplete packs and missing objects even when HEAD and origin remain", async () => {
  const { ctx, mirror, commit, first } = mirrorFixture();
  commit("second", "2026-10-02T12:00:00Z");
  const expected = await listVersions(ctx);
  const git = (...args: string[]) => run("git", ["-C", mirror, ...args]);
  const tree = git("rev-parse", first + "^{tree}");
  fs.unlinkSync(path.join(mirror, "objects", tree.slice(0, 2), tree.slice(2)));
  assert.deepEqual(await listVersions(ctx), expected);
  git("fsck", "--connectivity-only");
  for (const suffix of [".idx", ".pack"]) {
    git("repack", "-ad");
    const dir = path.join(mirror, "objects/pack");
    const file = fs.readdirSync(dir).find((name) => name.endsWith(suffix));
    assert.ok(file);
    fs.unlinkSync(path.join(dir, file));
    assert.deepEqual(await listVersions(ctx), expected);
    git("fsck", "--connectivity-only");
  }
});

test("Git versions use UTC dates and short hashes while retaining mainline list order", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "skills-git-test-"));
  cleanups.push(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const repository = path.join(fixture, "repository");
  fs.mkdirSync(repository);
  run("git", ["init", "-b", "main", repository]);
  setEnv({
    MISE_STATE_DIR: path.join(fixture, "state"),
    MISE_SKILLS_CACHE_DIR: path.join(fixture, "cache"),
  });
  const file = path.join(repository, "nested/different-folder/SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  function commit(content: string, date: string, target = file): string {
    fs.writeFileSync(
      target,
      target === file ? `---\nname: demo-skill\ndescription: Fixture\n---\n${content}\n` : content,
    );
    run("git", ["add", "."], { cwd: repository });
    run(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-qm",
        content,
      ],
      {
        cwd: repository,
        env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      },
    );
    return run("git", ["rev-parse", "HEAD"], { cwd: repository });
  }
  const first = commit("revision one", "2026-11-06T07:50:32-06:00");
  const ctx = { tool: "fixture/repository/demo-skill", options: { repository_url: repository } };
  const initial = await listVersions(ctx);
  assert.equal(initial.versions.length, 1);
  const firstVersion = initial.versions[0];
  assert.ok(firstVersion);
  assert.deepEqual(initial.versions[0], {
    version: `2026-11-06-13-50-32.g${first.slice(0, 6)}`,
    created_at: "2026-11-06T13:50:32.000Z",
  });
  const repositoryCache = path.join(fixture, "cache/indexes");
  const cachedRepository = path.join(repositoryCache, hash(repository));
  const legacyCache = path.join(cachedRepository, "skills-versions");
  fs.mkdirSync(legacyCache);
  fs.writeFileSync(
    path.join(legacyCache, `${hash("nested/different-folder")}.json`),
    JSON.stringify({ [first]: { version: `1.1793973032.0+g${first}` } }),
  );
  commit("unrelated", "2026-10-02T12:00:00Z", path.join(repository, "README.md"));
  assert.deepEqual(await listVersions(ctx), initial);
  commit("revision two", "2026-10-03T12:00:00Z");
  const equalDate = commit("revision three", "2026-10-03T12:00:00Z");
  const backward = commit("revision four", "2026-10-02T13:00:00Z");
  const versions = (await listVersions(ctx)).versions;
  assert.equal(versions.length, 4);
  assert.ok(versions[2]);
  assert.ok(versions[3]);
  assert.equal(versions[2].version, `2026-10-03-12-00-00.g${equalDate.slice(0, 6)}`);
  assert.equal(versions[3].version, `2026-10-02-13-00-00.g${backward.slice(0, 6)}`);
  assert.equal(versions[3].created_at, "2026-10-02T13:00:00.000Z");
  const destination = path.join(fixture, "install");
  await install({ ...ctx, version: first, install_path: destination });
  const metadata = JSON.parse(
    fs.readFileSync(path.join(destination, ".skills-install.json"), "utf8"),
  ) as InstallManifest;
  assert.equal(metadata.commit, first);
  assert.equal(metadata.skill_path, "nested/different-folder/SKILL.md");
  assert.match(fs.readFileSync(path.join(metadata.source, "SKILL.md"), "utf8"), /revision one/);
  assert.equal(metadata.digest, digestDirectory(metadata.source));
  assert.equal(metadata.canonical_version, firstVersion.version);
  await install({ ...ctx, version: firstVersion.version, install_path: destination });
  const timestamp = run("git", ["show", "-s", "--format=%ct", first], { cwd: repository });
  await install({ ...ctx, version: `1.${timestamp}.0+g${first}`, install_path: destination });
  await assert.rejects(
    install({
      ...ctx,
      version: `2026-11-06-13-50-31.g${first.slice(0, 6)}`,
      install_path: destination,
    }),
    /revision does not match its canonical version/,
  );
  const verify = path.join(fixture, "verify");
  fs.mkdirSync(verify);
  const latestTree = run("git", ["rev-parse", `${backward}:nested/different-folder`], {
    cwd: repository,
  });
  assert.equal(
    verifiedTree(
      { root: repository },
      { skillPath: metadata.skill_path, skillFolderHash: latestTree },
      metadata.source,
      verify,
    ),
    metadata.tree,
  );
  await assert.rejects(
    listVersions({ ...ctx, options: { ...ctx.options, cli: "unsupported/manager" } }),
    /unsupported skills CLI/,
  );
  await assert.rejects(
    listVersions({ ...ctx, tool: "fixture/repository/../escape" }),
    /expected skills/,
  );
  fs.symlinkSync(path.join(fixture, "repository/README.md"), path.join(metadata.source, "outside"));
  assert.throws(() => digestDirectory(metadata.source), /leaves its directory/);
});

test("a failed manager operation restores existing files and discards partial new files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-transaction-test-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = path.join(root, "owned/SKILL.md");
  const created = path.join(root, "new-skill");
  fs.mkdirSync(path.dirname(original));
  fs.writeFileSync(original, "original");
  const link = path.join(root, "agent-link");
  fs.symlinkSync("owned", link);
  const directory = path.join(root, "transaction");
  assert.throws(
    () =>
      transaction(directory, [path.dirname(original), link, created], () => {
        fs.writeFileSync(original, "partial overwrite");
        fs.mkdirSync(created);
        throw new Error("manager failed");
      }),
    /manager failed/,
  );
  assert.equal(fs.readFileSync(original, "utf8"), "original");
  assert.equal(fs.existsSync(created), false);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.readlinkSync(link), "owned");

  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "saved"), "original");
  fs.writeFileSync(
    path.join(directory, "journal.json"),
    JSON.stringify([{ target: original, backup: "saved" }]),
  );
  fs.writeFileSync(original, "interrupted overwrite");
  recover(directory);
  assert.equal(fs.readFileSync(original, "utf8"), "original");
});

test("empty explicit agent selection cannot fall back to unchecked manager autodetection", () => {
  assert.throws(
    () => selectedAgents({ global: false, root: "/unused" }, { agents: [] }),
    /at least one registered agent/,
  );
});

test("selectedAgents auto-detects all registered linked agents in project and global scopes", () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "skills-agents-test-"));
  cleanups.push(() => fs.rmSync(fixture, { recursive: true, force: true }));

  const project = path.join(fixture, "project");
  fs.mkdirSync(project);
  assert.deepEqual(selectedAgents({ global: false, root: project }, { agents: null }), ["codex"]);
  for (const dir of [".claude", ".grok", ".roo", ".windsurf", ".goose", ".openhands"])
    fs.mkdirSync(path.join(project, dir));
  assert.deepEqual(selectedAgents({ global: false, root: project }, { agents: null }), [
    "codex",
    "claude-code",
    "grok",
    "roo",
    "windsurf",
    "goose",
    "openhands",
  ]);
  assert.deepEqual(
    selectedAgents(
      { global: false, root: project },
      { agents: null },
      {
        tool: "fixture/repository/demo-skill",
        skill: "demo-skill",
        commit: "0".repeat(40),
        cli: "vercel-labs/skills",
        agents: ["codex", "roo"],
        targets: {},
      },
    ),
    ["codex", "roo"],
  );

  const home = path.join(fixture, "home");
  fs.mkdirSync(home);
  setEnv({
    XDG_CONFIG_HOME: undefined,
    CLAUDE_CONFIG_DIR: undefined,
    GROK_HOME: undefined,
  });
  assert.deepEqual(selectedAgents({ global: true, root: home }, { agents: null }), ["codex"]);
  // Global windsurf uses ~/.codeium/windsurf, not ~/.windsurf.
  fs.mkdirSync(path.join(home, ".windsurf"));
  assert.deepEqual(selectedAgents({ global: true, root: home }, { agents: null }), ["codex"]);
  for (const dir of [
    ".claude",
    ".grok",
    ".roo",
    ".codeium/windsurf",
    ".config/goose",
    ".openhands",
  ])
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  assert.deepEqual(selectedAgents({ global: true, root: home }, { agents: null }), [
    "codex",
    "claude-code",
    "grok",
    "roo",
    "windsurf",
    "goose",
    "openhands",
  ]);

  const xdgHome = path.join(fixture, "home-xdg");
  const xdgConfig = path.join(fixture, "xdg-config");
  fs.mkdirSync(xdgHome);
  fs.mkdirSync(path.join(xdgConfig, "goose"), { recursive: true });
  fs.mkdirSync(path.join(xdgHome, ".codeium/windsurf"), { recursive: true });
  setEnv({ XDG_CONFIG_HOME: xdgConfig });
  assert.deepEqual(selectedAgents({ global: true, root: xdgHome }, { agents: null }), [
    "codex",
    "windsurf",
    "goose",
  ]);
});

test("agents option parsing trims whitespace and rejects explicit empty strings", async () => {
  assert.equal(parseAgents(undefined), null);
  assert.deepEqual(parseAgents("codex, claude-code"), ["codex", "claude-code"]);
  assert.deepEqual(parseAgents("  codex , windsurf , "), ["codex", "windsurf"]);
  assert.deepEqual(parseAgents([" codex ", " roo "]), ["codex", "roo"]);
  assert.deepEqual(parseAgents(""), []);
  assert.deepEqual(parseAgents("  ,  "), []);
  assert.deepEqual(parseAgents([]), []);
  assert.deepEqual(parseAgents(["  "]), []);

  const scope = { global: false, root: "/unused" };
  assert.deepEqual(selectedAgents(scope, { agents: parseAgents("codex, claude-code") }), [
    "codex",
    "claude-code",
  ]);
  assert.throws(
    () => selectedAgents(scope, { agents: parseAgents("") }),
    /explicit agents must contain at least one registered agent/,
  );
  assert.throws(
    () => selectedAgents(scope, { agents: parseAgents("  ,  ") }),
    /explicit agents must contain at least one registered agent/,
  );

  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "skills-agents-install-test-"));
  cleanups.push(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const { repository, commit } = createSkillRepository(fixture);
  setEnv({
    MISE_STATE_DIR: path.join(fixture, "state"),
    MISE_SKILLS_CACHE_DIR: path.join(fixture, "cache"),
  });
  const rev = commit("revision one", "2026-11-06T12:00:00Z");

  const trimmedDest = path.join(fixture, "install-trimmed");
  await install({
    tool: "fixture/repository/demo-skill",
    version: rev,
    install_path: trimmedDest,
    options: { repository_url: repository, agents: "codex, claude-code" },
  });
  const trimmedManifest = JSON.parse(
    fs.readFileSync(path.join(trimmedDest, ".skills-install.json"), "utf8"),
  ) as InstallManifest;
  assert.deepEqual(trimmedManifest.agents, ["codex", "claude-code"]);

  const emptyDest = path.join(fixture, "install-empty");
  await install({
    tool: "fixture/repository/demo-skill",
    version: rev,
    install_path: emptyDest,
    options: { repository_url: repository, agents: "" },
  });
  const emptyManifest = JSON.parse(
    fs.readFileSync(path.join(emptyDest, ".skills-install.json"), "utf8"),
  ) as InstallManifest;
  assert.deepEqual(emptyManifest.agents, []);
  assert.throws(
    () => selectedAgents(scope, emptyManifest),
    /explicit agents must contain at least one registered agent/,
  );
});

test("prepareMigration and verifiedTree support global lockfiles and project skills-lock.json", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "skills-migration-test-"));
  cleanups.push(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const { repository, commit } = createSkillRepository(fixture);
  const first = commit("revision one", "2026-11-01T12:00:00Z");
  const second = commit("revision two", "2026-11-02T12:00:00Z");
  const firstTree = run("git", ["rev-parse", `${first}:nested/different-folder`], {
    cwd: repository,
  });
  const secondTree = run("git", ["rev-parse", `${second}:nested/different-folder`], {
    cwd: repository,
  });

  // Direct verifiedTree / verifyInstalledSkill coverage without skillFolderHash.
  const installedFirst = path.join(fixture, "installed-first");
  fs.mkdirSync(installedFirst, { recursive: true });
  fs.writeFileSync(
    path.join(installedFirst, "SKILL.md"),
    run("git", ["show", `${first}:nested/different-folder/SKILL.md`], { cwd: repository }) + "\n",
  );
  const verifyByCommit = path.join(fixture, "verify-commit");
  fs.mkdirSync(verifyByCommit);
  assert.deepEqual(
    verifyInstalledSkill(
      { root: repository },
      { skillPath: "nested/different-folder/SKILL.md", commit: first },
      installedFirst,
      verifyByCommit,
    ),
    { tree: firstTree, commit: first },
  );
  const verifyByLog = path.join(fixture, "verify-log");
  fs.mkdirSync(verifyByLog);
  assert.equal(
    verifiedTree(
      { root: repository },
      { skillPath: "nested/different-folder/SKILL.md" },
      installedFirst,
      verifyByLog,
    ),
    firstTree,
  );

  // Project scope: local skills-lock.json without skillFolderHash or skillPath,
  // nonexistent output parent directory, and detected windsurf/roo linked agents.
  const project = path.join(fixture, "project");
  const projectCanonical = path.join(project, ".agents/skills/demo-skill");
  fs.mkdirSync(projectCanonical, { recursive: true });
  fs.copyFileSync(path.join(installedFirst, "SKILL.md"), path.join(projectCanonical, "SKILL.md"));
  for (const agentDir of [".windsurf/skills", ".roo/skills"]) {
    const dir = path.join(project, agentDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync("../../.agents/skills/demo-skill", path.join(dir, "demo-skill"));
  }
  const projectLock = path.join(project, "skills-lock.json");
  fs.writeFileSync(
    projectLock,
    JSON.stringify({
      version: 1,
      skills: {
        "demo-skill": {
          source: "fixture/repository",
          sourceType: "github",
          computedHash: "0".repeat(64),
        },
      },
    }),
  );
  const projectOutput = path.join(fixture, "nested/output/project/inventory.json");
  setEnv({
    XDG_CONFIG_HOME: path.join(fixture, "isolated-xdg"),
    MISE_STATE_DIR: path.join(fixture, "state"),
    MISE_SKILLS_CACHE_DIR: path.join(fixture, "cache"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${repository}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/fixture/repository.git",
  });
  const projectInventory = await prepareMigration(projectLock, projectOutput, project);
  const realProject = fs.realpathSync(project);
  assert.deepEqual(projectInventory.scope, { global: false, root: realProject });
  assert.deepEqual(projectInventory.errors, []);
  assert.deepEqual(projectInventory.missing, []);
  const migratedProjectSkill = projectInventory.skills["demo-skill"];
  assert.ok(migratedProjectSkill);
  assert.equal(migratedProjectSkill.repository, "fixture/repository");
  assert.equal(migratedProjectSkill.skill_path, "nested/different-folder/SKILL.md");
  assert.equal(migratedProjectSkill.tree, firstTree);
  assert.equal(migratedProjectSkill.commit, first);
  assert.equal(migratedProjectSkill.legacy_tree, undefined);
  assert.deepEqual(migratedProjectSkill.agents, ["codex", "roo", "windsurf"]);
  assert.ok(migratedProjectSkill.targets[path.join(realProject, ".agents/skills/demo-skill")]);
  assert.deepEqual(
    migratedProjectSkill.targets[path.join(realProject, ".windsurf/skills/demo-skill")],
    { kind: "link", link: "../../.agents/skills/demo-skill" },
  );
  assert.deepEqual(migratedProjectSkill.targets[path.join(realProject, ".roo/skills/demo-skill")], {
    kind: "link",
    link: "../../.agents/skills/demo-skill",
  });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(projectOutput, "utf8")) as MigrationInventory,
    projectInventory,
  );

  // Empty legacy lockfile without skills field should not throw.
  const emptyLock = path.join(project, "empty-lock.json");
  fs.writeFileSync(emptyLock, JSON.stringify({ version: 1 }));
  const emptyOutput = path.join(fixture, "nested/output/empty/inventory.json");
  const emptyInventory = await prepareMigration(emptyLock, emptyOutput, project);
  assert.deepEqual(emptyInventory.skills, {});
  assert.deepEqual(emptyInventory.scope, { global: false, root: realProject });

  // Global scope via runtime.ts migration-inventory with isolated home directory,
  // global .skill-lock.json, nonexistent output parent directory, and windsurf/roo links.
  const fakeHome = path.join(fixture, "fake-home");
  fs.mkdirSync(path.join(fakeHome, ".agents/skills/demo-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".agents/skills/demo-skill/SKILL.md"),
    run("git", ["show", `${second}:nested/different-folder/SKILL.md`], { cwd: repository }) + "\n",
  );
  fs.mkdirSync(path.join(fakeHome, ".codeium/windsurf/skills"), { recursive: true });
  fs.symlinkSync(
    "../../../.agents/skills/demo-skill",
    path.join(fakeHome, ".codeium/windsurf/skills/demo-skill"),
  );
  fs.mkdirSync(path.join(fakeHome, ".roo/skills"), { recursive: true });
  fs.symlinkSync("../../.agents/skills/demo-skill", path.join(fakeHome, ".roo/skills/demo-skill"));
  const globalLock = path.join(fakeHome, ".agents/.skill-lock.json");
  fs.writeFileSync(
    globalLock,
    JSON.stringify({
      version: 3,
      skills: {
        "demo-skill": {
          source: "fixture/repository",
          sourceType: "github",
          skillPath: "nested/different-folder/SKILL.md",
          skillFolderHash: secondTree,
        },
      },
    }),
  );
  const globalOutput = path.join(fixture, "nested/output/global/inventory.json");
  const realHome = fs.realpathSync(fakeHome);
  const pluginRoot = path.resolve(import.meta.dir, "..");
  run(
    process.execPath,
    [
      "--preload",
      path.join(pluginRoot, "tests/home.ts"),
      path.join(pluginRoot, "src/runtime.ts"),
      "migration-inventory",
      globalLock,
      globalOutput,
    ],
    {
      env: {
        MISE_SKILLS_FIXTURE_HOME: realHome,
        MISE_SKILLS_CACHE_DIR: path.join(fixture, "cache"),
        XDG_CONFIG_HOME: path.join(fixture, "isolated-xdg"),
        CLAUDE_CONFIG_DIR: undefined,
        GROK_HOME: undefined,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.${repository}.insteadOf`,
        GIT_CONFIG_VALUE_0: "https://github.com/fixture/repository.git",
      },
    },
  );
  const globalInventory = JSON.parse(fs.readFileSync(globalOutput, "utf8")) as MigrationInventory;
  assert.deepEqual(globalInventory.scope, { global: true, root: realHome });
  assert.deepEqual(globalInventory.errors, []);
  const migratedGlobalSkill = globalInventory.skills["demo-skill"];
  assert.ok(migratedGlobalSkill);
  assert.equal(migratedGlobalSkill.repository, "fixture/repository");
  assert.equal(migratedGlobalSkill.skill_path, "nested/different-folder/SKILL.md");
  assert.equal(migratedGlobalSkill.tree, secondTree);
  assert.equal(migratedGlobalSkill.legacy_tree, secondTree);
  assert.deepEqual(migratedGlobalSkill.agents, ["codex", "roo", "windsurf"]);
  assert.deepEqual(
    migratedGlobalSkill.targets[path.join(realHome, ".codeium/windsurf/skills/demo-skill")],
    { kind: "link", link: "../../../.agents/skills/demo-skill" },
  );
  assert.deepEqual(migratedGlobalSkill.targets[path.join(realHome, ".roo/skills/demo-skill")], {
    kind: "link",
    link: "../../.agents/skills/demo-skill",
  });

  // Project scope via runtime.ts migration-inventory passing the 3rd projectRoot argument.
  const cliProjectOutput = path.join(fixture, "nested/output/project-cli/inventory.json");
  run(
    process.execPath,
    [
      path.join(pluginRoot, "src/runtime.ts"),
      "migration-inventory",
      projectLock,
      cliProjectOutput,
      project,
    ],
    {
      env: {
        MISE_SKILLS_CACHE_DIR: path.join(fixture, "cache"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.${repository}.insteadOf`,
        GIT_CONFIG_VALUE_0: "https://github.com/fixture/repository.git",
      },
    },
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(cliProjectOutput, "utf8")) as MigrationInventory,
    projectInventory,
  );
});
