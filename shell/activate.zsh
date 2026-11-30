# Source once after `mise activate zsh`. All entrypoints remain internal.
typeset -g _MISE_SKILLS_PLUGIN_ROOT=${${(%):-%N}:A:h:h}
typeset -ga _MISE_SKILLS_WATCHES _MISE_SKILLS_SCOPE_ROOTS
typeset -ga _MISE_SKILLS_CONFIG_FILES _MISE_SKILLS_STAT_PATHS _MISE_SKILLS_CONTENT_DIRS _MISE_SKILLS_NAME_DIRS _MISE_SKILLS_JSON_DIRS _MISE_SKILLS_NAME_ROOTS
typeset -ga _MISE_SKILLS_CONTEXT_DIRS _MISE_SKILLS_POLICY_FILES _MISE_SKILLS_GUARD_PATHS _MISE_SKILLS_GUARD_COARSE_FILES _MISE_SKILLS_GUARD_COARSE_DIRS _MISE_SKILLS_GUARD_TIMES
typeset -g _MISE_SKILLS_LAST_CWD _MISE_SKILLS_LAST_ENV _MISE_SKILLS_LAST_CONTEXT _MISE_SKILLS_SNAPSHOT _MISE_SKILLS_BUN
typeset -g _MISE_SKILLS_GUARD_SIGNATURE
typeset -gi _MISE_SKILLS_GUARD_READY=0 _MISE_SKILLS_CONTEXT_DIRTY=1

_mise_skills_chpwd() {
	_MISE_SKILLS_CONTEXT_DIRTY=1
}

