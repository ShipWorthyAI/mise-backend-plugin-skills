import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { digestDirectory } from "../src/shared.ts";
import type { InstallManifest, MigrationInventory, NativeToolRecord } from "../src/types.ts";

const pluginRoot = path.resolve(import.meta.dir, "..");
const decoder = new TextDecoder();

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}
function execute(argv: string[], cwd: string, env: NodeJS.ProcessEnv): Result {
  const result = Bun.spawnSync(argv, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return {
    status: result.exitCode,
    stdout: decoder.decode(result.stdout),
    stderr: decoder.decode(result.stderr),
  };
}
function successful(argv: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const result = execute(argv, cwd, env);
  if (result.status !== 0)
    throw new Error(
      `${argv.join(" ")}\nexit status: ${result.status}\n${result.stdout}\n${result.stderr}`,
    );
  return result.stdout.trimEnd();
}
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function pathExists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}
function resolveMiseAndSkills(): { miseBinary: string; skillsInstallPath: string } {
  const miseBinary = Bun.which("mise");
  if (!miseBinary) throw new Error("mise must be installed");
  const cliRecord = (
    JSON.parse(
      successful(
        [miseBinary, "--cd", "/", "ls", "--global", "--current", "--json", "npm:skills"],
        "/",
        process.env,
      ),
    ) as NativeToolRecord[]
  ).find((record) => record.installed);
  if (!cliRecord?.install_path) throw new Error("install npm:skills globally before testing");
  return { miseBinary, skillsInstallPath: cliRecord.install_path };
}
function resolveSkillsExecutable(skillsInstallPath: string): string {
  const packageFile = path.join(skillsInstallPath, "node_modules/skills/package.json");
  const metadata = JSON.parse(fs.readFileSync(packageFile, "utf8")) as {
    bin?: string | Record<string, string>;
  };
  const entrypoint = typeof metadata.bin === "string" ? metadata.bin : metadata.bin?.skills;
  if (!entrypoint)
    throw new Error("the configured npm:skills installation has no Skills executable");
  return fs.realpathSync(path.resolve(path.dirname(packageFile), entrypoint));
}
function createNoJqBin(root: string): string {
  const dir = path.join(root, "no-jq-bin");
  fs.mkdirSync(dir, { recursive: true });
  for (const name of [
    "sh",
    "zsh",
    "git",
    "tar",
    "mkdir",
    "mktemp",
    "rm",
    "cp",
    "touch",
    "ln",
    "wc",
    "stat",
    "env",
    "dirname",
    "basename",
    "printf",
  ]) {
    const resolved = Bun.which(name);
    if (resolved) fs.symlinkSync(resolved, path.join(dir, name));
  }
  return dir;
}

interface Fixture {
  root: string;
  home: string;
  repository: string;
  globalConfig: string;
  bunInstall: string;
  calls: string;
  tool: string;
  env: NodeJS.ProcessEnv;
  miseBinary: string;
  skillsInstallPath: string;
  project: (name: string) => string;
  command: (args: string[], cwd: string) => string;
  prompt: (cwd: string, statements: string[], overrideEnv?: NodeJS.ProcessEnv) => string;
  runtimeCommand: (args: string[], cwd: string) => Result;
  runtime: (cwd: string) => Result;
  reconcile: (cwd: string) => void;
  content: (cwd: string) => string;
  revision: (cwd: string, expected: number) => void;
  use: (cwd: string, version: string) => void;
  commit: (value: number, date?: string) => string;
  cleanup: () => void;
}

