#!/usr/bin/env bash
set -euo pipefail

_resolve_script_dir() {
  local source="$1"
  local dir=""
  local target=""
  local hops=0
  while [ -L "$source" ]; do
    hops=$((hops + 1))
    if [ "$hops" -gt 40 ]; then
      echo "[ERROR] Too many levels of symbolic links resolving $source" >&2
      return 1
    fi
    dir="$(CDPATH= cd -P -- "$(dirname -- "$source")" >/dev/null && pwd -P)"
    target="$(readlink -- "$source")"
    if [[ "$target" != /* ]]; then
      source="$dir/$target"
    else
      source="$target"
    fi
  done
  CDPATH= cd -P -- "$(dirname -- "$source")" >/dev/null && pwd -P
}

SCRIPT_DIR="$(_resolve_script_dir "${BASH_SOURCE[0]}")"

_node_major() {
  local bin="$1"
  local maj
  maj=$("$bin" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)
  if [[ "$maj" =~ ^[0-9]+$ ]]; then
    echo "$maj"
  else
    echo 0
  fi
}

_has_node_22() {
  local cur
  cur=$(command -v node 2>/dev/null || true)
  [ -n "$cur" ] && [ "$(_node_major "$cur")" -ge 22 ]
}

_load_nvm() {
  local nvm_script="${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  [ -s "$nvm_script" ] || return 0
  set +euo pipefail
  # shellcheck disable=SC1090
  . "$nvm_script" >/dev/null 2>&1 || true
  set -euo pipefail
}

if ! _has_node_22; then
  for candidate in \
    "${NVM_BIN:-}" \
    "$HOME/.volta/bin" \
    "$HOME/.local/share/fnm/aliases/default/bin" \
    "$HOME/.fnm/aliases/default/bin" \
    "/opt/homebrew/bin" \
    "/usr/local/bin" \
    "$HOME/.local/bin"
  do
    if [ -n "$candidate" ] && [ -x "$candidate/node" ] && [ "$(_node_major "$candidate/node")" -ge 22 ]; then
      export PATH="$candidate:$PATH"
      break
    fi
  done
fi

if ! _has_node_22; then
  _load_nvm
fi

if ! command -v node >/dev/null 2>&1; then
  for candidate in \
    "${NVM_BIN:-}" \
    "$HOME/.volta/bin" \
    "$HOME/.local/share/fnm/aliases/default/bin" \
    "$HOME/.fnm/aliases/default/bin" \
    "/opt/homebrew/bin" \
    "/usr/local/bin" \
    "$HOME/.local/bin"
  do
    if [ -n "$candidate" ] && [ -d "$candidate" ] && [[ ":$PATH:" != *":$candidate:"* ]]; then
      export PATH="$PATH:$candidate"
    fi
  done
fi

INSTALL_LANG="${TUNNEL_LANG:-}"
PREV_ARG=""
for arg in "$@"; do
  if [ "$PREV_ARG" = "--lang" ]; then
    INSTALL_LANG="$arg"
    PREV_ARG=""
    continue
  fi
  case "$arg" in
    --lang=*) INSTALL_LANG="${arg#--lang=}" ;;
    --lang) PREV_ARG="--lang" ;;
  esac
done
if [ -z "$INSTALL_LANG" ]; then
  INSTALL_LANG="${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}"
fi
case "$INSTALL_LANG" in
  ru*|RU*) INSTALL_LANG="ru" ;;
  *) INSTALL_LANG="en" ;;
esac

if ! command -v node >/dev/null 2>&1; then
  if [ "$INSTALL_LANG" = "ru" ]; then
    echo "[ОШИБКА] Node.js не найден (требуется версия >= 22)." >&2
    if [ "$(uname -s)" = "Darwin" ]; then
      echo "Установите Node.js LTS через Homebrew: brew install node" >&2
    else
      echo "Установите Node.js LTS с https://nodejs.org/ или через nvm: nvm install --lts" >&2
    fi
  else
    echo "[ERROR] Node.js was not found (version >= 22 required)." >&2
    if [ "$(uname -s)" = "Darwin" ]; then
      echo "Install Node.js LTS via Homebrew: brew install node" >&2
    else
      echo "Install Node.js LTS from https://nodejs.org/ or via nvm: nvm install --lts" >&2
    fi
  fi
  exit 1
fi

NODE_MAJOR=$(node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]]; then
  NODE_MAJOR=0
fi
if [ "$NODE_MAJOR" -lt 22 ]; then
  if [ "$INSTALL_LANG" = "ru" ]; then
    echo "[ОШИБКА] Требуется Node.js >= 22 (установлена $(node -v 2>/dev/null || echo unknown)). Обновите Node.js LTS." >&2
  else
    echo "[ERROR] Node.js >= 22 is required (found $(node -v 2>/dev/null || echo unknown)). Please upgrade to Node.js LTS." >&2
  fi
  exit 1
fi

exec node "$SCRIPT_DIR/install.js" "$@"
