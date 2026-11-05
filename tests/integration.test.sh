#!/usr/bin/env bash
set -euo pipefail

plugin_root=$(cd "$(dirname "$0")/.." && pwd)
mise_binary=$(command -v mise)
node_install=$(mise --cd / ls --global --current --json node | jq -er 'map(select(.installed))[0].install_path')
skills_install=$(mise --cd / ls --global --current --json npm:skills | jq -er 'map(select(.installed))[0].install_path')
fixture_root=$(mktemp -d)
trap 'find "$fixture_root" -depth -delete' EXIT
mkdir -p "$fixture_root"/{config,home/.codex,home/.claude,home/.grok,repository,project-a/.claude,project-b/.claude,project-c/.claude,bin}
export MISE_CONFIG_DIR="$fixture_root/config" MISE_GLOBAL_CONFIG_FILE="$fixture_root/config/config.toml"
export MISE_DATA_DIR="$fixture_root/data" MISE_CACHE_DIR="$fixture_root/cache" MISE_STATE_DIR="$fixture_root/state"
export MISE_SYSTEM_CONFIG_FILE="$fixture_root/system.toml" MISE_SYSTEM_CONFIG_DIR="$fixture_root/system"
export XDG_CONFIG_HOME="$fixture_root/xdg-config" XDG_STATE_HOME="$fixture_root/xdg-state"
export MISE_TRUSTED_CONFIG_PATHS="$fixture_root" MISE_YES=1 MISE_USE_VERSIONS_HOST=0
export MISE_SKILLS_FIXTURE_HOME="$fixture_root/home" NODE_OPTIONS="--import=$plugin_root/tests/home.mjs"
export DISABLE_TELEMETRY=1 DO_NOT_TRACK=1
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.$fixture_root/repository.insteadOf" GIT_CONFIG_VALUE_0=https://github.com/fixture/repository.git
unset MISE_ENV MISE_GLOBAL_CONFIG_ROOT CLAUDE_CONFIG_DIR GROK_HOME __MISE_SESSION __MISE_DIFF
: >"$MISE_SYSTEM_CONFIG_FILE"
cat >"$fixture_root/bin/mise" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> '$fixture_root/mise-calls'
exec '$mise_binary' "\$@"
EOF
chmod +x "$fixture_root/bin/mise"
export PATH="$fixture_root/bin:$PATH"
cat >"$MISE_GLOBAL_CONFIG_FILE" <<EOF
[settings]
experimental = true
lockfile = true
# The fixture changes its local source repeatedly within one second.
fetch_remote_versions_cache = "0s"
[plugins]
"vfox-backend:skills" = "$plugin_root"
[tools]
node = "path:$node_install"
"npm:skills" = "path:$skills_install"
[hooks]
postinstall = "sh '$plugin_root/shell/postinstall.sh'"
EOF
git init -q -b main "$fixture_root/repository"
mkdir -p "$fixture_root/repository/nested/different-folder"
commit_skill() {
	printf -- '---\nname: demo-skill\ndescription: A real Skills integration fixture\n---\nRevision %s\n' "$1" >"$fixture_root/repository/nested/different-folder/SKILL.md"
	git -C "$fixture_root/repository" add .
	GIT_AUTHOR_DATE='2026-10-01T12:00:00Z' GIT_COMMITTER_DATE='2026-10-01T12:00:00Z' git -C "$fixture_root/repository" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm "revision $1"
	git -C "$fixture_root/repository" rev-parse HEAD
}
tool=skills:fixture/repository/demo-skill
old_commit=$(commit_skill 1)
use_skill() { mise use --path "$1/mise.toml" "$tool@$2"; }
reconcile() { "$node_install/bin/node" "$plugin_root/lib/runtime.mjs" reconcile "$1" >"$fixture_root/watches"; }
assert_revision() { test "$(tail -1 "$1/.agents/skills/demo-skill/SKILL.md")" = "Revision $2"; }

cd "$fixture_root/project-a"
use_skill "$PWD" "$old_commit"
test ! -e .agents/skills/demo-skill
test -n "$(find "$MISE_STATE_DIR/skills/pending" -type f -print -quit)"
reconcile "$PWD"
assert_revision "$PWD" 1
test -L .claude/skills/demo-skill

cd "$fixture_root/project-b"
use_skill "$PWD" "$old_commit"
test ! -e .agents/skills/demo-skill
reconcile "$PWD"
assert_revision "$PWD" 1

new_commit=$(commit_skill 2)
mise use --path ./mise.toml --tool-option agents=codex,grok "$tool@$old_commit"
reconcile "$PWD"
test -L .grok/skills/demo-skill
test ! -e .claude/skills/demo-skill
assert_revision "$fixture_root/project-a" 1
cd "$fixture_root/project-a"
use_skill "$PWD" "$new_commit"
reconcile "$PWD"
assert_revision "$PWD" 2
use_skill "$PWD" "$old_commit"
reconcile "$PWD"
assert_revision "$PWD" 1
assert_revision "$fixture_root/project-b" 1

