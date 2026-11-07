# mise skills backend

Manage agent skills with `mise use`, `mise outdated`, `mise upgrade`, and `mise unuse`. Vercel Skills performs the installation and creates agent links; a Zsh prompt hook reconciles the saved mise configuration.

Based on [jdx/mise-backend-plugin-template](https://github.com/jdx/mise-backend-plugin-template). Requires mise 2026.10.23+, globally configured Bun 1.4.4+, Vercel Skills 1.7.6+, Git, jq, and Zsh on macOS arm64 or Ubuntu amd64.

## Local setup

- Install the runtime and manager: `mise use --global bun@1.4.4 npm:skills@1.7.6`.
- Link this checkout: `mise plugins link skills ~/github.com/shipworthyai/mise-backend-plugin-skills`.
- Initialize the global native lockfile after declaring skills: `mise lock --global`.

Register the backend and install event hook once in global mise configuration:

```toml
[plugins]
"vfox-backend:skills" = "~/github.com/shipworthyai/mise-backend-plugin-skills"

[tools]
"skills:vercel-labs/agent-skills/vercel-react-best-practices" = "latest"

[hooks]
postinstall = 'sh "$HOME/github.com/shipworthyai/mise-backend-plugin-skills/shell/postinstall.sh"'
```

Source `~/github.com/shipworthyai/mise-backend-plugin-skills/shell/activate.zsh` once after `mise activate zsh`. Lottfiles declares this through one native mise dotfile block. Each skill needs only its `[tools]` entry.

## Commands

- Add a project skill: `mise use 'skills:vercel-labs/agent-skills/vercel-react-best-practices@latest'`.
- Pin a commit: `mise use 'skills:vercel-labs/agent-skills/vercel-react-best-practices@<commit>'`.
- Check updates: `mise outdated`.
- Upgrade one skill: `mise upgrade skills:vercel-labs/agent-skills/vercel-react-best-practices`.
- Advance a pin and retain an exact version: `mise upgrade --bump --pin skills:vercel-labs/agent-skills/vercel-react-best-practices`.
- Upgrade all configured tools, including skills: `mise upgrade`.
- Select only outdated skills from the native menu: `mise upgrade --interactive` (filter for `skills:` and select the desired entries).
- Remove a project skill: `mise unuse skills:vercel-labs/agent-skills/vercel-react-best-practices`.

Use `--global` for global use, upgrade, or outdated operations. Remove a global skill from the file that owns it, for example `mise unuse --path ~/.config/mise/conf.d/skills/mise.toml skills:vercel-labs/agent-skills/vercel-react-best-practices`.

## When changes take effect

The backend prepares an immutable source revision in mise's cache. Native `postinstall` records the requested tools, including versions already installed. It runs before mise writes configuration, so it does not publish live skills.

Before the next interactive prompt, the shell hook resolves the committed global configuration and current project's configuration independently. It invokes Vercel Skills against prepared local files. Cached rollback, reuse in another project, and removal all use this same path. Unchanged prompts launch no mise, Bun, or Skills process.

The fast path batches filesystem metadata checks through Zsh's built-in `zstat` and reuses reconciliation when moving within the same configuration context. Config and lock changes use nanosecond change times, with content checks on coarse filesystems. Prompt checks cover installation/link identities and `SKILL.md`; complete auxiliary-file content checks run during reconciliation and before changes. Cold reconciliation overlaps independent native mise queries while retaining per-scope locks.

An initial change-time/inode guard caches directory listings and configuration discovery. Unchanged prompts only check that read-set; the detailed snapshot runs when a guarded file or directory changes. Existing empty namespaces and module directories are included so adding a declaration later remains visible. A validation pass verifies a stable read-set before enabling the fast path, preventing changes during cache initialization from being lost. The `chpwd` hook only invalidates this cache; reconciliation still runs synchronously at `precmd`.

Headless commands and command chains do not display a prompt. Their agent-visible changes wait until reconciliation of the affected scope. For example, `mise unuse ... && claude` can start Claude before removal. No daemon runs, and no public companion executable is installed.

Ownership records and recoverable transactions live under the mise state directory's `skills/` subdirectory, outside the source repository and disposable version cache. A failed or interrupted manager operation restores its previous files and ownership state, then retries on a later prompt. Foreign files, modified managed content, symlinked parents, and unapproved existing installations are rejected rather than overwritten.

Vercel's agent-filtered removal can leave the shared payload behind when another universal agent, such as Cursor, is detected. After Vercel removes the owned agent links, the adapter deletes only the verified owned payload and asks Vercel to clean its remaining lock entry. Both steps share the recovery transaction; the agent filter stays limited to the owned agents so unrelated agent files are preserved.

## Revisions and options

The identifier is `skills:owner/repo/skill-name`; the declared frontmatter name resolves the actual skill directory. Explicit relative directory selectors also work. Versions use `<YYYY-MM-DD-HH-MM-SS>.g<6-character-hash>`, for example `2026-11-06-13-50-32.g6eb6c7`. The date and time are the commit's UTC committer timestamp. The full SHA and directory tree hash remain in the installation's provenance. Unrelated repository commits do not create skill updates, and the full timestamp supplies mise's minimum-release-age policy.

The backend returns revisions in mainline order. Mise compares version strings for `outdated` and `upgrade`, so same-second commits use the hash as a tie-breaker and backward-dated commits may be skipped. Select the newest mainline revision explicitly with `mise use 'skills:owner/repo/skill@latest'` in those cases. Full commit pins remain available. Older ancestry-based versions remain installable for existing pins and lockfiles.

Keep `latest` in TOML and use mise's native lockfile to retain the selected revision. The Skills CLI's lockfile is runtime installation metadata, not the version authority. Never symlink that mutable runtime file into the configuration repository.

```toml
[tools]
"skills:vercel-labs/agent-skills/vercel-react-best-practices" = { version = "latest", cli = "vercel-labs/skills", agents = "codex,claude-code,grok" }
```

`cli` defaults to `vercel-labs/skills`. The adapter registry currently ships that implementation; unsupported manager identifiers fail clearly. Additional managers can implement the same internal adapter interface without changing tool identifiers.

Default agent targets are the universal Codex directory plus existing Claude Code and Grok configuration roots, preserving the lottfiles setup. Explicit agent targets are checked against the adapter's destination registry before invoking the manager. Registered additional targets include Cursor, OpenCode, Pi, Gemini CLI, GitHub Copilot, Amp, Cline, Roo Code, Kilo Code, Windsurf, Goose, and OpenHands. The registry supplies ownership checks; Vercel Skills creates and removes the links.

`repository_url` optionally selects an alternate Git transport, including a local repository. Configure it in TOML before resolution. Git credentials and URL rewrites use standard Git configuration.

## Development

- Install the repository tools: `mise install`.
- Install development dependencies: `bun install --frozen-lockfile`.
- Check strict TypeScript types: `bun run typecheck`.
- Run read-only checks: `mise run check`.
- Apply supported repairs: `mise run fix`.
- Run isolated Git, mise, Skills, and Zsh integration coverage: `mise run test`.
- Install read-only Git hooks: `mise exec -- hk install --mise`.

Lua targets 5.1 through hk's Selene and StyLua builtins. The lightweight Selene distribution uses the vendored upstream Lua 5.1 standard library; its license accompanies it. The TypeScript entrypoint runs directly on Bun, using its built-in YAML and TOML parsers. There are no runtime npm dependencies or generated JavaScript bundles. CI uses a fresh pinned Ubuntu 26.04 container, without host home/source mounts.