_mise_skills_context() {
	emulate -L zsh
	local cwd=${PWD:A} directory=${PWD:A} root policy
	local -a entries parts bases directories
	local -i custom=0
	_MISE_SKILLS_CONTEXT_DIRS=()
	_MISE_SKILLS_POLICY_FILES=()
	[[ -n ${MISE_OVERRIDE_CONFIG_FILENAMES-}${MISE_DEFAULT_CONFIG_FILENAME-}${MISE_TOOL_VERSIONS_FILENAME-}${MISE_DEFAULT_TOOL_VERSIONS_FILENAME-}${MISE_OVERRIDE_TOOL_VERSIONS_FILENAMES-} ]] && custom=1
	while true; do
		directories+=("$directory")
		bases=("$directory/mise" "$directory/.mise" "$directory/.config/mise")
		# Missing namespaces are guarded by their nearest existing ancestor.
		# Include empty modules, whose first declaration may appear later.
		_MISE_SKILLS_CONTEXT_DIRS+=(
			"$directory" "$directory/.config" "${bases[@]}"
			"${(@)^bases}"/conf.d
			"${(@)^bases}"/conf.d/*(N-/)
		)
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
			_MISE_SKILLS_POLICY_FILES+=("$directory/.miserc.toml")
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

_mise_skills_guard_read() {
	emulate -L zsh
	local content file
	local -a changes inodes parts entries
	((${#_MISE_SKILLS_GUARD_PATHS})) || return 1
	# UTC calendar formatting avoids the timezone conversion required by %s.
	zstat -g -A changes -F '%Y%m%d%H%M%S.%N' +ctime -- "${_MISE_SKILLS_GUARD_PATHS[@]}" 2>/dev/null || return 1
	zstat -A inodes +inode -- "${_MISE_SKILLS_GUARD_PATHS[@]}" 2>/dev/null || return 1
	parts=("${changes[@]}" "${inodes[@]}")
	if ((${#_MISE_SKILLS_GUARD_COARSE_DIRS})); then
		entries=("${(@)^_MISE_SKILLS_GUARD_COARSE_DIRS}"/*(ND))
		parts+=("${entries[@]}")
		if ((${#entries})); then
			zstat -L -A inodes +inode -- "${entries[@]}" 2>/dev/null || return 1
			parts+=("${inodes[@]}")
		fi
	fi
	for file in "${_MISE_SKILLS_GUARD_COARSE_FILES[@]}"; do
		content=$(<"$file")
		parts+=("${#content}:$content")
	done
	_MISE_SKILLS_GUARD_TIMES=("${changes[@]}")
	REPLY="${(pj:\0:)parts}"
}

_mise_skills_guard_prepare() {
	emulate -L zsh
	local file directory
	local previous_paths="${(pj:\0:)_MISE_SKILLS_GUARD_PATHS}" previous_signature=$_MISE_SKILLS_GUARD_SIGNATURE
	local -a candidates files directories
	local -i index file_count
	_MISE_SKILLS_GUARD_READY=0
	candidates=("${_MISE_SKILLS_CONFIG_FILES[@]}" "${_MISE_SKILLS_POLICY_FILES[@]}")
	if ((${#candidates})); then files=("${(@)^candidates}"(N-.)); fi
	files=("${(@u)files}")
	file_count=${#files}
	directories=("${_MISE_SKILLS_CONTEXT_DIRS[@]}" "${_MISE_SKILLS_NAME_ROOTS[@]}")
	for file in "${candidates[@]}" "${_MISE_SKILLS_STAT_PATHS[@]}"; do
		directories+=("${file:h}")
		[[ -d $file && ! -L $file ]] && directories+=("$file")
	done
	candidates=("${(@u)directories}")
	directories=()
	for directory in "${candidates[@]}"; do
		while [[ ! -d $directory && $directory != / ]]; do directory=${directory:h}; done
		directories+=("$directory")
	done
	directories=("${(@u)directories}")
	_MISE_SKILLS_GUARD_PATHS=("${files[@]}" "${directories[@]}")
	_MISE_SKILLS_GUARD_COARSE_FILES=()
	_MISE_SKILLS_GUARD_COARSE_DIRS=()
	_mise_skills_guard_read || return 1
	for ((index = 1; index <= ${#_MISE_SKILLS_GUARD_TIMES}; index++)); do
		if [[ ${_MISE_SKILLS_GUARD_TIMES[index]} == *.000000000 || ${_MISE_SKILLS_GUARD_TIMES[index]} != *.* || ${_MISE_SKILLS_GUARD_TIMES[index]} == *%* ]]; then
			if ((index <= file_count)); then
				_MISE_SKILLS_GUARD_COARSE_FILES+=("${_MISE_SKILLS_GUARD_PATHS[index]}")
			else
				_MISE_SKILLS_GUARD_COARSE_DIRS+=("${_MISE_SKILLS_GUARD_PATHS[index]}")
			fi
		fi
	done
	if ((${#_MISE_SKILLS_GUARD_COARSE_FILES} + ${#_MISE_SKILLS_GUARD_COARSE_DIRS})); then
		_mise_skills_guard_read || return 1
	fi
	_MISE_SKILLS_GUARD_SIGNATURE=$REPLY
	# A scan must complete inside an unchanged read-set before it can guard
	# later prompts. Newly discovered paths require another verification pass.
	if [[ $previous_paths == "${(pj:\0:)_MISE_SKILLS_GUARD_PATHS}" && $previous_signature == "$REPLY" ]]; then
		_MISE_SKILLS_GUARD_READY=1
	fi
	return 0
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
	local -i _mise_skills_guard_pass=$((${_mise_skills_guard_pass:-0} + 1))
	local skills_state=${MISE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mise}/skills
	[[ ! -e "$skills_state/migration-in-progress" ]] || return 0
	local current_env="${MISE_ENV-}|${XDG_STATE_HOME-}|${MISE_STATE_DIR-}|${MISE_CONFIG_DIR-}|${XDG_CONFIG_HOME-}|${MISE_GLOBAL_CONFIG_FILE-}|${MISE_GLOBAL_CONFIG_ROOT-}|${MISE_SYSTEM_CONFIG_FILE-}|${MISE_SYSTEM_CONFIG_DIR-}|${MISE_SYSTEM_DIR-}|${MISE_CONFIG_FILE-}|${MISE_OVERRIDE_CONFIG_FILENAMES-}|${MISE_DEFAULT_CONFIG_FILENAME-}|${MISE_TOOL_VERSIONS_FILENAME-}|${MISE_DEFAULT_TOOL_VERSIONS_FILENAME-}|${MISE_OVERRIDE_TOOL_VERSIONS_FILENAMES-}|${MISE_DATA_DIR-}|${MISE_CACHE_DIR-}|${CLAUDE_CONFIG_DIR-}|${GROK_HOME-}"
	if ((_MISE_SKILLS_GUARD_READY)) && [[ -n $_MISE_SKILLS_SNAPSHOT && $_MISE_SKILLS_LAST_ENV == "$current_env" ]]; then
		if _mise_skills_guard_read; then
			if ((! _MISE_SKILLS_CONTEXT_DIRTY)) && [[ $_MISE_SKILLS_LAST_CWD == "$PWD" && $REPLY == "$_MISE_SKILLS_GUARD_SIGNATURE" ]]; then return 0; fi
			_MISE_SKILLS_GUARD_SIGNATURE=$REPLY
		else
			_MISE_SKILLS_GUARD_SIGNATURE=''
		fi
	fi
	_MISE_SKILLS_GUARD_READY=0
	_mise_skills_context
	context=$REPLY
	_mise_skills_snapshot
	snapshot=$REPLY
	if [[ $_MISE_SKILLS_LAST_ENV == "$current_env" && $_MISE_SKILLS_LAST_CONTEXT == "$context" && $_MISE_SKILLS_SNAPSHOT == "$snapshot" ]]; then
		_mise_skills_guard_prepare || true
		_MISE_SKILLS_LAST_CWD=$PWD
		_MISE_SKILLS_CONTEXT_DIRTY=0
		if ((! _MISE_SKILLS_GUARD_READY && _mise_skills_guard_pass < 2)); then _mise_skills_precmd; fi
		return 0
	fi
	(($+commands[mise])) || return 0
	if [[ $_MISE_SKILLS_LAST_ENV != "$current_env" || $_MISE_SKILLS_SNAPSHOT != "$snapshot" || ! -x $_MISE_SKILLS_BUN ]]; then
		bun_install=$(MISE_NO_HOOKS=1 MISE_OFFLINE=1 mise --quiet --cd / where bun 2>/dev/null) || bun_install=''
		if [[ -z $bun_install || ! -x $bun_install/bin/bun ]]; then
			print -u2 -- 'mise skills: no globally installed Bun runtime; run mise use --global bun'
			return 0
		fi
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
	# Do not acknowledge configuration observed only after the native query.
	# Validation must resolve it again if it changed while reconciliation ran.
	_MISE_SKILLS_LAST_CONTEXT=$context
	_MISE_SKILLS_SNAPSHOT=$snapshot
	_MISE_SKILLS_LAST_CWD=$PWD
	_MISE_SKILLS_LAST_ENV=$current_env
	_mise_skills_guard_prepare || true
	_MISE_SKILLS_CONTEXT_DIRTY=0
	if ((! _MISE_SKILLS_GUARD_READY && _mise_skills_guard_pass < 2)); then _mise_skills_precmd; fi
	return 0
}

autoload -Uz add-zsh-hook
zmodload -F zsh/stat b:zstat
add-zsh-hook -d precmd _mise_skills_precmd 2>/dev/null
add-zsh-hook -d chpwd _mise_skills_chpwd 2>/dev/null
add-zsh-hook chpwd _mise_skills_chpwd
add-zsh-hook precmd _mise_skills_precmd
