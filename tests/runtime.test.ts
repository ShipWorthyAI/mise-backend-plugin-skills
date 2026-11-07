import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import type { InstallManifest } from "../src/types.ts";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
import { listVersions, install } from "../src/git.ts";
import { run, digestDirectory, hash } from "../src/shared.ts";
import { transaction, recover } from "../src/transaction.ts";
import { verifiedTree } from "../src/migration.ts";
import { selectedAgents } from "../src/adapters/vercel.ts";

test("Git versions use UTC dates and short hashes while retaining mainline list order", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "skills-git-test-"));
  cleanups.push(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const repository = path.join(fixture, "repository");
  fs.mkdirSync(repository);
  run("git", ["init", "-b", "main", repository]);
  const previousCache = process.env.MISE_SKILLS_CACHE_DIR;
  process.env.MISE_SKILLS_CACHE_DIR = path.join(fixture, "cache");
  cleanups.push(() => {
    if (previousCache === undefined) delete process.env.MISE_SKILLS_CACHE_DIR;
    else process.env.MISE_SKILLS_CACHE_DIR = previousCache;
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
  const repositoryCache = path.join(fixture, "cache/repositories");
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
