# Source once after `mise activate zsh`. All entrypoints remain internal.
typeset -g _MISE_SKILLS_PLUGIN_ROOT=${${(%):-%N}:A:h:h}
typeset -ga _MISE_SKILLS_WATCHES
typeset -g _MISE_SKILLS_LAST_CWD _MISE_SKILLS_LAST_ENV _MISE_SKILLS_SNAPSHOT

_mise_skills_snapshot() {
	emulate -L zsh
	local watch kind file content entry
	local -a entries
	local -A entry_stat
	REPLY=''
	for watch in "${_MISE_SKILLS_WATCHES[@]}"; do
		kind=${watch%%$'\t'*}
		file=${watch#*$'\t'}
		content=''
		if [[ $kind == F && -f $file ]]; then
			content=$(<"$file")
		elif [[ $kind == D && -d $file ]]; then
			entries=("$file"/*(ND))
			for entry in "${entries[@]}"; do
				content+="${#entry}:$entry"
				if zstat -L -H entry_stat -- "$entry" 2>/dev/null; then
					content+="${entry_stat[inode]}:${entry_stat[mtime]}:${entry_stat[ctime]}:${entry_stat[size]}:${entry_stat[mode]}"
				fi
			done
		fi
		REPLY+="${#watch}:$watch${#content}:$content"
	done
}

_mise_skills_precmd() {
	emulate -L zsh
	local REPLY output bun_install
	local skills_state=${MISE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mise}/skills
	[[ ! -e "$skills_state/migration-in-progress" ]] || return 0
	local current_env="${MISE_ENV-}|${XDG_STATE_HOME-}|${MISE_STATE_DIR-}|${MISE_CONFIG_DIR-}"
	_mise_skills_snapshot
	if [[ $_MISE_SKILLS_LAST_CWD == "$PWD" && $_MISE_SKILLS_LAST_ENV == "$current_env" && $_MISE_SKILLS_SNAPSHOT == "$REPLY" ]]; then
		return 0
	fi
	(($+commands[mise] && $+commands[jq])) || return 0
	bun_install=$(MISE_NO_HOOKS=1 MISE_OFFLINE=1 mise --quiet --cd / ls --global --current --json bun | jq -er 'map(select(.installed))[0].install_path') || {
		print -u2 -- 'mise skills: no globally installed Bun runtime; run mise install bun'
		return 0
	}
	output=$("$bun_install/bin/bun" --no-env-file --no-install "$_MISE_SKILLS_PLUGIN_ROOT/src/runtime.ts" reconcile "$PWD") || return 0
	_MISE_SKILLS_WATCHES=("${(@f)output}")
	_mise_skills_snapshot
	_MISE_SKILLS_SNAPSHOT=$REPLY
	_MISE_SKILLS_LAST_CWD=$PWD
	_MISE_SKILLS_LAST_ENV=$current_env
}

autoload -Uz add-zsh-hook
zmodload zsh/stat
add-zsh-hook -d precmd _mise_skills_precmd 2>/dev/null
add-zsh-hook precmd _mise_skills_precmd