function createFixture(directories: readonly string[]): Fixture {
  const { miseBinary, skillsInstallPath } = resolveMiseAndSkills();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mise-skills-bun-"));
  const home = path.join(root, "home");
  const repository = path.join(root, "repository");
  const project = (name: string): string => path.join(root, `project-${name}`);
  const globalConfig = path.join(root, "config/config.toml");
  const bunInstall = path.join(root, "bun-runtime");
  const calls = path.join(root, "mise-calls");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MISE_CONFIG_DIR: path.join(root, "config"),
    MISE_GLOBAL_CONFIG_FILE: globalConfig,
    MISE_DATA_DIR: path.join(root, "data"),
    MISE_CACHE_DIR: path.join(root, "cache"),
    MISE_STATE_DIR: path.join(root, "state"),
    MISE_SYSTEM_CONFIG_FILE: path.join(root, "system.toml"),
    MISE_SYSTEM_CONFIG_DIR: path.join(root, "system"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    MISE_TRUSTED_CONFIG_PATHS: root,
    MISE_YES: "1",
    MISE_USE_VERSIONS_HOST: "0",
    DISABLE_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
    MISE_SKILLS_FIXTURE_HOME: home,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${repository}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/fixture/repository.git",
    PATH: `${path.join(root, "bin")}:${process.env.PATH || ""}`,
  };
  for (const key of [
    "MISE_ENV",
    "MISE_GLOBAL_CONFIG_ROOT",
    "MISE_SKILLS_CACHE_DIR",
    "MISE_TASK_CACHE_DIR",
    "CLAUDE_CONFIG_DIR",
    "GROK_HOME",
    "__MISE_SESSION",
    "__MISE_DIFF",
    "NODE_OPTIONS",
  ])
    delete env[key];
  const zshBinary = Bun.which("zsh");
  if (!zshBinary) throw new Error("zsh must be installed");
  const command = (args: string[], cwd: string): string =>
    successful([miseBinary, ...args], cwd, env);
  const prompt = (
    cwd: string,
    statements: string[],
    overrideEnv: NodeJS.ProcessEnv = env,
  ): string =>
    successful(
      [
        zshBinary,
        "-dfc",
        [`source ${shellQuote(path.join(pluginRoot, "shell/activate.zsh"))}`, ...statements].join(
          "\n",
        ),
      ],
      cwd,
      overrideEnv,
    );
  const runtimeCommand = (args: string[], cwd: string): Result =>
    execute(
      [
        path.join(bunInstall, "bin/bun"),
        "--no-env-file",
        "--no-install",
        path.join(pluginRoot, "src/runtime.ts"),
        ...args,
      ],
      cwd,
      env,
    );
  const runtime = (cwd: string): Result => runtimeCommand(["reconcile", cwd], cwd);
  const reconcile = (cwd: string): void => {
    const result = runtime(cwd);
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  };
  const content = (cwd: string): string =>
    fs.readFileSync(path.join(cwd, ".agents/skills/demo-skill/SKILL.md"), "utf8").trimEnd();
  const revision = (cwd: string, expected: number): void =>
    expect(content(cwd).split("\n").at(-1)).toBe(`Revision ${expected}`);
  const tool = "skills:fixture/repository/demo-skill";
  const use = (cwd: string, version: string): void => {
    command(["use", "--path", "./mise.toml", `${tool}@${version}`], cwd);
  };
  const commit = (value: number, date = `2026-10-01T12:00:0${value}Z`): string => {
    fs.mkdirSync(path.join(repository, "nested/different-folder"), { recursive: true });
    fs.writeFileSync(
      path.join(repository, "nested/different-folder/SKILL.md"),
      `---\nname: demo-skill\ndescription: A real Skills integration fixture\n---\nRevision ${value}\n`,
    );
    successful(["git", "add", "."], repository, env);
    successful(
      [
        "git",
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
        `revision ${value}`,
      ],
      repository,
      {
        ...env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    );
    return successful(["git", "rev-parse", "HEAD"], repository, env);
  };

  try {
    for (const directory of ["config", "repository", "bin", "bun-runtime/bin", ...directories])
      fs.mkdirSync(path.join(root, directory), { recursive: true });
    fs.writeFileSync(path.join(root, "system.toml"), "");
    fs.writeFileSync(calls, "");
    fs.writeFileSync(
      path.join(root, "bin/mise"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(calls)}\nexec ${shellQuote(miseBinary)} "$@"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(bunInstall, "bin/bun"),
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} --preload ${shellQuote(path.join(pluginRoot, "tests/home.ts"))} "$@"\n`,
      { mode: 0o755 },
    );
    const isolatedHome = successful(
      [
        path.join(bunInstall, "bin/bun"),
        "-e",
        'import {homedir} from "node:os"; console.log(homedir())',
      ],
      root,
      env,
    );
    expect(isolatedHome).toBe(home);
    fs.writeFileSync(
      globalConfig,
      `[settings]\nexperimental = true\nlockfile = true\nfetch_remote_versions_cache = "0s"\n[plugins]\n"vfox-backend:skills" = ${JSON.stringify(pluginRoot)}\n[tools]\nbun = ${JSON.stringify(`path:${bunInstall}`)}\n"npm:skills" = ${JSON.stringify(`path:${skillsInstallPath}`)}\n[hooks]\npostinstall = ${JSON.stringify(`sh ${shellQuote(path.join(pluginRoot, "shell/postinstall.sh"))}`)}\n`,
    );
    successful(["git", "init", "-q", "-b", "main"], repository, env);
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }

  return {
    root,
    home,
    repository,
    globalConfig,
    bunInstall,
    calls,
    tool,
    env,
    miseBinary,
    skillsInstallPath,
    project,
    command,
    prompt,
    runtimeCommand,
    runtime,
    reconcile,
    content,
    revision,
    use,
    commit,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("mise cache prune preserves the Git mirror and locked skill revision", () => {
  const fixture = createFixture(["project-prune/.claude"]);
  const { root, env, command, tool, commit, use, reconcile, revision } = fixture;
  const cwd = fixture.project("prune");
  try {
    const first = commit(1);
    use(cwd, "latest");
    command(["lock", tool], cwd);
    reconcile(cwd);
    revision(cwd, 1);
    const lock = path.join(cwd, "mise.lock");
    const pinned = fs.readFileSync(lock, "utf8");
    expect(pinned).toContain(first.slice(0, 6));
    const selected = JSON.parse(
      command(["ls", "--current", "--json", tool], cwd),
    ) as NativeToolRecord[];
    const install = selected[0]?.install_path;
    if (!install) throw new Error("missing skill installation");
    const manifest = path.join(install, ".skills-install.json");
    const original = fs.readFileSync(manifest, "utf8");
    const installed = JSON.parse(original) as InstallManifest;
    expect(installed.commit).toBe(first);

    // Simulate a partial age sweep: HEAD and pack indexes remain recent.
    const files = (pattern: string) =>
      Array.from(new Bun.Glob(pattern).scanSync({ cwd: root, absolute: true }));
    const [config] = files("{cache,state}/**/repositories/*/config");
    if (!config) throw new Error("missing Git mirror");
    const mirror = path.dirname(config);
    successful(["git", "repack", "-ad"], mirror, env);
    const packs = files("{cache,state}/**/repositories/*/objects/pack/*.pack");
    const indexes = files("cache/**/skills-index/*.json");
    expect(packs.length).toBeGreaterThan(0);
    expect(indexes.length).toBeGreaterThan(0);
    const old = new Date(Date.now() - 45 * 86400000);
    for (const file of [config, ...packs, ...indexes]) fs.utimesSync(file, old, old);
    env.MISE_CACHE_PRUNE_AGE = "30d";
    command(["cache", "prune"], cwd);
    for (const file of indexes) expect(fs.existsSync(file)).toBe(false);
    for (const file of [config, ...packs]) expect(fs.existsSync(file)).toBe(true);
    successful(["git", "fsck", "--connectivity-only"], mirror, env);

    const newer = commit(2);
    const outdated = JSON.parse(command(["outdated", "--no-global", "--json", tool], cwd));
    expect(outdated[tool].latest).toContain(newer.slice(0, 6));
    expect(fs.readFileSync(lock, "utf8")).toBe(pinned);
    expect(fs.readFileSync(manifest, "utf8")).toBe(original);
    expect(digestDirectory(installed.source)).toBe(installed.digest);
    revision(cwd, 1);
  } finally {
    fixture.cleanup();
  }
}, 30000);

test("global agent allowlist retargets owned skills and bounds project overrides", () => {
  const f = createFixture(["home/.roo", "project-policy/.roo", "xdg-config/skills"]);
  const cwd = f.project("policy");
  const policy = path.join(f.root, "xdg-config/skills/config.yaml");
  const target = (root: string, agent: string) => path.join(root, agent, "skills/demo-skill");
  try {
    const version = f.commit(1);
    f.use(cwd, version);
    f.command(["use", "--global", `${f.tool}@${version}`], cwd);
    f.reconcile(cwd);
    const roo = target(f.home, ".roo");
    const original = fs.readlinkSync(roo);
    expect(fs.lstatSync(target(cwd, ".roo")).isSymbolicLink()).toBe(true);

    fs.writeFileSync(policy, "scope: global\nagents:\n  include: [codex, claude-code, grok]\n");
    fs.unlinkSync(roo);
    fs.symlinkSync(f.repository, roo);
    expect(f.runtime(cwd).stderr).toContain("refusing modified or foreign");
    expect(fs.readlinkSync(roo)).toBe(f.repository);
    fs.unlinkSync(roo);
    fs.symlinkSync(original, roo);
    f.reconcile(cwd);
    for (const root of [f.home, cwd]) {
      f.revision(root, 1);
      expect(pathExists(target(root, ".roo"))).toBe(false);
      const canonical = fs.realpathSync(target(root, ".agents"));
      for (const agent of [".claude", ".grok"])
        expect(fs.realpathSync(target(root, agent))).toBe(canonical);
    }

    fs.writeFileSync(path.join(cwd, "skills.config.yaml"), "agents:\n  include: [codex, roo]\n");
    const select = (agents: string) =>
      fs.writeFileSync(
        path.join(cwd, "mise.toml"),
        `[tools]\n"${f.tool}" = { version = "${version}", agents = "${agents}" }\n`,
      );
    select("codex,roo");
    expect(f.runtime(cwd).stderr).toContain("allowlist");
    expect(pathExists(target(cwd, ".roo"))).toBe(false);
    select("codex");
    f.reconcile(cwd);
    f.revision(cwd, 1);
    expect(pathExists(target(cwd, ".grok"))).toBe(false);
    expect(pathExists(target(cwd, ".claude"))).toBe(false);
    expect(pathExists(target(f.home, ".grok"))).toBe(true);

    fs.unlinkSync(policy);
    const alias = path.join(f.root, "xdg-config/skills/config.yml");
    fs.writeFileSync(alias, "agents:\n  include: []\n");
    expect(f.runtime(cwd).stderr).toContain("allowlist");
    fs.writeFileSync(alias, "agents:\n  include: [codex]\n");
    f.command(["unuse", "--global", f.tool], cwd);
    f.reconcile(cwd);
    for (const agent of [".agents", ".claude", ".grok"])
      expect(pathExists(target(f.home, agent))).toBe(false);
    f.revision(cwd, 1);
  } finally {
    f.cleanup();
  }
}, 30000);

test("real mise and Skills preserve cached revisions, scopes, prompt removal, failures and retries", async () => {
  const fixture = createFixture([
    "home/.codex",
    "home/.claude",
    "home/.grok",
    "project-a/.claude",
    "project-a/ordinary/nested",
    "project-b/.claude",
    "project-c/.claude",
    "project-e/.claude",
    "project-f/.claude",
    "project-g/.claude",
    "project-h/.claude",
    "project-h/.roo",
    "project-h/.windsurf",
  ]);
  const {
    root,
    home,
    globalConfig,
    bunInstall,
    calls,
    tool,
    env,
    skillsInstallPath,
    project,
    command,
    prompt,
    runtime,
    reconcile,
    revision,
    use,
    commit,
  } = fixture;

  try {
    const old = commit(1);
    const a = project("a"),
      b = project("b"),
      c = project("c"),
      h = project("h");
    use(a, old);
    expect(fs.existsSync(path.join(a, ".agents/skills/demo-skill"))).toBe(false);
    expect(fs.readdirSync(path.join(root, "state/skills/pending")).length).toBeGreaterThan(0);
    reconcile(a);
    revision(a, 1);
    expect(fs.lstatSync(path.join(a, ".claude/skills/demo-skill")).isSymbolicLink()).toBe(true);
    use(b, old);
    expect(fs.existsSync(path.join(b, ".agents/skills/demo-skill"))).toBe(false);
    reconcile(b);
    revision(b, 1);
    const newer = commit(2);
    command(
      ["use", "--path", "./mise.toml", "--tool-option", "agents=codex,grok", `${tool}@${old}`],
      b,
    );
    reconcile(b);
    expect(fs.existsSync(path.join(b, ".grok/skills/demo-skill"))).toBe(true);
    expect(fs.existsSync(path.join(b, ".claude/skills/demo-skill"))).toBe(false);
    revision(a, 1);
    use(a, newer);
    reconcile(a);
    revision(a, 2);
    use(a, old);
    reconcile(a);
    revision(a, 1);
    revision(b, 1);
    command(["use", "--global", `${tool}@${newer}`], a);
    reconcile(a);
    revision(home, 2);
    revision(a, 1);
    command(["unuse", "--path", "./mise.toml", tool], a);
    revision(a, 1);
    const nested = path.join(a, "ordinary/nested");
    const nestedDeclaration = (version: string): string =>
      `[tools]\n${JSON.stringify(tool)} = ${JSON.stringify(version)}\n`;
    const discoveryProjects = [
      [project("e"), "mise/config.toml"],
      [project("f"), ".config/mise.toml"],
      [project("g"), ".mise/conf.d/module/mise.toml"],
    ] as const;
    for (const [directory, filename] of discoveryProjects) {
      const file = path.join(directory, filename);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, nestedDeclaration(old));
    }
    prompt(a, [
      '[[ $(whence -w stat) == "stat: command" && $(whence -w zstat) == "zstat: builtin" ]] || exit 19',
      "_mise_skills_precmd",
      `before=$(wc -l < ${shellQuote(calls)})`,
      "_mise_skills_precmd",
      `[[ $before == $(wc -l < ${shellQuote(calls)}) ]] || exit 20`,
      `builtin cd -- ${shellQuote(path.join(a, "ordinary"))}`,
      "_mise_skills_precmd",
      `[[ $before == $(wc -l < ${shellQuote(calls)}) ]] || exit 21`,
      ...discoveryProjects.flatMap(([directory]) => [
        `builtin cd -- ${shellQuote(directory)}`,
        "_mise_skills_precmd",
        "[[ $(<.agents/skills/demo-skill/SKILL.md) == *'Revision 1' ]] || exit 22",
      ]),
      `builtin cd -- ${shellQuote(nested)}`,
      "_mise_skills_precmd",
      `builtin printf %s ${shellQuote(nestedDeclaration(old))} > mise.toml`,
      "_mise_skills_precmd",
      "[[ $(<.agents/skills/demo-skill/SKILL.md) == *'Revision 1' ]] || exit 23",
      `cp -p mise.toml ${shellQuote(path.join(root, "config-timestamp"))}`,
      `builtin printf %s ${shellQuote(nestedDeclaration(newer))} > mise.toml`,
      `touch -r ${shellQuote(path.join(root, "config-timestamp"))} mise.toml`,
      "_mise_skills_precmd",
      "[[ $(<.agents/skills/demo-skill/SKILL.md) == *'Revision 2' ]] || exit 24",
      `builtin cd -- ${shellQuote(path.join(a, "ordinary"))}`,
      "_mise_skills_precmd",
      `rm ${shellQuote(path.join(nested, "mise.toml"))}`,
      `builtin cd -- ${shellQuote(nested)}`,
      "_mise_skills_precmd",
      "[[ ! -e .agents/skills/demo-skill ]] || exit 25",
      "mkdir -p .mise/conf.d/new-module",
      "_mise_skills_precmd",
      "[[ ! -e .agents/skills/demo-skill ]] || exit 28",
      `builtin printf %s ${shellQuote(nestedDeclaration(old))} > .mise/conf.d/new-module/mise.toml`,
      "_mise_skills_precmd",
      "[[ $(<.agents/skills/demo-skill/SKILL.md) == *'Revision 1' ]] || exit 29",
      "rm .mise/conf.d/new-module/mise.toml",
      "_mise_skills_precmd",
      "[[ ! -e .agents/skills/demo-skill ]] || exit 30",
      "typeset -gi _fixture_guard_injected=0",
      "functions[_fixture_guard_prepare_original]=$functions[_mise_skills_guard_prepare]",
      `_mise_skills_guard_prepare() { if (( ! _fixture_guard_injected )); then _fixture_guard_injected=1; mkdir -p mise/conf.d/raced-module; builtin printf %s ${shellQuote(nestedDeclaration(old))} > mise/conf.d/raced-module/mise.toml; fi; _fixture_guard_prepare_original "$@"; }`,
      "_MISE_SKILLS_CONTEXT_DIRTY=1",
      "_mise_skills_precmd",
      "_mise_skills_precmd",
      "[[ $(<.agents/skills/demo-skill/SKILL.md) == *'Revision 1' ]] || exit 32",
      "functions[_mise_skills_guard_prepare]=$functions[_fixture_guard_prepare_original]",
      "unfunction _fixture_guard_prepare_original",
      "rm mise/conf.d/raced-module/mise.toml",
      "_mise_skills_precmd",
      "[[ ! -e .agents/skills/demo-skill ]] || exit 33",
    ]);
    expect(fs.existsSync(path.join(a, ".agents/skills/demo-skill"))).toBe(false);
    expect(fs.existsSync(path.join(a, ".claude/skills/demo-skill"))).toBe(false);
    revision(b, 1);
    revision(home, 2);

    // Verify dangling symlink in global conf.d/ does not break reconciliation.
    fs.mkdirSync(path.join(root, "config/conf.d"), { recursive: true });
    fs.symlinkSync(
      path.join(root, "nonexistent-conf-target"),
      path.join(root, "config/conf.d/broken-link"),
    );
    expect(fs.lstatSync(path.join(root, "config/conf.d/broken-link")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(root, "config/conf.d/broken-link"))).toBe(false);
    const danglingResult = runtime(a);
    expect(danglingResult.status, danglingResult.stderr).toBe(0);

    // Verify _mise_skills_precmd reconciles without jq on PATH AND generalized linked-agent auto-detection.
    const noJqBin = createNoJqBin(root);
    const noJqPath = `${path.join(root, "bin")}:${noJqBin}`;
    expect(Bun.which("jq", { PATH: noJqPath })).toBeNull();
    use(h, old);
    expect(pathExists(path.join(h, ".agents/skills/demo-skill"))).toBe(false);
    prompt(
      h,
      [
        "(( ! $+commands[jq] )) || exit 34",
        '[[ $(whence -w stat) == "stat: command" && $(whence -w zstat) == "zstat: builtin" ]] || exit 35',
        "_mise_skills_precmd",
        "[[ $(<.agents/skills/demo-skill/SKILL.md) == *'Revision 1' ]] || exit 36",
      ],
      { ...env, PATH: noJqPath },
    );
    revision(h, 1);
    const canonicalH = fs.realpathSync(path.join(h, ".agents/skills/demo-skill"));
    for (const linkedDir of [".claude", ".roo", ".windsurf"]) {
      const target = path.join(h, linkedDir, "skills/demo-skill");
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(target)).toBe(canonicalH);
    }
    command(["unuse", "--path", "./mise.toml", tool], h);
    reconcile(h);
    for (const target of [
      ".agents/skills/demo-skill",
      ".claude/skills/demo-skill",
      ".roo/skills/demo-skill",
      ".windsurf/skills/demo-skill",
    ])
      expect(pathExists(path.join(h, target))).toBe(false);

    // Verify whitespace-padded agents = "codex, roo" works cleanly end-to-end.
    command(
      ["use", "--path", "./mise.toml", "--tool-option", "agents=codex, roo", `${tool}@${old}`],
      h,
    );
    expect(fs.readFileSync(path.join(h, "mise.toml"), "utf8")).toContain('agents = "codex, roo"');
    reconcile(h);
    revision(h, 1);
    expect(fs.lstatSync(path.join(h, ".roo/skills/demo-skill")).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(path.join(h, ".roo/skills/demo-skill"))).toBe(
      fs.realpathSync(path.join(h, ".agents/skills/demo-skill")),
    );
    expect(pathExists(path.join(h, ".claude/skills/demo-skill"))).toBe(false);
    expect(pathExists(path.join(h, ".windsurf/skills/demo-skill"))).toBe(false);
    command(["unuse", "--path", "./mise.toml", tool], h);
    reconcile(h);
    expect(pathExists(path.join(h, ".agents/skills/demo-skill"))).toBe(false);
    expect(pathExists(path.join(h, ".roo/skills/demo-skill"))).toBe(false);

    // Verify explicit empty agents = "" in mise.toml is rejected rather than falling back to autodetection.
    fs.writeFileSync(
      path.join(h, "mise.toml"),
      `[tools]\n${JSON.stringify(tool)} = { version = ${JSON.stringify(old)}, agents = "" }\n`,
    );
    const emptyAgentsResult = runtime(h);
    expect(emptyAgentsResult.status).not.toBe(0);
    expect(emptyAgentsResult.stderr).toContain("at least one registered agent");
    for (const target of [
      ".agents/skills/demo-skill",
      ".claude/skills/demo-skill",
      ".roo/skills/demo-skill",
      ".windsurf/skills/demo-skill",
    ])
      expect(pathExists(path.join(h, target))).toBe(false);
    fs.unlinkSync(path.join(h, "mise.toml"));
    reconcile(h);

    use(b, newer);
    reconcile(b);
    const cursorSkill = path.join(home, ".cursor/skills/demo-skill");
    fs.mkdirSync(cursorSkill, { recursive: true });
    fs.writeFileSync(path.join(cursorSkill, "SKILL.md"), "Unmanaged Cursor skill");
    command(["unuse", "--global", tool], b);
    revision(home, 2);
    reconcile(b);
    expect(fs.existsSync(path.join(home, ".agents/skills/demo-skill"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".claude/skills/demo-skill"))).toBe(false);
    expect(fs.readFileSync(path.join(cursorSkill, "SKILL.md"), "utf8")).toBe(
      "Unmanaged Cursor skill",
    );
    const skillsLock = JSON.parse(
      fs.readFileSync(path.join(root, "xdg-state/skills/.skill-lock.json"), "utf8"),
    ) as { skills: Record<string, unknown> };
    expect(skillsLock.skills["demo-skill"]).toBeUndefined();
    revision(b, 2);
    const olderVersion = `2026-10-01-12-00-01.g${old.slice(0, 6)}`;
    command(["install", `${tool}@${olderVersion}`], c);
    use(c, "latest");
    command(["lock", tool], c);
    const selected = JSON.parse(
      command(["ls", "--current", "--json", tool], c),
    ) as NativeToolRecord[];
    expect(selected[0]?.version).toBe(`2026-10-01-12-00-02.g${newer.slice(0, 6)}`);
    expect(fs.readFileSync(path.join(c, "mise.lock"), "utf8")).toContain(
      `version = "2026-10-01-12-00-02.g${newer.slice(0, 6)}"`,
    );
    reconcile(c);
    revision(c, 2);
    const currentLock = fs.readFileSync(path.join(c, "mise.lock"), "utf8");
    const olderLock = currentLock.replace(
      `version = "2026-10-01-12-00-02.g${newer.slice(0, 6)}"`,
      `version = "${olderVersion}"`,
    );
    expect(olderLock).not.toBe(currentLock);
    expect(olderLock.length).toBe(currentLock.length);
    prompt(c, [
      "_mise_skills_precmd",
      `cp -p mise.lock ${shellQuote(path.join(root, "lock-timestamp"))}`,
      `builtin printf %s ${shellQuote(olderLock)} > mise.lock`,
      `touch -r ${shellQuote(path.join(root, "lock-timestamp"))} mise.lock`,
      "_mise_skills_precmd",
      "[[ $(<.agents/skills/demo-skill/SKILL.md) == *'Revision 1' ]] || exit 26",
      `builtin printf %s ${shellQuote(currentLock)} > mise.lock`,
      `touch -r ${shellQuote(path.join(root, "lock-timestamp"))} mise.lock`,
      "_mise_skills_precmd",
      "[[ $(<.agents/skills/demo-skill/SKILL.md) == *'Revision 2' ]] || exit 27",
    ]);
    commit(3);
    const outdated = JSON.parse(command(["outdated", "--no-global", "--json", tool], c)) as Record<
      string,
      unknown
    >;
    expect(Object.hasOwn(outdated, tool)).toBe(true);
    revision(c, 2);
    command(["use", "--dry-run", "--path", "./mise.toml", `${tool}@${old}`], c);
    revision(c, 2);
    command(["upgrade", "--no-global", tool], c);
    revision(c, 2);
    reconcile(c);
    revision(c, 3);

    const failingPackage = path.join(root, "failing-manager/node_modules/skills");
    fs.mkdirSync(failingPackage, { recursive: true });
    fs.writeFileSync(
      path.join(failingPackage, "package.json"),
      JSON.stringify({ bin: { skills: "./cli.ts" } }),
    );
    fs.writeFileSync(
      path.join(failingPackage, "cli.ts"),
      "import fs from 'node:fs'; fs.writeFileSync('.agents/skills/demo-skill/SKILL.md', 'partial failed install'); throw new Error('deliberate manager failure');\n",
    );
    const originalConfig = fs.readFileSync(globalConfig, "utf8");
    fs.writeFileSync(
      globalConfig,
      originalConfig.replace(
        `path:${skillsInstallPath}`,
        `path:${path.join(root, "failing-manager")}`,
      ),
    );
    use(c, old);
    expect(runtime(c).status).not.toBe(0);
    revision(c, 3);
    fs.writeFileSync(globalConfig, originalConfig);
    reconcile(c);
    revision(c, 1);
    use(c, "latest");
    reconcile(c);
    revision(c, 3);

    const foreign = path.join(root, "foreign");
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, "marker"), "foreign");
    const link = path.join(c, ".claude/skills/demo-skill");
    const originalLink = fs.readlinkSync(link);
    const guardError = path.join(root, "guard-error.log");
    fs.writeFileSync(guardError, "");
    prompt(c, [
      "_mise_skills_precmd",
      `rm -- ${shellQuote(link)}`,
      `ln -s -- ${shellQuote(foreign)} ${shellQuote(link)}`,
      `_mise_skills_precmd 2> ${shellQuote(guardError)}`,
    ]);
    expect(fs.readFileSync(guardError, "utf8")).toContain(
      "refusing modified or foreign skill destination",
    );
    expect(fs.readlinkSync(link)).toBe(foreign);
    expect(runtime(c).status).not.toBe(0);
    expect(fs.existsSync(path.join(foreign, "marker"))).toBe(true);
    revision(c, 3);
    fs.unlinkSync(link);
    fs.symlinkSync(originalLink, link);
    reconcile(c);
    const d = project("d");
    fs.mkdirSync(path.join(d, ".agents/skills/demo-skill"), { recursive: true });
    fs.copyFileSync(
      path.join(c, ".agents/skills/demo-skill/SKILL.md"),
      path.join(d, ".agents/skills/demo-skill/SKILL.md"),
    );
    use(d, newer);
    expect(runtime(d).status).not.toBe(0);
    revision(d, 3);
    const children = [1, 2].map(() =>
      Bun.spawn(
        [
          path.join(bunInstall, "bin/bun"),
          "--no-env-file",
          "--no-install",
          path.join(pluginRoot, "src/runtime.ts"),
          "reconcile",
          c,
        ],
        { cwd: c, env, stdout: "ignore", stderr: "pipe" },
      ),
    );
    for (const child of children) {
      const status = await child.exited;
      const stderr = await new Response(child.stderr).text();
      expect(status, stderr).toBe(0);
    }
    revision(c, 3);
    commit(4, "2026-09-01T12:00:00Z");
    const backwardOutdated = JSON.parse(
      command(["outdated", "--no-global", "--json", tool], c),
    ) as Record<string, unknown>;
    expect(Object.hasOwn(backwardOutdated, tool)).toBe(false);
    use(c, "latest");
    reconcile(c);
    revision(c, 4);
  } finally {
    fixture.cleanup();
  }
}, 120000);

test("migrates existing global and project Vercel Skills installations end-to-end", () => {
  const fixture = createFixture([
    "home/.codex",
    "home/.claude",
    "home/.codeium/windsurf",
    "project-migrate/.claude",
    "project-migrate/.roo",
  ]);
  const {
    root,
    home,
    repository,
    bunInstall,
    calls,
    tool,
    env,
    skillsInstallPath,
    project,
    command,
    prompt,
    runtimeCommand,
    runtime,
    reconcile,
    revision,
    use,
    commit,
  } = fixture;

  try {
    const skillsExecutable = resolveSkillsExecutable(skillsInstallPath);
    const old = commit(1);
    const oldTree = successful(
      ["git", "-C", repository, "rev-parse", `${old}:nested/different-folder`],
      repository,
      env,
    );
    const rev1Source = path.join(root, "rev1-source");
    fs.mkdirSync(rev1Source, { recursive: true });
    fs.copyFileSync(
      path.join(repository, "nested/different-folder/SKILL.md"),
      path.join(rev1Source, "SKILL.md"),
    );
    const newer = commit(2);

    const runSkillsCli = (args: string[], cwd: string): string =>
      successful(
        [
          path.join(bunInstall, "bin/bun"),
          "--no-env-file",
          "--no-install",
          skillsExecutable,
          ...args,
        ],
        cwd,
        { ...env, CI: "1" },
      );

    // --- Global migration ---
    runSkillsCli(
      [
        "add",
        rev1Source,
        "--skill",
        "demo-skill",
        "--agent",
        "codex",
        "claude-code",
        "windsurf",
        "--full-depth",
        "--yes",
        "--global",
      ],
      home,
    );
    revision(home, 1);
    const globalCanonical = fs.realpathSync(path.join(home, ".agents/skills/demo-skill"));
    for (const linkedPath of [".claude/skills/demo-skill", ".codeium/windsurf/skills/demo-skill"]) {
      const target = path.join(home, linkedPath);
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(target)).toBe(globalCanonical);
    }

    const globalLock = path.join(root, "xdg-state/skills/.skill-lock.json");
    fs.mkdirSync(path.dirname(globalLock), { recursive: true });
    fs.writeFileSync(
      globalLock,
      JSON.stringify(
        {
          version: 3,
          skills: {
            "demo-skill": {
              source: "fixture/repository",
              sourceType: "github",
              skillPath: "nested/different-folder/SKILL.md",
              skillFolderHash: oldTree,
              commit: old,
            },
          },
        },
        null,
        2,
      ) + "\n",
    );

    command(["use", "--global", `${tool}@${old}`], root);
    const globalRefused = runtime(root);
    expect(globalRefused.status).not.toBe(0);
    expect(globalRefused.stderr).toContain("refusing unmanaged skill destination");
    revision(home, 1);
    expect(fs.lstatSync(path.join(home, ".claude/skills/demo-skill")).isSymbolicLink()).toBe(true);
    expect(
      fs.lstatSync(path.join(home, ".codeium/windsurf/skills/demo-skill")).isSymbolicLink(),
    ).toBe(true);

    // Pause prompt reconciliation via migration-in-progress sentinel.
    const sentinel = path.join(root, "state/skills/migration-in-progress");
    fs.mkdirSync(path.dirname(sentinel), { recursive: true });
    fs.writeFileSync(sentinel, "");
    prompt(root, [
      `before=$(wc -l < ${shellQuote(calls)})`,
      "_mise_skills_precmd",
      `[[ $before == $(wc -l < ${shellQuote(calls)}) ]] || exit 40`,
    ]);

    const globalInventoryFile = path.join(root, "state/skills/migration-inventory.json");
    const globalInventoryRun = runtimeCommand(
      ["migration-inventory", globalLock, globalInventoryFile],
      root,
    );
    expect(globalInventoryRun.status, globalInventoryRun.stderr).toBe(0);
    const globalInventory = JSON.parse(
      fs.readFileSync(globalInventoryFile, "utf8"),
    ) as MigrationInventory;
    const realHome = fs.realpathSync(home);
    expect(globalInventory.schema).toBe(1);
    expect(globalInventory.scope).toEqual({ global: true, root: realHome });
    expect(globalInventory.errors).toEqual([]);
    expect(globalInventory.missing).toEqual([]);
    const globalSkill = globalInventory.skills["demo-skill"];
    expect(globalSkill).toBeDefined();
    expect(globalSkill?.repository).toBe("fixture/repository");
    expect(globalSkill?.skill_path).toBe("nested/different-folder/SKILL.md");
    expect(globalSkill?.tree).toBe(oldTree);
    expect(globalSkill?.legacy_tree).toBe(oldTree);
    expect(globalSkill?.commit).toBe(old);
    expect(globalSkill?.agents).toEqual(["codex", "claude-code", "windsurf"]);
    expect(globalSkill?.targets[path.join(realHome, ".agents/skills/demo-skill")]).toBeDefined();
    expect(globalSkill?.targets[path.join(realHome, ".claude/skills/demo-skill")]?.kind).toBe(
      "link",
    );
    expect(
      globalSkill?.targets[path.join(realHome, ".codeium/windsurf/skills/demo-skill")]?.kind,
    ).toBe("link");

    // Verify tamper protection on adopt.
    const globalSkillFile = path.join(home, ".agents/skills/demo-skill/SKILL.md");
    const originalGlobalSkill = fs.readFileSync(globalSkillFile, "utf8");
    fs.writeFileSync(globalSkillFile, `${originalGlobalSkill}tampered\n`);
    const tamperedAdopt = runtimeCommand(["adopt", globalInventoryFile], root);
    expect(tamperedAdopt.status).not.toBe(0);
    expect(tamperedAdopt.stderr).toContain("skill changed since migration backup");
    fs.writeFileSync(globalSkillFile, originalGlobalSkill);

    const globalAdopt = runtimeCommand(["adopt", globalInventoryFile], root);
    expect(globalAdopt.status, globalAdopt.stderr).toBe(0);

    // Remove sentinel and verify prompt reconciliation transitions ownership cleanly.
    fs.unlinkSync(sentinel);
    const precmdLog = path.join(root, "migration-precmd.log");
    fs.writeFileSync(precmdLog, "");
    prompt(root, [
      `before=$(wc -l < ${shellQuote(calls)})`,
      `_mise_skills_precmd 2> ${shellQuote(precmdLog)}`,
      `(( $(wc -l < ${shellQuote(calls)}) > before )) || exit 41`,
    ]);
    expect(fs.readFileSync(precmdLog, "utf8")).toContain(
      "mise skills: installed demo-skill (global)",
    );
    reconcile(root);
    revision(home, 1);
    for (const linkedPath of [".claude/skills/demo-skill", ".codeium/windsurf/skills/demo-skill"]) {
      const target = path.join(home, linkedPath);
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(target)).toBe(
        fs.realpathSync(path.join(home, ".agents/skills/demo-skill")),
      );
    }

    // Upgrade globally and verify links stay valid across claude-code and windsurf.
    command(["use", "--global", `${tool}@${newer}`], root);
    reconcile(root);
    revision(home, 2);
    for (const linkedPath of [".claude/skills/demo-skill", ".codeium/windsurf/skills/demo-skill"]) {
      const target = path.join(home, linkedPath);
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(target, "SKILL.md"), "utf8").trimEnd()).toContain(
        "Revision 2",
      );
    }

    // Remove globally and verify all targets are removed cleanly.
    command(["unuse", "--global", tool], root);
    reconcile(root);
    for (const target of [
      ".agents/skills/demo-skill",
      ".claude/skills/demo-skill",
      ".codeium/windsurf/skills/demo-skill",
    ])
      expect(pathExists(path.join(home, target))).toBe(false);

    // --- Project migration ---
    const migrateProject = project("migrate");
    runSkillsCli(
      [
        "add",
        rev1Source,
        "--skill",
        "demo-skill",
        "--agent",
        "codex",
        "claude-code",
        "roo",
        "--full-depth",
        "--yes",
      ],
      migrateProject,
    );
    revision(migrateProject, 1);
    const projectCanonical = fs.realpathSync(
      path.join(migrateProject, ".agents/skills/demo-skill"),
    );
    for (const linkedPath of [".claude/skills/demo-skill", ".roo/skills/demo-skill"]) {
      const target = path.join(migrateProject, linkedPath);
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(target)).toBe(projectCanonical);
    }

    const projectLock = path.join(migrateProject, "skills-lock.json");
    const projectLockVersion = fs.existsSync(projectLock)
      ? ((JSON.parse(fs.readFileSync(projectLock, "utf8")) as { version?: number }).version ?? 1)
      : 1;
    fs.writeFileSync(
      projectLock,
      JSON.stringify(
        {
          version: projectLockVersion,
          skills: {
            "demo-skill": {
              source: "fixture/repository",
              sourceType: "github",
              computedHash: "0".repeat(64),
            },
          },
        },
        null,
        2,
      ) + "\n",
    );

    use(migrateProject, old);
    const projectRefused = runtime(migrateProject);
    expect(projectRefused.status).not.toBe(0);
    expect(projectRefused.stderr).toContain("refusing unmanaged skill destination");
    revision(migrateProject, 1);
    expect(
      fs.lstatSync(path.join(migrateProject, ".claude/skills/demo-skill")).isSymbolicLink(),
    ).toBe(true);
    expect(fs.lstatSync(path.join(migrateProject, ".roo/skills/demo-skill")).isSymbolicLink()).toBe(
      true,
    );

    const projectInventoryFile = path.join(root, "state/skills/project-inventory.json");
    const projectInventoryRun = runtimeCommand(
      ["migration-inventory", projectLock, projectInventoryFile, migrateProject],
      root,
    );
    expect(projectInventoryRun.status, projectInventoryRun.stderr).toBe(0);
    const projectInventory = JSON.parse(
      fs.readFileSync(projectInventoryFile, "utf8"),
    ) as MigrationInventory;
    const realProject = fs.realpathSync(migrateProject);
    expect(projectInventory.schema).toBe(1);
    expect(projectInventory.scope).toEqual({ global: false, root: realProject });
    expect(projectInventory.errors).toEqual([]);
    expect(projectInventory.missing).toEqual([]);
    const projectSkill = projectInventory.skills["demo-skill"];
    expect(projectSkill).toBeDefined();
    expect(projectSkill?.repository).toBe("fixture/repository");
    expect(projectSkill?.skill_path).toBe("nested/different-folder/SKILL.md");
    expect(projectSkill?.tree).toBe(oldTree);
    expect(projectSkill?.legacy_tree).toBeUndefined();
    expect(projectSkill?.commit).toBe(old);
    expect(projectSkill?.agents).toEqual(["codex", "claude-code", "roo"]);
    expect(
      projectSkill?.targets[path.join(realProject, ".agents/skills/demo-skill")],
    ).toBeDefined();
    expect(projectSkill?.targets[path.join(realProject, ".claude/skills/demo-skill")]?.kind).toBe(
      "link",
    );
    expect(projectSkill?.targets[path.join(realProject, ".roo/skills/demo-skill")]?.kind).toBe(
      "link",
    );

    const projectAdopt = runtimeCommand(["adopt", projectInventoryFile], root);
    expect(projectAdopt.status, projectAdopt.stderr).toBe(0);

    reconcile(migrateProject);
    revision(migrateProject, 1);
    for (const linkedPath of [".claude/skills/demo-skill", ".roo/skills/demo-skill"]) {
      const target = path.join(migrateProject, linkedPath);
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(target)).toBe(
        fs.realpathSync(path.join(migrateProject, ".agents/skills/demo-skill")),
      );
    }

    // Upgrade project to Revision 2 and verify across agents.
    use(migrateProject, newer);
    reconcile(migrateProject);
    revision(migrateProject, 2);
    for (const linkedPath of [".claude/skills/demo-skill", ".roo/skills/demo-skill"]) {
      const target = path.join(migrateProject, linkedPath);
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(target, "SKILL.md"), "utf8").trimEnd()).toContain(
        "Revision 2",
      );
    }

    // Remove project skill and verify all targets are removed cleanly.
    command(["unuse", "--path", "./mise.toml", tool], migrateProject);
    reconcile(migrateProject);
    for (const target of [
      ".agents/skills/demo-skill",
      ".claude/skills/demo-skill",
      ".roo/skills/demo-skill",
    ])
      expect(pathExists(path.join(migrateProject, target))).toBe(false);
  } finally {
    fixture.cleanup();
  }
}, 120000);

test("one locked bundle reconciles siblings, exclusions, conflicts and removals", () => {
  const f = createFixture(["project-bundle/.claude"]);
  const cwd = f.project("bundle");
  const config = path.join(cwd, "mise.toml");
  const tool = "skills:fixture/repository/pstack";
  const write = (options = "", extra = "") =>
    fs.writeFileSync(
      config,
      `[tools]\n"${tool}" = { version = "latest", bundle = true${options} }\n${extra}`,
    );
  const member = (name: string, body: string) => {
    const dir = path.join(f.repository, "pstack/skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: Fixture\n---\n${body}\n`,
    );
  };
  const file = (name: string) => path.join(cwd, ".agents/skills", name, "SKILL.md");
  try {
    member("alpha", "../beta/SKILL.md");
    member("beta", "first");
    member("demo-skill", "conflict");
    f.commit(1);
    write("", `"skills:fixture/repository/nested/different-folder" = "latest"\n`);
    f.command(["install"], cwd);
    expect(f.runtime(cwd).stderr).toContain("multiple skills declare the name demo-skill");
    expect(pathExists(file("alpha"))).toBe(false);
    write(', exclude = "demo-skill"');
    f.reconcile(cwd);
    expect(fs.readFileSync(file("alpha"), "utf8")).toContain("../beta/SKILL.md");
    expect(fs.realpathSync(path.join(cwd, ".claude/skills/beta"))).toBe(
      fs.realpathSync(path.dirname(file("beta"))),
    );
    expect(pathExists(file("demo-skill"))).toBe(false);
    expect(fs.readFileSync(path.join(cwd, "mise.lock"), "utf8")).toContain(tool);
    fs.rmSync(path.join(f.repository, "pstack/skills/alpha"), { recursive: true });
    member("beta", "second");
    member("gamma", "new");
    f.commit(2);
    f.command(["upgrade", tool], cwd);
    // Make the final member fail capture after the first two changes succeeded.
    const records = JSON.parse(
      f.command(["ls", "--current", "--json", tool], cwd),
    ) as NativeToolRecord[];
    const payload = path.join(
      records[0]?.install_path ?? "",
      "source/pstack/skills/gamma/SKILL.md",
    );
    const original = fs.readFileSync(payload);
    fs.appendFileSync(payload, "changed");
    expect(f.runtime(cwd).stderr).toContain("unexpected content for gamma");
    expect(pathExists(file("alpha"))).toBe(true);
    expect(fs.readFileSync(file("beta"), "utf8")).toContain("first");
    expect(pathExists(file("gamma"))).toBe(false);
    fs.writeFileSync(payload, original);
    f.reconcile(cwd);
    expect(pathExists(file("alpha"))).toBe(false);
    expect(fs.readFileSync(file("beta"), "utf8")).toContain("second");
    expect(pathExists(file("gamma"))).toBe(true);
    fs.writeFileSync(config, "[tools]\n");
    fs.appendFileSync(file("gamma"), "local");
    expect(f.runtime(cwd).stderr).toContain("refusing modified");
    expect(pathExists(file("beta"))).toBe(true);
    fs.copyFileSync(path.join(f.repository, "pstack/skills/gamma/SKILL.md"), file("gamma"));
    f.reconcile(cwd);
    expect(pathExists(file("beta"))).toBe(false);
    expect(pathExists(file("gamma"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 60000);
