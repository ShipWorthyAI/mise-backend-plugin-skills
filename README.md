# mise skills backend

Manage agent skills with `mise use`, `mise outdated`, `mise upgrade`, and `mise unuse`. Vercel Skills performs the installation and creates agent links; a Zsh prompt hook reconciles the saved mise configuration.

Based on [jdx/mise-backend-plugin-template](https://github.com/jdx/mise-backend-plugin-template).

## Prerequisites

- [mise](https://mise.jdx.dev/) 2026.10.23+
- Bun 1.4.4+ configured in mise's global configuration
- Vercel Skills (`npm:skills`) 1.7.6+ configured in mise's global configuration
- Git
- Zsh on macOS arm64 or Ubuntu amd64

`bun` and `npm:skills` must be configured in mise's global configuration (not only available on `PATH`), because the backend resolves both runtimes through `mise ls --global`.

## Installation

### 1. Install Bun and Vercel Skills globally

```sh
mise use --global bun@1.4.4 npm:skills@1.7.6
```

### 2. Install the backend plugin

Install the plugin explicitly as `vfox-backend:skills` (passing only the URL would infer `backend-plugin-skills` instead of `skills`):

```sh
mise plugins install vfox-backend:skills 'https://github.com/ShipWorthyAI/mise-backend-plugin-skills#v0.1.0'
```

### 3. Register the backend, lockfile, and `postinstall` hook

Add the plugin, lockfile setting, desired skills, and guarded `postinstall` hook to global mise configuration (`~/.config/mise/config.toml`). Each skill needs only its `[tools]` entry:

```toml
[settings]
lockfile = true

[plugins]
"vfox-backend:skills" = "https://github.com/ShipWorthyAI/mise-backend-plugin-skills#v0.1.0"

[tools]
"skills:vercel-labs/agent-skills/vercel-react-best-practices" = "latest"

[hooks]
postinstall = 'script="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/plugins/skills/shell/postinstall.sh"; [ -f "$script" ] && sh "$script"'
```

### 4. Source the Zsh activation hook

Add the guarded hook once after `eval "$(mise activate zsh)"` in `~/.zshrc` so fresh machines do not fail before the plugin is installed:

```zsh
_mise_skills_activate="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/plugins/skills/shell/activate.zsh"
[[ -f "$_mise_skills_activate" ]] && source "$_mise_skills_activate"
unset _mise_skills_activate
```

### 5. Initialize the global lockfile

After declaring skills, generate the global native lockfile:

```sh
mise lock --global
```

## Commands

- Add a project skill: `mise use 'skills:vercel-labs/agent-skills/vercel-react-best-practices@latest'`.
- Pin a commit: `mise use 'skills:vercel-labs/agent-skills/vercel-react-best-practices@<commit>'`.
- Check updates: `mise outdated`.
- Upgrade one skill: `mise upgrade skills:vercel-labs/agent-skills/vercel-react-best-practices`.
- Advance a pin and retain an exact version: `mise upgrade --bump --pin skills:vercel-labs/agent-skills/vercel-react-best-practices`.
- Upgrade all configured tools, including skills: `mise upgrade`.
- Select only outdated skills from the native menu: `mise upgrade --interactive` (filter for `skills:` and select the desired entries).
- Remove a project skill: `mise unuse skills:vercel-labs/agent-skills/vercel-react-best-practices`.

Use `--global` for global `use`, `upgrade`, or `outdated` operations. Remove a global skill from the file that owns it, for example `mise unuse --path ~/.config/mise/config.toml skills:vercel-labs/agent-skills/vercel-react-best-practices` (or the corresponding file under `~/.config/mise/conf.d/` when using split configuration files).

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

Default agent targets are universal `.agents/skills` (via Codex) plus all registered linked agents whose configuration root exists (`claude-code`, `grok`, `roo`, `windsurf`, `goose`, and `openhands`). Explicit `agents` (a comma-separated string or array) are checked against the adapter's destination registry before invoking the manager and support all registered universal (`codex`, `cursor`, `opencode`, `pi`, `gemini-cli`, `github-copilot`, `amp`, `cline`, `kilo`) and linked (`claude-code`, `grok`, `roo`, `windsurf`, `goose`, `openhands`) targets. The registry supplies ownership checks; Vercel Skills creates and removes the links.

`repository_url` optionally selects an alternate Git transport, including a local repository. Configure it in TOML before resolution. Git credentials and URL rewrites use standard Git configuration.

## Migrating from Vercel Skills

Ordinary reconciliation intentionally refuses unmanaged existing destinations (`refusing unmanaged skill destination`) rather than overwriting them. Existing Vercel Skills installations — both global (`~/.agents/.skill-lock.json` or `$XDG_STATE_HOME/skills/.skill-lock.json`) and project (`skills-lock.json`) — can be verified against upstream GitHub trees and adopted into mise state:

1. Pause prompt reconciliation during cutover:

   ```sh
   skills_state="${MISE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mise}/skills"
   mkdir -p "$skills_state"
   touch "$skills_state/migration-in-progress"
   ```

2. Generate and verify a migration inventory against upstream GitHub trees (ensure the Skills lockfile is a regular file, not a symlink):

   ```sh
   plugin_root="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/plugins/skills"
   bun_bin="$(mise --cd / where bun)/bin/bun"
   ```

   For global scope:

   ```sh
   legacy_lock="${XDG_STATE_HOME:+$XDG_STATE_HOME/skills/.skill-lock.json}"
   : "${legacy_lock:=$HOME/.agents/.skill-lock.json}"
   "$bun_bin" --no-env-file --no-install "$plugin_root/src/runtime.ts" migration-inventory \
     "$legacy_lock" \
     "$skills_state/migration-inventory.json"
   ```

   For project scope (run from the project root):

   ```sh
   "$bun_bin" --no-env-file --no-install "$plugin_root/src/runtime.ts" migration-inventory \
     ./skills-lock.json \
     "$skills_state/project-inventory.json" \
     "$PWD"
   ```

3. Declare the verified skills in global or project `mise.toml`, then prepare and lock them:

   ```sh
   mise install
   mise lock # or: mise lock --global
   ```

4. Adopt verified ownership into mise skills state (the same `adopt` command works for both global and project inventories because the inventory records its scope):

   ```sh
   "$bun_bin" --no-env-file --no-install "$plugin_root/src/runtime.ts" adopt \
     "$skills_state/migration-inventory.json"
   ```

   Replace the inventory path with `"$skills_state/project-inventory.json"` when adopting a project scope.

5. Remove the sentinel, then let the next interactive prompt reconcile and transition the adopted skills cleanly under mise management:

   ```sh
   rm -f "$skills_state/migration-in-progress"
   ```

Modified files, foreign symlinks, or unsupported non-GitHub legacy sources fail verification clearly and are never overwritten.

## Limitations and safety notes

- Prompt reconciliation currently supports Zsh on macOS and Linux. Bash, Fish, and Windows shell hooks are not yet supported.
- Safety checks intentionally reject symlinked parent agent directories (for example, `~/.claude` or `~/.agents` managed as symlinks by GNU Stow, chezmoi, or Home Manager) and agent configuration paths redirected outside `$HOME` via `CLAUDE_CONFIG_DIR`, `GROK_HOME`, or `XDG_CONFIG_HOME`.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for local plugin linking, test commands, and contribution guidelines.

Lua hooks target Lua 5.1 through `hk`'s Selene and StyLua builtins. The TypeScript runtime runs directly on Bun using its built-in YAML and TOML parsers, with no runtime npm dependencies or generated JavaScript bundles. CI runs checks and isolated integration tests on both Ubuntu amd64 and macOS arm64.

## License

MIT License ([LICENSE](LICENSE)). The vendored Lua 5.1 standard library definition ([lua51.yml](lua51.yml)) is licensed under MPL-2.0 ([THIRD-PARTY-LICENSES.selene.txt](THIRD-PARTY-LICENSES.selene.txt)).
