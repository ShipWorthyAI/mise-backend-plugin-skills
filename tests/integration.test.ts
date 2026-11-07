import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NativeToolRecord } from "../src/types.ts";

const pluginRoot = path.resolve(import.meta.dir, "..");
const decoder = new TextDecoder();

interface Result {
  status: number;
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

test("real mise and Skills preserve cached revisions, scopes, prompt removal, failures and retries", async () => {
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mise-skills-bun-"));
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
    MISE_SKILLS_FIXTURE_HOME: path.join(root, "home"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${repository}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/fixture/repository.git",
    PATH: `${path.join(root, "bin")}:${process.env.PATH || ""}`,
  };
  for (const key of [
    "MISE_ENV",
    "MISE_GLOBAL_CONFIG_ROOT",
    "CLAUDE_CONFIG_DIR",
    "GROK_HOME",
    "__MISE_SESSION",
    "__MISE_DIFF",
    "NODE_OPTIONS",
  ])
    delete env[key];
  const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const command = (args: string[], cwd: string): string =>
    successful([miseBinary, ...args], cwd, env);
  const prompt = (cwd: string, statements: string[]): string =>
    successful(
      [
        "zsh",
        "-dfc",
        [`source ${shellQuote(path.join(pluginRoot, "shell/activate.zsh"))}`, ...statements].join(
          "\n",
        ),
      ],
      cwd,
      env,
    );
  const runtime = (cwd: string): Result =>
    execute(
      [
        path.join(bunInstall, "bin/bun"),
        "--no-env-file --no-install",
        path.join(pluginRoot, "src/runtime.ts"),
        "reconcile",
        cwd,
      ],
      cwd,
      env,
    );
  const reconcile = (cwd: string): void => {
    const result = runtime(cwd);
    if (result.status) throw new Error(result.stderr || result.stdout);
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
    for (const directory of [
      "config",
      "home/.codex",
      "home/.claude",
      "home/.grok",
      "repository",
      "project-a/.claude",
      "project-a/ordinary/nested",
      "project-b/.claude",
      "project-c/.claude",
      "project-e/.claude",
      "project-f/.claude",
      "project-g/.claude",
      "bin",
      "bun-runtime/bin",
    ])
      fs.mkdirSync(path.join(root, directory), { recursive: true });
    fs.writeFileSync(path.join(root, "system.toml"), "");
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
    expect(isolatedHome).toBe(path.join(root, "home"));
    fs.writeFileSync(
      globalConfig,
      `[settings]\nexperimental = true\nlockfile = true\nfetch_remote_versions_cache = "0s"\n[plugins]\n"vfox-backend:skills" = ${JSON.stringify(pluginRoot)}\n[tools]\nbun = ${JSON.stringify(`path:${bunInstall}`)}\n"npm:skills" = ${JSON.stringify(`path:${cliRecord.install_path}`)}\n[hooks]\npostinstall = ${JSON.stringify(`sh ${shellQuote(path.join(pluginRoot, "shell/postinstall.sh"))}`)}\n`,
    );
    successful(["git", "init", "-q", "-b", "main"], repository, env);
    const old = commit(1);
    const a = project("a"),
      b = project("b"),
      c = project("c");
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
    revision(path.join(root, "home"), 2);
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
    revision(path.join(root, "home"), 2);
    use(b, newer);
    reconcile(b);
    const cursorSkill = path.join(root, "home/.cursor/skills/demo-skill");
    fs.mkdirSync(cursorSkill, { recursive: true });
    fs.writeFileSync(path.join(cursorSkill, "SKILL.md"), "Unmanaged Cursor skill");
    command(["unuse", "--global", tool], b);
    revision(path.join(root, "home"), 2);
    reconcile(b);
    expect(fs.existsSync(path.join(root, "home/.agents/skills/demo-skill"))).toBe(false);
    expect(fs.existsSync(path.join(root, "home/.claude/skills/demo-skill"))).toBe(false);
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
        `path:${cliRecord.install_path}`,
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
          "--no-env-file --no-install",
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
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120000);
