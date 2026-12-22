# mise skills backend

Manage AI agent skills with native `mise` commands (`use`, `outdated`, `upgrade`, `lock`, `unuse`). [Vercel Skills](https://github.com/vercel-labs/skills) handles skill installation and agent links; a lightweight Zsh prompt hook reconciles saved `mise` config automatically.

Based on [jdx/mise-backend-plugin-template](https://github.com/jdx/mise-backend-plugin-template).

## Requirements

- [mise](https://mise.jdx.dev/) 2026.10.23+
- Bun 1.4.5+ and Vercel Skills (`npm:skills`) 1.7.6+ in mise's **global** config (resolved via `mise ls --global`, not `PATH`)
- Git and Zsh (macOS arm64 or Ubuntu amd64)

## Quick Start

1. Install global runtimes and the backend plugin (signed via [Packslip](https://packslip.dev/)):

   ```sh
   mise use --global bun@1.4.5 npm:skills@1.7.6
   mise plugins install vfox-backend:skills 'packslip:ShipWorthyAI/mise-backend-plugin-skills#0.1.2'
   ```

2. Add the backend, lockfile setting, skills, and `postinstall` hook to `~/.config/mise/config.toml`:

   ```toml
   [settings]
   lockfile = true
   
   [plugins]
   "vfox-backend:skills" = "packslip:ShipWorthyAI/mise-backend-plugin-skills#0.1.2"
   
   [tools]
   "skills:vercel-labs/agent-skills/vercel-react-best-practices" = "latest"
   
   [hooks]
   postinstall = 'script="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/plugins/skills/shell/postinstall.sh"; [ -f "$script" ] && sh "$script"'
   ```

   _(Prefer a Git checkout instead? Use `"https://github.com/ShipWorthyAI/mise-backend-plugin-skills#v0.1.2"`.)_

3. Source the Zsh hook in `~/.zshrc` (after `eval "$(mise activate zsh)"`) and lock your global skills:

   ```zsh
   _mise_skills_activate="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/plugins/skills/shell/activate.zsh"
   [[ -f "$_mise_skills_activate" ]] && source "$_mise_skills_activate"
   unset _mise_skills_activate
   ```

   ```sh
   mise lock --global
   ```

## Usage

```sh
# Add or pin a skill in the current project (pass --global for global skills)
mise use 'skills:vercel-labs/agent-skills/vercel-react-best-practices@latest'
mise use 'skills:vercel-labs/agent-skills/vercel-react-best-practices@<commit>'

# Check and apply updates
mise outdated
mise upgrade skills:vercel-labs/agent-skills/vercel-react-best-practices
mise upgrade --bump --pin skills:vercel-labs/agent-skills/vercel-react-best-practices
mise upgrade --interactive

# Remove a skill (for global skills, pass --path to the owning config file)
mise unuse skills:vercel-labs/agent-skills/vercel-react-best-practices
```

## Configuration

Tool identifiers use `skills:owner/repo/skill-name` (matching the skill's `SKILL.md` frontmatter `name` or a relative directory path). Versions format as `<YYYY-MM-DD-HH-MM-SS>.g<6-char-sha>` using UTC committer timestamps; keep `"latest"` in TOML and let `mise.lock` pin the exact revision.

```toml
[tools]
"skills:vercel-labs/agent-skills/vercel-react-best-practices" = { version = "latest", agents = "codex,claude-code" }
```

| Option           | Default                | Description                                                                             |
| ---------------- | ---------------------- | --------------------------------------------------------------------------------------- |
| `agents`         | User allowlist, if set | Comma-separated string or array of target agents. Can narrow the user allowlist.        |
| `cli`            | `vercel-labs/skills`   | Skill manager adapter identifier                                                        |
| `repository_url` | GitHub HTTPS URL       | Alternate Git transport or local repository path (configured in TOML before resolution) |

### Global agent allowlist

Set `agents.include` once in the Skills CLI user file at `~/.config/skills/config.yaml` (or `$XDG_CONFIG_HOME/skills/config.yaml`). The backend also recognizes `config.yml` when `config.yaml` is absent.

```yaml
agents:
  include: [codex, claude-code, grok]
```

The backend uses these agents for global and project skills, including bundle members. It subtracts any `agents.exclude` entries and rejects an empty result or a per-skill request outside the list. The next prompt reconciles existing links for the active scopes. A project's Skills CLI config cannot expand the backend's selection.

Without `agents.include`, existing skills keep their saved agents and new skills default to Codex plus detected linked tools. Universal clients can read the same directory regardless of the selection.

**Supported agents:**

- **Universal (`.agents/skills`)**: `codex`, `cursor`, `opencode`, `pi`, `gemini-cli`, `github-copilot`, `amp`, `cline`, `kilo`
- **Linked (auto-detected when config root exists)**: `claude-code`, `grok`, `roo`, `windsurf`, `goose`, `openhands`

## Skill bundles

Use one mise tool for a plugin directory containing `skills/<name>/SKILL.md`. For example, add this to your project or global mise configuration to keep your existing `tdd` and `teach` skills alongside pstack.

```toml
[tools]
"skills:cursor/plugins/pstack" = { version = "latest", bundle = true, exclude = "tdd,teach" }
```

Run `mise install` and return to the Zsh prompt. Use `mise upgrade skills:cursor/plugins/pstack` to update the project bundle. Mise tracks changes under `pstack/skills/` with one lock entry. Each member keeps its folder name so sibling references such as `../other/SKILL.md` work. The frontmatter name must match the folder. Files outside the skills directory, including plugin agents, hooks and automations, are not installed.

Omit `exclude` to install every member. Exclusions are comma-separated names local to the declaring scope. A typo or a name that disappears upstream stops reconciliation until you update the list. Excluding a sibling can change which skill a relative reference loads. Duplicate names stop reconciliation before any changes. If a manager operation fails, all pending skill changes in that scope roll back together.

## How It Works

- **Persistent mirrors**: The backend keeps bare Git mirrors and their locks in `skills/repositories/` under the mise state directory. Only rebuildable indexes and refresh metadata live in the mise cache. On first use it copies a valid legacy mirror, leaving the old cache to expire normally. It validates replacements under the repository lock before swapping them in. Failed clones leave the old mirror in place.
- **Offline use**: With `MISE_OFFLINE=1`, the backend reads local revisions without fetching. A missing mirror or an object that was never downloaded requires an online retry. Cache pruning leaves installed skills and pins intact.
- **Cached revisions, prompt-time sync**: `mise` prepares immutable Git revisions. Before the next interactive prompt (`precmd`), the Zsh hook reconciles committed global and project configs via Vercel Skills. Headless chains (e.g. `mise unuse ... && claude`) wait until the next prompt.
- **Zero-cost idle prompts**: A Zsh `zstat` metadata guard caches directory and config state so unchanged prompts spawn no `mise`, Bun, or Skills processes.
- **Safe by default**: Ownership records and journaled rollback transactions live under mise's state dir (`skills/`). Failed manager runs roll back automatically. Unmanaged existing files, modified managed files, symlinked parent dirs (e.g. Stow, chezmoi, Home Manager), and agent paths outside `$HOME` are rejected rather than overwritten.
- **Shell & OS support**: Currently supports Zsh on macOS and Linux (no Bash, Fish, or Windows hook yet).

## Migrating from Vercel Skills

Ordinary reconciliation refuses existing unmanaged installations rather than overwriting them. See [docs/migration.md](docs/migration.md) for the step-by-step workflow to verify and adopt existing global (`.skill-lock.json`) or project (`skills-lock.json`) Vercel Skills installations.

## Development & Security

- Development setup, checks, and PR guidelines: [CONTRIBUTING.md](CONTRIBUTING.md)
- Reporting security vulnerabilities: [SECURITY.md](SECURITY.md)

## License

MIT ([LICENSE](LICENSE)). Vendored Lua 5.1 standard library ([lua51.yml](lua51.yml)) is licensed under MPL-2.0 ([THIRD-PARTY-LICENSES.selene.txt](THIRD-PARTY-LICENSES.selene.txt)).