mise use --global "$tool@$new_commit"
reconcile "$PWD"
assert_revision "$fixture_root/home" 2
assert_revision "$PWD" 1
mise unuse --path ./mise.toml "$tool"
assert_revision "$PWD" 1
zsh -dfc 'source "$1/shell/activate.zsh"; _mise_skills_precmd; before=$(wc -l < "$2/mise-calls"); _mise_skills_precmd; after=$(wc -l < "$2/mise-calls"); [[ $before == $after ]]' -- "$plugin_root" "$fixture_root"
test ! -e .agents/skills/demo-skill
test ! -e .claude/skills/demo-skill
assert_revision "$fixture_root/project-b" 1
assert_revision "$fixture_root/home" 2

cd "$fixture_root/project-b"
use_skill "$PWD" "$new_commit"
reconcile "$PWD"
mise unuse --global "$tool"
assert_revision "$fixture_root/home" 2
reconcile "$PWD"
test ! -e "$fixture_root/home/.agents/skills/demo-skill"
test ! -e "$fixture_root/home/.claude/skills/demo-skill"
assert_revision "$PWD" 2

cd "$fixture_root/project-c"
use_skill "$PWD" latest
mise lock "$tool"
reconcile "$PWD"
assert_revision "$PWD" 2
commit_skill 3 >/dev/null
mise outdated --no-global --json "$tool" >"$fixture_root/outdated.json"
jq -e --arg tool "$tool" 'has($tool)' "$fixture_root/outdated.json" >/dev/null
assert_revision "$PWD" 2
mise use --dry-run --path ./mise.toml "$tool@$old_commit"
assert_revision "$PWD" 2
mise upgrade --no-global "$tool"
assert_revision "$PWD" 2
reconcile "$PWD"
assert_revision "$PWD" 3

# A manager that partially changes a file then exits must be rolled back.
mkdir -p "$fixture_root/failing-manager/bin"
cat >"$fixture_root/failing-manager/bin/skills" <<'EOF'
import fs from 'node:fs';
fs.writeFileSync('.agents/skills/demo-skill/SKILL.md', 'partial failed install');
throw new Error('deliberate manager failure');
EOF
cp "$MISE_GLOBAL_CONFIG_FILE" "$fixture_root/global-before-failure.toml"
sed "s|path:$skills_install|path:$fixture_root/failing-manager|" "$fixture_root/global-before-failure.toml" >"$MISE_GLOBAL_CONFIG_FILE"
use_skill "$PWD" "$old_commit"
if reconcile "$PWD" 2>"$fixture_root/manager-error"; then
	echo 'manager failure was not reported' >&2
	exit 1
fi
assert_revision "$PWD" 3
cp "$fixture_root/global-before-failure.toml" "$MISE_GLOBAL_CONFIG_FILE"
reconcile "$PWD"
assert_revision "$PWD" 1
use_skill "$PWD" latest
reconcile "$PWD"
assert_revision "$PWD" 3

# Foreign links and unmanaged skills must survive a rejected reconciliation.
mkdir -p "$fixture_root/foreign"
printf 'foreign\n' >"$fixture_root/foreign/marker"
saved_link=$(readlink .claude/skills/demo-skill)
rm .claude/skills/demo-skill
ln -s "$fixture_root/foreign" .claude/skills/demo-skill
if reconcile "$PWD" 2>"$fixture_root/foreign-error"; then
	echo 'foreign link was accepted' >&2
	exit 1
fi
test -f "$fixture_root/foreign/marker"
assert_revision "$PWD" 3
rm .claude/skills/demo-skill
ln -s "$saved_link" .claude/skills/demo-skill
reconcile "$PWD"

mkdir -p "$fixture_root/project-d/.agents/skills/demo-skill"
cp .agents/skills/demo-skill/SKILL.md "$fixture_root/project-d/.agents/skills/demo-skill/SKILL.md"
cd "$fixture_root/project-d"
use_skill "$PWD" "$new_commit"
if reconcile "$PWD" 2>"$fixture_root/unmanaged-error"; then
	echo 'unmanaged skill was adopted' >&2
	exit 1
fi
assert_revision "$PWD" 3

# Simultaneous shells serialize their ownership records and remain idempotent.
cd "$fixture_root/project-c"
reconcile "$PWD" &
first_pid=$!
reconcile "$PWD" &
second_pid=$!
wait "$first_pid"
wait "$second_pid"
assert_revision "$PWD" 3
printf 'PASS: real mise/Skills cached selection, project scopes, prompt removal, upgrade, conflicts, concurrency\n'
