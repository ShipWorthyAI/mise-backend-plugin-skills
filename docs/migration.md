# Migrating from Vercel Skills

Ordinary reconciliation refuses unmanaged existing skill directories (`refusing unmanaged skill destination`) rather than overwriting them. Use the built-in migration commands to verify existing global (`.skill-lock.json`) or project (`skills-lock.json`) Vercel Skills installations against upstream GitHub trees and adopt them into mise ownership.

> Ensure the Skills lockfile is a regular file (not a symlink) before migrating. Modified files, foreign symlinks, and non-GitHub legacy sources fail verification and are never overwritten.

## 1. Pause prompt reconciliation

```sh
skills_state="${MISE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mise}/skills"
mkdir -p "$skills_state"
touch "$skills_state/migration-in-progress"
```

## 2. Generate and verify a migration inventory

```sh
plugin_root="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}/plugins/skills"
bun_bin="$(mise --cd / where bun)/bin/bun"
```

**Global scope:**

```sh
legacy_lock="${XDG_STATE_HOME:+$XDG_STATE_HOME/skills/.skill-lock.json}"
: "${legacy_lock:=$HOME/.agents/.skill-lock.json}"
"$bun_bin" --no-env-file --no-install "$plugin_root/src/runtime.ts" migration-inventory \
  "$legacy_lock" \
  "$skills_state/migration-inventory.json"
```

**Project scope** (run from the project root):

```sh
"$bun_bin" --no-env-file --no-install "$plugin_root/src/runtime.ts" migration-inventory \
  ./skills-lock.json \
  "$skills_state/project-inventory.json" \
  "$PWD"
```

## 3. Declare, install, and lock the verified skills

Add the verified skills to your global or project `mise.toml`, then prepare and lock them:

```sh
mise install
mise lock # or: mise lock --global
```

## 4. Adopt ownership into mise state

The `adopt` command reads the scope recorded in the inventory file, so the same command handles both global and project migrations:

```sh
"$bun_bin" --no-env-file --no-install "$plugin_root/src/runtime.ts" adopt \
  "$skills_state/migration-inventory.json"
```

Use `"$skills_state/project-inventory.json"` when adopting a project scope.

## 5. Resume prompt reconciliation

```sh
rm -f "$skills_state/migration-in-progress"
```

Your next interactive prompt reconciles the adopted skills cleanly under mise management.
