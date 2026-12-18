#!/usr/bin/env bash
set -euo pipefail
umask 077

checkout="$HOME/Documents/discord-game-gift-bot"
state_dir="$HOME/.local/share/discord-game-gift-bot"
release_dir="$state_dir/releases"
current_link="$state_dir/current"
node_bin="$HOME/.local/opt/node-v26.15.1-linux-x64/bin"
bot_unit='discord-game-gift-bot.service'

mkdir -p -- "$release_dir"
exec 9>"$state_dir/update.lock"
flock -n 9

cd "$checkout"
if [[ $(git branch --show-current) != main || -n $(git status --porcelain --untracked-files=no) ]]; then
  printf '%s\n' 'Update skipped. The checkout must be on main with a clean tracked working tree.' >&2
  exit 1
fi
GIT_TERMINAL_PROMPT=0 git pull --ff-only origin main
revision=$(git rev-parse HEAD)
if [[ "$revision" != "$(git rev-parse FETCH_HEAD)" ]]; then
  printf '%s\n' 'Update skipped. The checkout differs from GitHub main.' >&2
  exit 1
fi

previous=$(readlink -f -- "$current_link")
test -f "$previous/src/bot.ts"
candidate="$release_dir/$revision"
if [[ "$previous" == "$candidate" ]]; then
  printf 'Release %.12s is current. No update needed.\n' "$revision"
  exit 0
fi

work_dir=$(mktemp -d "$state_dir/.update.XXXXXXXX")
trap 'rm -rf -- "$work_dir"' EXIT

if [[ ! -d "$candidate" ]]; then
  mkdir -- "$work_dir/release"
  git archive "$revision" | tar -xf - -C "$work_dir/release"
  (
    cd "$work_dir/release"
    env PATH="$node_bin:$PATH" "$node_bin/npm" ci --prefer-offline --no-audit --no-fund
    "$node_bin/node" --test
  )
  mv -T -- "$work_dir/release" "$candidate"
fi

activate_release() {
  ln -sfn -- "$1" "$work_dir/current" || return 1
  mv -Tf -- "$work_dir/current" "$current_link" || return 1
  systemctl --user restart "$bot_unit" || return 1

  local invocation attempt
  invocation=$(systemctl --user show "$bot_unit" --property=InvocationID --value) || return 1
  for ((attempt = 0; attempt < 30; attempt++)); do
    systemctl --user is-active --quiet "$bot_unit" || return 1
    if journalctl --user "_SYSTEMD_INVOCATION_ID=$invocation" --no-pager -o cat | grep -F 'Giveaway bot ready' >/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

if ! activate_release "$candidate"; then
  printf 'Release %.12s did not come online. Restoring the previous release.\n' "$revision" >&2
  if ! activate_release "$previous"; then
    printf '%s\n' 'The previous release was selected, but the bot did not report readiness.' >&2
  fi
  exit 1
fi

printf 'Deployed release %.12s and verified Discord readiness.\n' "$revision"
for old_release in "$release_dir"/*; do
  if [[ -d "$old_release" && ! -L "$old_release" && ${old_release##*/} =~ ^[0-9a-f]{40}$ &&
        "$old_release" != "$candidate" && "$old_release" != "$previous" ]]; then
    rm -rf -- "$old_release"
  fi
done
