# Source once after `mise activate zsh`. All entrypoints remain internal.
typeset -g _MISE_SKILLS_PLUGIN_ROOT=${${(%):-%N}:A:h:h}
typeset -ga _MISE_SKILLS_WATCHES _MISE_SKILLS_SCOPE_ROOTS
typeset -ga _MISE_SKILLS_CONFIG_FILES _MISE_SKILLS_STAT_PATHS _MISE_SKILLS_CONTENT_DIRS _MISE_SKILLS_NAME_DIRS _MISE_SKILLS_JSON_DIRS _MISE_SKILLS_NAME_ROOTS
typeset -g _MISE_SKILLS_LAST_CWD _MISE_SKILLS_LAST_ENV _MISE_SKILLS_LAST_CONTEXT _MISE_SKILLS_SNAPSHOT _MISE_SKILLS_BUN

_mise_skills_context() {
	emulate -L zsh
	local cwd=${PWD:A} directory=${PWD:A} root policy
	local -a entries parts bases directories
	local -i custom=0
	[[ -n ${MISE_OVERRIDE_CONFIG_FILENAMES-}${MISE_DEFAULT_CONFIG_FILENAME-}${MISE_TOOL_VERSIONS_FILENAME-}${MISE_DEFAULT_TOOL_VERSIONS_FILENAME-}${MISE_OVERRIDE_TOOL_VERSIONS_FILENAMES-} ]] && custom=1
	while true; do
		directories+=("$directory")
		bases=("$directory/mise" "$directory/.mise" "$directory/.config/mise")
		entries=(
			"$directory"/(mise*.toml|.mise*.toml|.tool-versions)(N)
			"$directory"/.config/mise*.toml(N)
			"${(@)^bases}"/*.toml(N)
			"${(@)^bases}"/conf.d/*.toml(N)
			"${(@)^bases}"/conf.d/*/mise*.toml(N)
		)
		# Custom discovery names are uncommon; conservatively include all names
		# and the cwd rather than guessing mise's filename override syntax.
		if [[ -f $directory/.miserc.toml ]]; then
			custom=1
			policy=$(<"$directory/.miserc.toml")
			parts+=("${#policy}:$policy")
		fi
		parts+=("${entries[@]}")
		[[ $directory == / ]] && break
		directory=${directory:h}
	done
	if ((custom)); then
		parts+=("$cwd" "${(@)^directories}"/*(ND))
	fi
	# A previously owned project still needs removal after its config vanishes.
	for root in "${_MISE_SKILLS_SCOPE_ROOTS[@]}"; do
		[[ $cwd == "$root" || $cwd == "$root"/* ]] && parts+=("$root")
	done
	REPLY="${(pj:\0:)parts}"
}

_mise_skills_snapshot() {
	emulate -L zsh
	local content field
	local -a entries parts files roots config_files data changes
	local -i index
	if ((${#_MISE_SKILLS_CONTENT_DIRS})); then
		entries=("${(@)^_MISE_SKILLS_CONTENT_DIRS}"/*(ND))
	fi
	parts=("${entries[@]}")
	if ((${#_MISE_SKILLS_NAME_DIRS})); then
		parts+=("${(@)^_MISE_SKILLS_NAME_DIRS}"/*(ND))
	fi
	if ((${#_MISE_SKILLS_JSON_DIRS})); then
		# Scope locks and transaction/temp directories are transient, not new scopes.
		parts+=("${(@)^_MISE_SKILLS_JSON_DIRS}"/*.json(N))
	fi
	if ((${#_MISE_SKILLS_NAME_ROOTS})); then
		roots=("${(@)^_MISE_SKILLS_NAME_ROOTS}"(N))
		parts+=("${roots[@]}")
		if ((${#roots})); then
			zstat -L -A data +inode -- "${roots[@]}" 2>/dev/null || parts+=(missing)
			parts+=("${data[@]}")
		fi
	fi
	if ((${#_MISE_SKILLS_STAT_PATHS})); then
		files=("${(@)^_MISE_SKILLS_STAT_PATHS}"(N) "${entries[@]}")
	fi
	files=("${(@u)files}")
	parts+=("${files[@]}")
	if ((${#files})); then
		# Preserve payload/link metadata checks without formatting every entry.
		for field in inode mtime ctime size mode; do
			zstat -L -A data +$field -- "${files[@]}" 2>/dev/null || parts+=(missing)
			parts+=("${data[@]}")
		done
	fi
	if ((${#_MISE_SKILLS_CONFIG_FILES})); then
		config_files=("${(@)^_MISE_SKILLS_CONFIG_FILES}"(N-.))
	fi
	parts+=("${config_files[@]}")
	if ((${#config_files})); then
		# Change time cannot be restored with touch. Nanoseconds catch equal-size
		# edits within one second without rereading every configuration file.
		# Follow final-component config symlinks, unlike owned agent links above.
		zstat -A changes -F '%s.%N' +ctime -- "${config_files[@]}" 2>/dev/null || parts+=(missing)
		parts+=("${changes[@]}")
		zstat -A data +inode -- "${config_files[@]}" 2>/dev/null || parts+=(missing)
		parts+=("${data[@]}")
		for ((index = 1; index <= ${#config_files}; index++)); do
			# Retain content detection on filesystems without fractional ctime.
			if [[ ${changes[index]} == *.000000000 || ${changes[index]} != *.* || ${changes[index]} == *%* ]]; then
				content=$(<"${config_files[index]}")
				parts+=("${#content}:$content")
			fi
		done
	fi
	REPLY="${(pj:\0:)parts}"
}

_mise_skills_precmd() {
	emulate -L zsh
	local REPLY output bun_install context snapshot watch
	local skills_state=${MISE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mise}/skills
	[[ ! -e "$skills_state/migration-in-progress" ]] || return 0
	local current_env="${MISE_ENV-}|${XDG_STATE_HOME-}|${MISE_STATE_DIR-}|${MISE_CONFIG_DIR-}|${XDG_CONFIG_HOME-}|${MISE_GLOBAL_CONFIG_FILE-}|${MISE_GLOBAL_CONFIG_ROOT-}|${MISE_SYSTEM_CONFIG_FILE-}|${MISE_SYSTEM_CONFIG_DIR-}|${MISE_SYSTEM_DIR-}|${MISE_CONFIG_FILE-}|${MISE_OVERRIDE_CONFIG_FILENAMES-}|${MISE_DEFAULT_CONFIG_FILENAME-}|${MISE_TOOL_VERSIONS_FILENAME-}|${MISE_DEFAULT_TOOL_VERSIONS_FILENAME-}|${MISE_OVERRIDE_TOOL_VERSIONS_FILENAMES-}|${MISE_DATA_DIR-}|${MISE_CACHE_DIR-}|${CLAUDE_CONFIG_DIR-}|${GROK_HOME-}"
	_mise_skills_context
	context=$REPLY
	_mise_skills_snapshot
	snapshot=$REPLY
	if [[ $_MISE_SKILLS_LAST_ENV == "$current_env" && $_MISE_SKILLS_LAST_CONTEXT == "$context" && $_MISE_SKILLS_SNAPSHOT == "$snapshot" ]]; then
		_MISE_SKILLS_LAST_CWD=$PWD
		return 0
	fi
	(($+commands[mise] && $+commands[jq])) || return 0
	if [[ $_MISE_SKILLS_LAST_ENV != "$current_env" || $_MISE_SKILLS_SNAPSHOT != "$snapshot" || ! -x $_MISE_SKILLS_BUN ]]; then
		bun_install=$(MISE_NO_HOOKS=1 MISE_OFFLINE=1 mise --quiet --cd / ls --global --current --json bun | jq -er 'map(select(.installed))[0].install_path') || {
			print -u2 -- 'mise skills: no globally installed Bun runtime; run mise install bun'
			return 0
		}
		_MISE_SKILLS_BUN="$bun_install/bin/bun"
	fi
	output=$("$_MISE_SKILLS_BUN" --no-env-file --no-install "$_MISE_SKILLS_PLUGIN_ROOT/src/runtime.ts" reconcile "$PWD") || return 0
	_MISE_SKILLS_WATCHES=("${(@f)output}")
	_MISE_SKILLS_SCOPE_ROOTS=()
	_MISE_SKILLS_CONFIG_FILES=()
	_MISE_SKILLS_STAT_PATHS=()
	_MISE_SKILLS_CONTENT_DIRS=()
	_MISE_SKILLS_NAME_DIRS=()
	_MISE_SKILLS_JSON_DIRS=()
	_MISE_SKILLS_NAME_ROOTS=()
	for watch in "${_MISE_SKILLS_WATCHES[@]}"; do
		case ${watch%%$'\t'*} in
		F) _MISE_SKILLS_CONFIG_FILES+=("${watch#*$'\t'}") ;;
		D)
			_MISE_SKILLS_CONTENT_DIRS+=("${watch#*$'\t'}")
			_MISE_SKILLS_STAT_PATHS+=("${watch#*$'\t'}")
			;;
		N)
			_MISE_SKILLS_NAME_DIRS+=("${watch#*$'\t'}")
			_MISE_SKILLS_NAME_ROOTS+=("${watch#*$'\t'}")
			;;
		J)
			_MISE_SKILLS_JSON_DIRS+=("${watch#*$'\t'}")
			_MISE_SKILLS_NAME_ROOTS+=("${watch#*$'\t'}")
			;;
		L) _MISE_SKILLS_STAT_PATHS+=("${watch#*$'\t'}") ;;
		S) _MISE_SKILLS_SCOPE_ROOTS+=("${watch#*$'\t'}") ;;
		esac
	done
	_mise_skills_context
	_MISE_SKILLS_LAST_CONTEXT=$REPLY
	_mise_skills_snapshot
	_MISE_SKILLS_SNAPSHOT=$REPLY
	_MISE_SKILLS_LAST_CWD=$PWD
	_MISE_SKILLS_LAST_ENV=$current_env
}

autoload -Uz add-zsh-hook
zmodload zsh/stat
add-zsh-hook -d precmd _mise_skills_precmd 2>/dev/null
add-zsh-hook precmd _mise_skills_precmd
