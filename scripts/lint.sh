#!/bin/sh
# Runs ESLint without listing it in the root package.json (plugin users install from the root lockfile,
# so dev tools stay out). The pinned toolchain lives in scripts/lint/ with its own lockfile and is
# installed with `npm ci --ignore-scripts` into a per-user cache folder (mode 0700, owned by this user).
# ESLint runs against a copy of eslint.config.js placed there, so the config's imports resolve.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=10.16.0
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}"
DIR="$CACHE/tincan-lint/$VERSION"

mkdir -p "$CACHE/tincan-lint"
chmod 700 "$CACHE/tincan-lint"
mkdir -p "$DIR"
chmod 700 "$DIR"

# Refuse to run anything from a folder another user owns or that others can write to.
check_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] || { echo "lint: $1 is not a plain directory" >&2; exit 1; }
  owner=$(stat -c %u "$1" 2>/dev/null || stat -f %u "$1")
  mode=$(stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1")
  [ "$owner" = "$(id -u)" ] || { echo "lint: $1 is not owned by you; refusing to use it" >&2; exit 1; }
  case "$mode" in
    ?00) ;;
    *) echo "lint: $1 has unsafe permissions ($mode); refusing to use it" >&2; exit 1 ;;
  esac
}
check_dir "$CACHE/tincan-lint"
check_dir "$DIR"

if [ ! -x "$DIR/node_modules/.bin/eslint" ]; then
  cp "$ROOT/scripts/lint/package.json" "$ROOT/scripts/lint/package-lock.json" "$DIR/"
  (cd "$DIR" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null)
  chmod -R go-w "$DIR"
fi
cp "$ROOT/eslint.config.js" "$DIR/eslint.config.js"
cd "$ROOT"
exec "$DIR/node_modules/.bin/eslint" --config "$DIR/eslint.config.js" "$@" .
