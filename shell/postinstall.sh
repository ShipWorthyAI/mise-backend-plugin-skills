#!/bin/sh
set -eu

case ${MISE_INSTALLED_TOOLS:-[]} in
*'"skills:'*) ;;
*) exit 0 ;;
esac

umask 077
skills_state=${MISE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mise}/skills
mkdir -p "$skills_state/pending"
skills_event=$(mktemp "$skills_state/pending/event.XXXXXX")
printf '%s\n' "$MISE_INSTALLED_TOOLS" >"$skills_event"
